import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, request as http } from 'node:http';
import { request as https } from 'node:https';

const sensitiveKey = '(?:authorization|password|passwd|token|secret|api[ _-]?key)';
const sensitiveKV = new RegExp(
  `["'](?:[\\w .-]*[ _.-])?${sensitiveKey}["']\\s*[:=][ \\t]*\\S`
  + `|(?:\\b|_)${sensitiveKey}["']?\\s*=[ \\t]*\\S`
  + `|(?:(?:^|[\\r\\n])[ \\t]*(?:(?:[-*>]|\\d+[.)])[ \\t]+)*|[{,;(["'\`][ \\t]*)(?:[\\w.-]*[_.-])?${sensitiveKey}[ \\t]*:[ \\t]*\\S`,
  'i',
);

function sensitive(text) {
  if (sensitiveKV.test(text)
      || /https?:\/\/[^/\s]+:[^/\s]+@|-----BEGIN |\b(?:gh[pousr]_|sk-)[\w-]{16,}/i.test(text)) return true;
  // Bare auth schemes also occur in prose. Look for a token or encoded user:password.
  for (const [, scheme, value] of text.matchAll(/\b(Bearer|Basic)\s+([a-z0-9._~+/-]+=*)/gi)) {
    if (scheme.toLowerCase() === 'bearer') {
      if (value.length >= 16 || /[^a-z]/i.test(value.replace(/\.$/, ''))) return true;
    } else if (/[A-Z0-9+/=]/.test(value) && Buffer.from(value, 'base64').includes(':')) return true;
  }
  return false;
}

export const cardPath = '/.well-known/agent-card.json';
const uuid = v => typeof v === 'string'
  && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const nonblank = v => typeof v === 'string' && v.isWellFormed() && !v.includes('\0') && !!v.trim();
const only = (v, ...keys) => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.keys(v).every(k => keys.includes(k));

