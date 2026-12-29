# a2a-async for Pi

One receiver, one shared secret, your normal Pi agent. Send a task from
[Hermes A2A Async 0.8.0](https://github.com/tarkilhk/hermes-a2a-async/blob/v0.8.0/PROTOCOL.md)
and get the answer back in the originating chat. Use **`/a2a-async`** in Pi Web
to configure the receiver. Installing the extension alone never starts it.

**Upgrading to 0.5.0** — Drain work and disable the receiver before updating.
The panel's `bearer.local` is now the only secret file. The receiver ignores
`bearer`. Set a shared secret in Pi Web before enabling if needed.
The v3 queue and Pi sessions stay in place.

## Before enabling

Use a trusted peer. Whoever holds the shared secret can submit work with
the service user's normal Pi tools, workspace, extensions, network access and
permissions, and choose where replies go. This is not a sandbox or a
read-only agent. Prefer a dedicated unprivileged account. Use a private
tunnel, not a public listener. Do not log headers or bodies.

Requirements: Linux with systemd user services, Node 24, Pi CLI (tested with
1.12), Python 3.9+ with Linux pidfds for child cleanup. Configure a working
model and any workspace trust decisions locally first.

## Install

In Pi Web → Settings → Plugins, add `git:github.com/tarkilhk/pi-a2a-async`
globally, or use the CLI:

```sh
pi install git:github.com/tarkilhk/pi-a2a-async
pi list
```

Prefer a reviewed revision by appending `@<full-commit>` to the source.
An unpinned install can be updated with `pi update git:github.com/tarkilhk/pi-a2a-async`.
Pinned installations need an explicit new ref. This is a Git package, not
an npm registry release.

After updating, close any old panel, select **Reload session** in Pi Web →
Settings → Plugins, then run **`/a2a-async`** again. Reloading a browser tab or
clicking **Refresh** in an existing panel does not reload the extension.
When Pi updates the global Git plugin, its npm postinstall hook immediately
restarts a running receiver. A stopped receiver stays stopped. Let investigations
finish before updating because a restart interrupts them. If npm lifecycle
scripts are disabled, use **Restart** in the panel.

For a **standalone** installation:

```sh
pkg="$HOME/.pi/agent/git/github.com/tarkilhk/pi-a2a-async"
cfg="$HOME/.config/pi-a2a-async"
umask 077
mkdir -p "$cfg" "$HOME/.config/systemd/user"
cp -n "$pkg/examples/agent.json" "$cfg/config.json"
install -m 0644 "$pkg/examples/pi-a2a-async.service" "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
```

Check the example unit's Node path, Pi PATH, working directory and package
path before use. Never put a secret in chat, a URL, service arguments or
environment variables.

## Configure

Reload your Pi Web session and run **`/a2a-async`** in a regular, non-chat-only
session (Pi Web 0.26.1 tested). The side panel shows the local endpoint,
shared secret status and unit state. Save the port while stopped. Set workers
(1–32, default 1) and timeout (1–86400 seconds, default 600). Save never starts
or restarts anything. Confirm Enable, Disable or Restart separately. Stop
only after work has drained. **Test listener** checks for a local 401 without
sending credentials; it is not an authenticated or end-to-end check.

- `config.json` is just `{"port":8181}`. Listen and advertise on IPv4 loopback.
- Optional `runtime.json` beside it stores panel limits, e.g.
  `{"workers":1,"timeout":600}`.

### Shared secret

1. Drain work and disable the receiver. Open Pi Web over HTTPS or localhost.
2. Under **Shared secret**, select **Set secret** or **Change**. Enter the
   caller's secret. Or select **Generate** for a random 32-byte value, then
   **Show** and copy it into the caller's secret manager. The panel never
   displays the stored value.
3. Select **Save secret**. This changes only the receiver. Make sure the caller
   uses the same text before enabling. After rotation, pending replies will
   use the new secret when the service starts.

The card encrypts new input before sending it to the extension. Only use a
trusted Pi Web session and trusted extensions. The service reads the local
file `bearer.local` next to `config.json` (atomic replacement, mode 0600).
Use 16–512 ASCII letters, digits or `._~+/-` with optional trailing `=` signs
included in the length. Generate uses 32 random bytes encoded as base64url.
A missing or invalid secret blocks startup.

Terminal alternatives (use the same variables as above):

```sh
systemctl --user enable --now pi-a2a-async.service
node "$pkg/bin/cli.mjs" health "$cfg/config.json"
systemctl --user disable --now pi-a2a-async.service
```

For a foreground run use `node "$pkg/bin/cli.mjs" serve "$cfg/config.json"`
instead of systemd. Only run one instance. Stop and disable it before
removing or updating the package. Do not enable the example unit if your
host manages its own receiver.

## What runs

Discovery and SendMessage require `Authorization: Bearer <secret>`. The Agent
Card at `/.well-known/agent-card.json` advertises the same origin's `/a2a`.
This is a narrow A2A 1.0 JSON-RPC profile, not a general-purpose A2A server.
See the linked v3 specification for examples.

The authenticated caller supplies the complete callback URL in
`params.configuration.taskPushNotificationConfig.url`. Pi posts to the supplied
path unchanged. Both HTTP and HTTPS are allowed for any host. HTTP exposes
the reply in transit. Prefer HTTPS outside a trusted tunnel. URLs cannot
contain userinfo, a query or a fragment. Pi never follows redirects.
Task data excludes destination, auth and chat selectors. Tasks are limited
to 8192 UTF-8 bytes. A new request UUID with `follow_up_to` continues
a finished parent's saved Pi session. Writers on that session serialize.
If Pi stopped before saving a session, send a new request without `follow_up_to`.

SQLite commits before the working ACK. Task ID equals context UUID. An
identical retry can change the RPC ID and requeue the stored notification,
never replace its binding or repeat inference. Interrupted work is failed,
not blindly rerun. Queued work resumes. The private queue is stored in
`~/.local/share/pi-a2a-async/queue-v3.sqlite3`. Delivery data expires after
24 hours. Replay digests persist.

## Conversations in Pi Web

Open the receiver's workspace in Pi Web to see new A2A conversations.
Pi saves the request, tool calls and replies in its normal session history.
Follow-ups continue the same conversation. A separate request starts a new one.
Deleting a session removes the context needed for follow-ups. Sessions from
before 0.7.0 remain in the receiver's private directory and are not imported.

Workers receive task text only, not authorization, reply URLs or signatures.
Pi runs in RPC mode with a separate session per root. No special system prompt,
tool restrictions or trust flags. Normal approval mechanisms remain in force.
Blocking Pi dialogs end this request as input-required without answering
the dialog. Pi includes the prompt when safe. The dialog is closed, so send
a new request with instructions. A follow-up cannot grant approval.
Tools running as the same OS user can access that user's files. The transport
is not a security boundary against a malicious peer or local extension.

Pi's text becomes `summary` verbatim with `evidence: []`, including JSON.
RPC events determine failures and input requests. Unsafe or oversized
reports fail closed. Compact reports are limited to 8192 bytes;
notifications to 16384. Push uses `application/a2a+json`, never an Authorization
header. `X-A2A-Signature` is `sha256=` plus the lowercase HMAC-SHA256 of
the **exact POST bytes** with the UTF-8 secret. Do not base64-decode it.
202/accepted or 200/duplicate confirms receipt. Transport failures, 408, 429
and 5xx back off from one second to five minutes. Other replies stop automatic
delivery and log only a sanitized reason.

## Host integration

Hosts can import `configure(configPath, { name, directory, piBin, cwd })`,
`serve(config)` and `health(config)` in a dedicated process. A local
launcher can choose the usual Pi workspace and environment. To point the
panel at that host, set `"a2aAsync":{"service":"example-agent"}` in the
account's global `~/.pi/agent/settings.json`. This selects
`example-agent.service` and `~/.config/example-agent/`, locks the managed
port, and uses an `enabled` marker there for explicit lifecycle controls.
The host must support those conventions. No project or remote override.

## Development and license

`npm test` uses temporary state, local HTTP fixtures, a simulated model and
real Pi RPC. No model subscription or live service required. To test a packed
artifact set `TEST_PACKAGE` to the extracted package directory. The reload
test uses the global npm Pi SDK by default. To exercise another host, set
`TEST_PI_SDK` to that SDK's absolute `dist/index.js` path.

Licensor: tarkilhk. Apache License 2.0 with the Commons Clause License
Condition v1.0. See [LICENSE](LICENSE).
