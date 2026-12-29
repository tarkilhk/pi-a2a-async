// Self-contained Pi Web card. No network or storage access in the frame.
export default function panel(card) {
  const el = card.el;
  el.innerHTML = `
    <style>
      *{box-sizing:border-box}
      main{font:14px/1.5 system-ui,sans-serif;color:var(--text,CanvasText);padding:clamp(12px,5vi,28px);
        max-inline-size:36rem;margin-inline:auto;--line:color-mix(in oklch,currentColor 24%,transparent);
        --tone:var(--accent,oklch(68% .12 170))}
      header,footer,.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between}
      h1{font-size:1.2rem;letter-spacing:-.02em;margin:0}
      p{margin:.5rem 0;overflow-wrap:anywhere}
      section{padding-block:16px;border-block-start:1px solid var(--line);margin-block-start:16px}
      label{display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin-block-end:12px}
      input,button{font:inherit;color:inherit;border:1px solid var(--line);border-radius:7px;padding:8px 12px;background:transparent}
      input{inline-size:7.4rem;max-inline-size:100%;font-variant-numeric:tabular-nums}
      button{cursor:pointer;min-block-size:44px}
      #secret{inline-size:100%;font-size:16px;min-block-size:44px}
      #edit-secret{margin-block-start:12px}
      #edit-secret label{margin-block-end:6px}
      #edit-secret .row{margin-block-start:10px}
      #secret-note:empty,#hint:empty{display:none}
      @media(hover:hover) and (pointer:fine){
        button:enabled:hover{background:color-mix(in oklch,currentColor 10%,transparent)}
        button.primary:enabled:hover{background:oklch(88% .1 161)}
      }
      button:active{transform:translateY(1px)}
      button:disabled{opacity:.55;cursor:default}
      button.primary{background:oklch(83% .1 161);color:oklch(22% .03 161);font-weight:600}
      :focus-visible{outline:2px solid var(--tone);outline-offset:3px}
      small{font-size:13px} code{overflow-wrap:anywhere}
      #status:before{display:inline-block;content:'';inline-size:.55rem;block-size:.55rem;border-radius:50%;
        margin-inline-end:6px;background:var(--line)}
      #status[data-on=true]:before{background:var(--tone)}
      #note{min-block-size:1.5rem;margin-block-start:1rem}
      [hidden]{display:none!important}
      @media(prefers-reduced-motion:reduce){button:active{transform:none}}
    </style>
    <main>
      <header><h1>a2a-async</h1><button id="refresh">Refresh</button></header>
      <p id="status" role="status">Checking service…</p>
      <div id="body" hidden>
        <code id="endpoint"></code>
        <section aria-labelledby="secret-title">
          <div class="row">
            <strong id="secret-title">Shared secret</strong>
            <button id="change">Change</button>
          </div>
          <p id="source"></p>
          <div id="edit-secret" hidden>
            <label for="secret">New shared secret</label>
            <input id="secret" type="password" autocomplete="new-password" autocapitalize="off"
              spellcheck="false" aria-describedby="format">
            <div class="row">
              <button id="reveal">Show</button><button id="generate">Generate</button>
            </div>
            <p id="format"><small>Use 16–512 ASCII letters, digits or . _ ~ + / - with optional trailing = signs. Saving changes only this receiver.</small></p>
            <div class="row">
              <button id="discard">Cancel</button>
              <button id="save-secret" class="primary">Save secret</button>
            </div>
          </div>
          <p id="secret-note" role="status"></p>
        </section>
        <section>
          <form>
            <label>Port <input id="port" type="number" min="1" max="65535" required></label>
            <p id="managed" hidden><small>Port managed by the host.</small></p>
            <label>Workers <input id="workers" type="number" min="1" max="32" required></label>
            <label>Timeout (seconds) <input id="timeout" type="number" min="1" max="86400" required></label>
            <button type="button" class="primary" id="save">Save settings</button>
          </form>
          <p id="hint"></p>
        </section>
        <footer>
          <button id="probe">Test listener</button><button id="restart">Restart</button>
          <button id="toggle">Enable</button>
        </footer>
        <section id="confirm" hidden>
          <p id="question"></p>
          <div class="row"><button id="cancel">Cancel</button><button id="apply" class="primary"></button></div>
        </section>
      </div>
      <p id="note" role="status" aria-live="polite"></p>
    </main>`;
  const $ = id => el.querySelector('#' + id);
  const inputs = ['port','workers','timeout'];
  let pending, dirty = false, sent, current = card, sealing = false, closed = false;
  const secret = $('secret');
  const editor = $('edit-secret');
  const secure = !!globalThis.crypto?.subtle;
  let generated = false;
  function clearSecret() {
    generated = false;
    secret.value = '';
    secret.type = 'password';
    $('reveal').textContent = 'Show';
    editor.hidden = true;
    $('secret-note').textContent = '';
  }
  $('change').onclick = () => {
    clearSecret();
    editor.hidden = false;
    pending = null;
    $('confirm').hidden = true;
    disable(false);
    secret.focus();
  };
  $('discard').onclick = () => {
    clearSecret();
    disable(false);
    $('change').focus();
  };
  $('reveal').onclick = () => {
    const reveal = secret.type === 'password';
    secret.type = reveal ? 'text' : 'password';
    $('reveal').textContent = reveal ? 'Hide' : 'Show';
    if (reveal) generated = false;
    disable(false);
    secret.focus();
    secret.select();
  };
  $('generate').onclick = () => {
    generated = true;
    secret.value = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    secret.type = 'password';
    $('reveal').textContent = 'Show';
    $('secret-note').textContent = 'Select Show and copy this value for the caller before saving. You cannot view it later.';
    disable(false);
  };
  secret.oninput = () => {
    generated = false;
    $('secret-note').textContent = '';
    disable(false);
  };
  editor.onkeydown = event => {
    if (event.key === 'Escape') { event.stopPropagation(); $('discard').click(); }
  };
  // Only encrypted input crosses the card bridge. A fresh key pair per save
  // and a per-panel recipient prevent replay across commands.
  async function seal(value, recipient) {
    const curve = { name: 'ECDH', namedCurve: 'P-256' };
    const peer = await crypto.subtle.importKey('raw', Uint8Array.from(atob(recipient),
      c => c.charCodeAt(0)), curve, false, []);
    const pair = await crypto.subtle.generateKey(curve, false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'ECDH', public: peer }, pair.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const pub = await crypto.subtle.exportKey('raw', pair.publicKey);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(value));
    return btoa(String.fromCharCode(...new Uint8Array(pub), ...iv, ...new Uint8Array(data)));
  }
  $('save-secret').onclick = async () => {
    if (sent || sealing || !current.waiting || !current.props.canEditSecret) return;
    if (secret.value.length < 16 || secret.value.length > 512 || !/^[a-zA-Z0-9._~+/-]+=*$/.test(secret.value)) {
      $('secret-note').textContent = 'Check the length and allowed characters above.';
      secret.focus();
      return;
    }
    sealing = true;
    secret.type = 'password';
    $('reveal').textContent = 'Show';
    $('secret-note').textContent = 'Saving shared secret…';
    disable(true);
    try {
      const envelope = await seal(secret.value, current.props.recipient);
      secret.value = '';
      if (!closed && current.waiting) send('saveSecret', { envelope, confirm: true });
    } catch {
      $('secret-note').textContent = 'Could not protect the new value. Reopen this panel over HTTPS or localhost.';
    } finally {
      sealing = false;
      if (!closed && !sent) disable(!current.waiting);
    }
  };
  function send(action, data = {}) {
    if (sent || !current.waiting) return;
    sent = action;
    if (action !== 'saveSecret') $('secret-note').textContent = '';
    $('confirm').hidden = true;
    pending = null;
    $('note').textContent = action === 'saveSecret' ? '' : 'Working…';
    disable(true);
    current.send({ action, ...data });
  }
  function disable(busy) {
    const p = current.props ?? {};
    const active = p.state === 'active';
    const editing = !editor.hidden;
    $('change').hidden = editing;
    $('change').disabled = busy || !p.canEditSecret || !p.recipient || !secure;
    for (const id of ['secret','generate','reveal','discard','save-secret']) $(id).disabled = busy;
    $('save-secret').disabled ||= !secret.value || generated;
    $('reveal').disabled ||= !secret.value;
    busy ||= editing;
    for (const id of inputs) $(id).disabled = busy;
    $('port').disabled ||= p.managed || active;
    $('save').disabled = busy || (!dirty && p.configured);
    $('refresh').disabled = busy;
    $('probe').disabled = busy || !active || dirty;
    const ready = !dirty && p.configured && p.secretState === 'saved';
    $('restart').disabled = busy || !ready;
    $('toggle').disabled = busy || !p.installed || (p.toggle === 'enable' && !ready);
    $('apply').disabled = busy;
  }
  function confirm(action) {
    pending = action;
    const label = action[0].toUpperCase() + action.slice(1);
    $('question').textContent = action === 'enable'
      ? 'Enable the receiver? The paired client can use your normal Pi tools and permissions.'
      : label + ' the receiver? Active work may be interrupted.';
    $('apply').textContent = label;
    $('confirm').hidden = false;
    $('cancel').focus();
  }
  $('restart').onclick = () => confirm('restart');
  $('toggle').onclick = () => confirm(current.props.toggle);
  $('cancel').onclick = () => { $('confirm').hidden = true; pending = null; $('toggle').focus(); };
  $('apply').onclick = () => { if (pending) send(pending, { confirm: true }); };
  $('refresh').onclick = () => send('refresh');
  $('probe').onclick = () => send('probe');
  const form = el.querySelector('form');
  form.oninput = () => {
    dirty = true;
    pending = null;
    $('confirm').hidden = true;
    $('note').textContent = 'Unsaved changes';
    disable(false);
  };
  form.onkeydown = event => {
    if (event.key === 'Enter') { event.preventDefault(); $('save').click(); }
  };
  $('save').onclick = () => {
    if (!form.checkValidity()) {
      $('note').textContent = 'Enter a whole number in the allowed range.';
      form.reportValidity();
      return;
    }
    const data = Object.fromEntries(inputs.map(id => [id, $(id).valueAsNumber]));
    send('save', data);
  };
  function update(next) {
    current = next;
    const p = next.props ?? {};
    const busy = !next.waiting || p.busy || sealing;
    const savingSecret = sent === 'saveSecret';
    if (!next.waiting) clearSecret();
    if (!busy) {
      if (sent === 'save' && !p.error) dirty = false;
      if (savingSecret) {
        clearSecret();
        $('secret-note').textContent = p.notice ?? '';
      }
      sent = null;
    }
    disable(busy);
    $('note').textContent = !next.waiting ? 'Panel closed.' : savingSecret ? '' : busy ? 'Working…' : p.notice ?? '';
    $('body').hidden = !p.state;
    if (!p.state) { $('status').textContent = p.error ? 'Settings unavailable' : 'Checking service…'; return; }
    const active = p.state === 'active';
    $('status').textContent = active ? 'Running' : p.state === 'inactive' ? 'Stopped' : 'Service ' + p.state;
    $('status').dataset.on = String(active);
    $('endpoint').textContent = 'http://127.0.0.1:' + p.port + '/a2a';
    if (!dirty) for (const id of inputs) $(id).value = p[id];
    $('managed').hidden = !p.managed;
    $('change').textContent = p.secretState === 'saved' ? 'Change' : 'Set secret';
    const source = { saved: 'Shared secret saved.',
      invalid: 'The saved secret is invalid.', missing: 'No secret set.' };
    $('source').textContent = source[p.secretState] + ' ' + (!secure
      ? 'Open Pi Web over HTTPS or localhost to edit.'
      : !p.canEditSecret ? (p.toggle === 'disable' ? 'Disable the receiver to make changes.' : 'Check the service status to edit.')
      : 'Use the same secret as the caller.');
    if (savingSecret && !busy) $('change').focus();
    $('hint').textContent = !p.installed ? 'Check the systemd user unit.' : active && !p.managed ? 'Stop the service to change its port.' : '';
    $('toggle').textContent = p.toggle === 'disable' ? 'Disable' : 'Enable';
    $('restart').hidden = !active;
  }
  update(card);
  return { update, dispose() { closed = true; clearSecret(); el.replaceChildren(); } };
}
