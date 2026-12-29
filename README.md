# pi-a2a-async

A Pi package for asynchronous, authenticated investigations. One user service
accepts A2A 1.0 JSON-RPC SendMessage requests, commits them to SQLite and
replies immediately. A bounded pool of Pi RPC workers returns final Tasks by
push. The Pi extension only guards worker tools; opening an ordinary Pi session
does not open a listener.

This implements the [Hermes async v2 profile](https://github.com/tarkilhk/hermes-a2a-async/blob/997597b28846052b0f652c4a6580631b512956de/PROTOCOL.md),
not all A2A methods. No plugin or Python web libraries are needed by the server.

## Install and try it

Use Linux with Node 24, Pi CLI 1.12.0 (tested), Python 3.9+ with Linux pidfds,
and systemd user services. Configure a working Pi model for the service account
first. Use a dedicated, unprivileged account. This is a Git package, not an npm
registry release.

```sh
pi install git:github.com/tarkilhk/pi-a2a-async
pi list
pkg="$HOME/.pi/agent/git/github.com/tarkilhk/pi-a2a-async"
cfg="$HOME/.config/pi-a2a-async"
umask 077
mkdir -p "$cfg" "$HOME/.config/systemd/user"
cp -n "$pkg/examples/agent.json" "$cfg/config.json"
node -e "const fs=require('node:fs'); fs.writeFileSync(process.argv[1],require('node:crypto').randomBytes(32).toString('base64url'),{mode:0o600,flag:'wx'})" "$cfg/editor.bearer"
```

The example is a second agent called **Research Desk**. It reviews supplied
text with **no tools** and uses the default Pi model. Provision the bearer to
the client through your secret manager; don't put it on a command line. The
client must listen for notifications on the configured callback URL. Everything
uses loopback by default. Use a private tunnel or authenticated TLS ingress for
other machines, with header and body logging disabled.

Start **one** receiver. To run in the foreground:

```sh
node "$pkg/bin/cli.mjs" serve "$cfg/config.json"
# In another shell, with pkg and cfg set as above:
node "$pkg/bin/cli.mjs" health "$cfg/config.json"
```

For production stop the foreground instance first. Adjust Node, Pi PATH and
the checkout path in the example if `pi list` or your install layout differs.

```sh
install -m 0644 "$pkg/examples/pi-a2a-async.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now pi-a2a-async.service
node "$pkg/bin/cli.mjs" health "$cfg/config.json"
```

Health verifies authenticated discovery for each sender without starting work.
Stop with `systemctl --user disable --now pi-a2a-async.service`. To update an
unpinned install, drain work first, stop the unit, run
`pi update git:github.com/tarkilhk/pi-a2a-async`, then start and check health.
Reinstall an updated unit example if needed. For a fixed version use
`pi install git:github.com/tarkilhk/pi-a2a-async@<full-commit>` instead.
A pinned ref does not advance automatically. Prefer a reviewed commit.

## Configuration

See [examples/agent.json](examples/agent.json). Restart the service after changes.

- `listen.host` is a loopback address (127.0.0.1 or ::1); `listen.port` is the
  local port. `origin` is the canonical advertised HTTPS origin, or HTTP on
  loopback, without a trailing slash. GET `/.well-known/agent-card.json`
  advertises POST `/a2a`, using the local `identity` and `skills`.
- Each entry in `senders` has a unique stable `id`, a distinct `bearerFile`
  (owner-only, e.g. 0600; 32–512 printable non-space ASCII characters) and
  `allowedCallbackUrls`. These are exact absolute URLs ending in
  `/a2a/notifications`, with no query, fragment, userinfo or path variations.
  The only inbound secret source is the protected file. Do not reassign IDs.
- `directory` must be a dedicated private directory, not your home. It contains
  `queue.sqlite3` and `sessions/<random-root>/`. Paths may be absolute or
  start with `~/`. Never open worker sessions in another client or expose the
  database in telemetry. `workerLimit` is 1–32; `budgetMs` is 1–86400000.
- `profile.prompt` supplies local instructions. Optional `model` is a Pi
  provider/model; `piBin` defaults to pi on PATH. No remote profile override.
  To permit reading one curated file, set `tools` to `["read"]` and
  `readFiles` to its exact absolute path in an array. Mention that path in
  the prompt. Use trusted, immutable files, not symlinks, secrets or state.
- For native MCP, list `codemode`, optionally `tool_search`, and exact
  `mcp__server__tool` names in `tools`. No wildcard, shell or editing tools.
  MCP stays disabled without explicit grants. Only trust audited servers and
  methods: a read-sounding tool may also mutate data. The worker extension
  checks direct and nested calls. Optional `profile.extension` is a local
  trusted Pi policy with absolute `path` and the `command` it registers.
  Both that command and the built-in guard must appear before prompting.
  Pi extensions are trusted code, not an OS sandbox.
- Workers receive HOME, PATH, offline mode, policy and ownership flags, plus
  only explicitly named local `profile.inherit` environment variables and
  non-secret literals in `profile.environment`. Do not pass transport keys.
  Normal user extensions, skills and project context are disabled for workers.

## Protocol and recovery

Both endpoints require the sender bearer. Send JSON-RPC 2.0 with
`A2A-Version: 1.0` and `Content-Type: application/json`. Use the same fresh
UUIDv4 for messageId and contextId, one ROLE_USER text/plain part containing
serialized JSON with `task` (1–8192 UTF-8 bytes) and optional `follow_up_to`.
Inline configuration requires returnImmediately and a fresh 32-byte unpadded
base64url push bearer. The public Task ID equals the request UUID; the internal
root is independent. See the linked profile for full wire examples.

Only an identical retry (apart from RPC ID) may requeue a saved notification.
A new question needs a fresh UUID and grant, naming a finished same-sender
parent. Siblings share one serialized session. The service never blindly
repeats running work after a crash. Queued work resumes; interrupted work fails
explicitly. Linux ownership tags and pidfds clean detached workers. Use the
supplied cgroup settings for crash cleanup. Failure to verify cleanup is fatal.

Reports use completed, failed or needs_input. The normalized report is at most
8192 bytes; pushes are at most 16384 bytes. The same stored bytes and per-task
grant are reused. No redirects. 202/accepted and 200/duplicate stop retries;
transport failures, 408, 429 and 5xx back off from 1 second to 5 minutes.
401 revokes the grant; other errors stop automatic attempts. Local expiry
purges grants, task text and delivery bodies after 24 hours from first receipt
(or at next startup after downtime); the client can expire them earlier.
Replay digests, scope, identifiers and session files remain sensitive.
Do not include secrets in prompts or results. Redaction is defense in depth.

## Embedding

For an application dependency use
`npm install --save-exact git+https://github.com/tarkilhk/pi-a2a-async.git#<full-commit>`
and commit its lockfile. Launch in a **dedicated process**, not a Pi startup hook:

```js
import { configure, serve } from 'pi-a2a-async';
import { readFileSync } from 'node:fs';
process.umask(0o077);
const config = configure(JSON.parse(readFileSync(process.argv[2], 'utf8')));
serve(config, {
  async prepare({ task, parent, history }) {
    // Local policy only. Scope is private and persists after grant expiry.
    return { scope: {}, context: { audience: 'editors' }, disableTools: true };
  },
  redact(text) { return text; },
  result(report) { return report; }
});
```

All three hooks are optional. A preparation failure prevents worker launch;
return a safe `refusal` string for a policy denial. History contains earlier
task text (null after expiry) and scope. Never put secrets in scope. The
synchronous redactor filters prompt text; changed request or report fields
are rejected. The synchronous result hook transforms the worker's JSON before
strict validation. Hooks receive no callback settings. Use `await health(config)`
in a separate process for readiness.

## Development and license

Run `npm test` from a checkout with Pi on PATH. Tests use temporary state,
a synthetic model, fake data and local listeners. To test a packed install,
point `TEST_PACKAGE` at the installed package directory and run
`node --test test/standalone.test.mjs`.

Licensor: tarkilhk. Apache License 2.0 **with the Commons Clause License
Condition v1.0**. See [LICENSE](LICENSE) for the entire notice and terms.