export function card({ origin, identity }) {
  return {
    ...identity,
    supportedInterfaces: [{ url: origin + '/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { pushNotifications: true }, defaultInputModes: ['text/plain'], defaultOutputModes: ['text/plain'],
    securitySchemes: { bearer: { httpAuthSecurityScheme: { scheme: 'Bearer' } } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  };
}

export class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// The caller owns the path. Reject URLs that parsing would silently rewrite.
export function replyURL(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const match = /^(https?):\/\/(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?(\/[^?#]*)?$/i.exec(value);
  if (!match || (match[3] && Number(match[3]) === 0)) return null;
  const url = URL.parse(value);
  if (!url || url.pathname !== (match[4] ?? '/') || url.hostname !== match[2].toLowerCase()
      || url.hostname.startsWith('.') || url.hostname.includes('..')) return null;
  return url;
}

function parseRequest(rpc, secret) {
  const message = rpc.params?.message;
  const part = message?.parts?.[0];
  const invalid = new RpcError(-32602, 'Invalid task parameters');
  if (!only(rpc, 'jsonrpc', 'id', 'method', 'params') || rpc.jsonrpc !== '2.0')
    throw new RpcError(-32600, 'Invalid request');
  if (rpc.method !== 'SendMessage') throw new RpcError(-32601, 'Unsupported method');
  const config = rpc.params?.configuration;
  const push = config?.taskPushNotificationConfig;
  if (!only(rpc.params, 'message', 'configuration')
      || !only(config, 'returnImmediately', 'taskPushNotificationConfig') || config.returnImmediately !== true
      || !only(push, 'url') || !replyURL(push.url) || push.url.includes(secret)
      || !only(message, 'role', 'messageId', 'contextId', 'parts')
      || message.role !== 'ROLE_USER' || message.messageId !== message.contextId || !uuid(message.contextId)
      || !Array.isArray(message.parts) || message.parts.length !== 1
      || !only(part, 'mediaType', 'text') || part.mediaType !== 'text/plain' || !nonblank(part.text))
    throw invalid;
  let input;
  try { input = JSON.parse(part.text); } catch { throw invalid; }
  if (!only(input, 'task', 'follow_up_to') || !nonblank(input.task) || Buffer.byteLength(input.task) > 8192
      || ('follow_up_to' in input && (!uuid(input.follow_up_to) || input.follow_up_to === message.contextId)))
    throw invalid;
  if ([message.contextId, input.follow_up_to, input.task].some(text => text?.includes(secret))
      || sensitive(input.task) || input.task.includes(push.url)) throw invalid;
  return { context: message.contextId, task: input.task, parent: input.follow_up_to ?? null, url: push.url };
}

async function json(stream, limit) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > limit) throw new RpcError(-32600, 'Body too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw new RpcError(-32700, 'Invalid JSON'); }
}

export function receiver(config, accept) {
  const expected = Buffer.from('Bearer ' + config.secret);
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const received = Date.now();
    const auth = Buffer.from(req.headers.authorization ?? '');
    if (req.headersDistinct.authorization?.length !== 1 || auth.length !== expected.length
        || !timingSafeEqual(auth, expected)) return send(401, {});
    if (req.method === 'GET' && req.url === cardPath) return send(200, card(config));
    if (req.method !== 'POST' || req.url !== '/a2a') return send(404, {});
    if (req.headers['a2a-version'] !== '1.0' || !/^application\/json(?:;|$)/i.test(req.headers['content-type']))
      return send(400, {});
    let id = null;
    try {
      // Allow outer and inner JSON escaping, including ensure_ascii.
      const rpc = await json(req, 128 * 1024);
      if (!nonblank(rpc?.id) && !Number.isSafeInteger(rpc?.id)) throw new RpcError(-32600, 'Invalid request');
      // Do not reflect a credential injected into the correlation ID, even on errors.
      const push = rpc.params?.configuration?.taskPushNotificationConfig;
      if ([config.secret, push?.url].some(value =>
        nonblank(value) && String(rpc.id).includes(value))) throw new RpcError(-32600, 'Invalid request');
      id = rpc.id;
      const request = parseRequest(rpc, config.secret);
      accept({ ...request, received });
      send(200, { jsonrpc: '2.0', id, result: { task: {
        id: request.context, contextId: request.context, status: { state: 'TASK_STATE_WORKING' },
      } } });
    } catch (err) {
      const known = err instanceof RpcError;
      const error = known ? { code: err.code, message: err.message } : { code: -32603, message: 'Acceptance failed' };
      send(known ? 200 : 500, { jsonrpc: '2.0', id, error });
    }
  });
}

export function failure(summary) {
  return { outcome: 'failed', summary, evidence: [] };
}

const states = {
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  needs_input: 'TASK_STATE_INPUT_REQUIRED',
};

export function notification(context, value, secrets) {
  const messageId = randomUUID();
  function encode({ outcome, ...data }) {
    return JSON.stringify({ task: { id: context, contextId: context, status: {
      state: states[outcome], message: { messageId, role: 'ROLE_AGENT', parts: [{ data }] },
    } } });
  }
  const question = value?.outcome === 'needs_input';
  const inspect = str => {
    if (!nonblank(str)) return 'blank';
    if (secrets.some(secret => secret && str.includes(secret))) return 'secret_leak';
    if (sensitive(str)) return 'sensitive_content';
    return null;
  };
  const clean = str => inspect(str) === null;
  const reportBytes = report => Buffer.byteLength(JSON.stringify({ context_id: context, ...report }));
  const fits = report => reportBytes(report) <= 8192;
  if (question && (!clean(value.question) || !fits(value)))
    value = { ...value, question: 'What instructions should Pi use in a new request?' };
  let reason = 'invalid_shape';
  if (only(value, 'outcome', 'summary', 'evidence', ...(question ? ['question'] : []))
      && typeof value.outcome === 'string' && Object.hasOwn(states, value.outcome)
      && Array.isArray(value.evidence)) {
    reason = inspect(value.summary) ?? value.evidence.map(inspect).find(Boolean) ?? null;
    if (!reason) {
      const body = encode(value);
      const compactSize = reportBytes(value);
      const bodySize = Buffer.byteLength(body);
      if (compactSize <= 8192 && bodySize <= 16384) return body;
      reason = `oversized (report=${compactSize} body=${bodySize})`;
    }
  }
  console.warn('A2A reply rejected:', uuid(context) ? context : 'invalid-context', reason);
  return encode(failure('Pi returned an unsafe, invalid or oversized answer.'));
}

// Direct, single-hop HTTP. Do not use a proxy, redirect handler or shared
// authorization header. Never propagate a transport error or response body.
export function signature(secret, body) {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

export async function deliver({ secret, deliveryMs = 10_000 }, item) {
  const { expires } = item;
  const url = replyURL(item.url);
  if (!url || item.url.includes(secret) || item.body.includes(secret)) return { diagnosis: 'invalid delivery' };
  const body = Buffer.from(item.body, 'utf8');
  const remaining = expires - Date.now();
  if (remaining <= 0) return { diagnosis: 'expired' };
  try {
    const post = url.protocol === 'https:' ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = post(url, {
        method: 'POST', agent: false, signal: AbortSignal.timeout(Math.min(deliveryMs, remaining)),
        headers: { 'Content-Type': 'application/a2a+json', 'X-A2A-Signature': signature(secret, body),
          'Content-Length': Buffer.byteLength(body) },
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    const status = response.statusCode;
    if (status === 200 || status === 202) {
      try {
        const reply = await json(response, 16_384);
        if (only(reply, 'status') && reply.status === (status === 202 ? 'accepted' : 'duplicate')) return { diagnosis: null };
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
      }
    } else response.destroy();
    return { diagnosis: 'HTTP ' + status,
      retry: status === 408 || status === 429 || (status >= 500 && status < 600) };
  } catch {
    return { diagnosis: 'transport failure', retry: true };
  }
}
