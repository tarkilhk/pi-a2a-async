import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, request as http } from 'node:http';
import { request as https } from 'node:https';
const sensitive = text => /\b(?:Bearer|Basic)\s+\S+|(?:password|token|secret|api[_-]?key)\s*[:=]|https?:\/\/[^/\s]+:[^/\s]+@/i.test(text);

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

export function grantAllowed({ allowedCallbackUrls, bearer }, url, token) {
  return allowedCallbackUrls.includes(url) && typeof token === 'string'
    && token.length === 43 && token !== bearer
    && Buffer.from(token, 'base64url').toString('base64url') === token;
}

function parseRequest(rpc, peer) {
  const { allowedCallbackUrls, bearer } = peer;
  const message = rpc.params?.message;
  const part = message?.parts?.[0];
  const invalid = new RpcError(-32602, 'Invalid investigation parameters');
  if (!only(rpc, 'jsonrpc', 'id', 'method', 'params') || rpc.jsonrpc !== '2.0')
    throw new RpcError(-32600, 'Invalid request');
  if (rpc.method !== 'SendMessage') throw new RpcError(-32601, 'Unsupported method');
  const config = rpc.params?.configuration;
  const push = config?.taskPushNotificationConfig;
  const auth = push?.authentication;
  if (!only(rpc.params, 'message', 'configuration')
      || !only(config, 'returnImmediately', 'taskPushNotificationConfig') || config.returnImmediately !== true
      || !only(push, 'url', 'authentication') || !only(auth, 'scheme', 'credentials')
      || auth.scheme !== 'Bearer' || !grantAllowed(peer, push.url, auth.credentials)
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
  if (message.contextId === bearer || input.follow_up_to === bearer
      || sensitive(input.task)
      || [bearer, auth.credentials, ...allowedCallbackUrls].some(value => input.task.includes(value))) throw invalid;
  return { context: message.contextId, task: input.task, parent: input.follow_up_to ?? null,
    url: push.url, token: auth.credentials };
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

export function receiver(config, accept, redact = text => text) {
  const peers = config.senders.map(peer => ({ peer, expected: Buffer.from('Bearer ' + peer.bearer) }));
  const keys = config.senders.map(peer => peer.bearer);
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const send = (code, data) => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    const received = Date.now();
    const auth = Buffer.from(req.headers.authorization ?? '');
    const sender = peers.find(({ expected }) => auth.length === expected.length && timingSafeEqual(auth, expected));
    if (!sender || req.headersDistinct.authorization?.length !== 1) return send(401, {});
    const { peer } = sender;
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
      if ([...keys, push?.authentication?.credentials, push?.url].some(value =>
        nonblank(value) && String(rpc.id).includes(value))) throw new RpcError(-32600, 'Invalid request');
      id = rpc.id;
      const request = parseRequest(rpc, peer);
      if (keys.some(k => k === request.token || k === request.context || k === request.parent || request.task.includes(k))
          || redact(request.task) !== request.task) throw new RpcError(-32602, 'Invalid input');
      accept({ ...request, sender: peer.id, received });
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

export function notification(context, value, secrets, redact = text => text) {
  const messageId = randomUUID();
  function encode({ outcome, ...data }) {
    return JSON.stringify({ task: { id: context, contextId: context, status: {
      state: states[outcome], message: { messageId, role: 'ROLE_AGENT', parts: [{ data }] },
    } } });
  }
  const question = value?.outcome === 'needs_input';
  const clean = str => nonblank(str)
    && !/[\r\n]|\x60{3}|-----BEGIN |(?:password|secret|token)\s*[:=]|\b(?:gh[pousr]_|sk-)[\w-]{16,}/i.test(str)
    && !/^\s*(?:\{.*\}|\[?\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d|\[?(?:DEBUG|INFO|WARN|ERROR)[:\]])/.test(str)
    && !sensitive(str) && redact(str) === str && !secrets.some(secret => secret && str.includes(secret));
  if (only(value, 'outcome', 'summary', 'evidence', ...(question ? ['question'] : []))
      && typeof value.outcome === 'string' && Object.hasOwn(states, value.outcome)
      && clean(value.summary) && (!question || clean(value.question))
      && Array.isArray(value.evidence) && value.evidence.every(clean)) {
    const normalized = JSON.stringify({ context_id: context, ...value });
    const body = encode(value);
    if (Buffer.byteLength(normalized) <= 8192 && Buffer.byteLength(body) <= 16384) return body;
  }
  return encode(failure('Investigator returned an invalid or unsafe report.'));
}

// Direct, single-hop HTTP. Do not use a proxy, redirect handler or shared
// authorization header. Never propagate a transport error or response body.
export async function deliver(peer, grant) {
  const { deliveryMs = 10_000 } = peer;
  const { url, token, expires, body } = grant;
  if (!grantAllowed(peer, url, token))
    return { diagnosis: 'registration no longer allowed' };
  const remaining = expires - Date.now();
  if (remaining <= 0) return { diagnosis: 'expired' };
  try {
    const post = url.startsWith('https:') ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = post(url, {
        method: 'POST', agent: false, signal: AbortSignal.timeout(Math.min(deliveryMs, remaining)),
        headers: { 'Content-Type': 'application/a2a+json', Authorization: 'Bearer ' + token,
          'Content-Length': Buffer.byteLength(body) },
      }, resolve);
      req.on('error', reject);
      req.end(body);
    });
    const status = response.statusCode;
    if (status === 200 || status === 202) {
      try {
        const reply = await json(response, 16_384);
        if (reply?.status === (status === 202 ? 'accepted' : 'duplicate')) return { diagnosis: null };
      } catch (err) {
        if (!(err instanceof RpcError)) throw err;
      }
    } else response.destroy();
    return { diagnosis: 'HTTP ' + status, revoke: status === 401,
      retry: status === 408 || status === 429 || (status >= 500 && status < 600) };
  } catch {
    return { diagnosis: 'transport failure', retry: true };
  }
}
