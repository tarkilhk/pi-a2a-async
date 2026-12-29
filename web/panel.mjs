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
      button{cursor:pointer;min-block-size:40px}
      button:enabled:hover{background:color-mix(in oklch,currentColor 10%,transparent)}
      button:active{transform:translateY(1px)}
      button:disabled{opacity:.55;cursor:default}
      button.primary{background:oklch(83% .1 161);color:oklch(22% .03 161);font-weight:600}
      button.primary:enabled:hover{background:oklch(88% .1 161)}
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
        <section>
          <form>
            <label>Port <input id="port" type="number" min="1" max="65535" required></label>
            <p id="managed" hidden><small>Port managed by the host.</small></p>
            <label>Workers <input id="workers" type="number" min="1" max="32" required></label>
            <label>Timeout (seconds) <input id="timeout" type="number" min="1" max="86400" required></label>
            <div class="row"><span id="key"></span><button type="button" class="primary" id="save">Save</button></div>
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
  let pending, dirty = false, sent, current = card;
  function send(action, data = {}) {
    if (sent || !current.waiting) return;
    sent = action;
    $('confirm').hidden = true;
    pending = null;
    $('note').textContent = 'Working…';
    disable(true);
    current.send({ action, ...data });
  }
  function disable(busy) {
    const p = current.props ?? {};
    const active = p.state === 'active';
    for (const id of inputs) $(id).disabled = busy;
    $('port').disabled ||= p.managed || active;
    $('save').disabled = busy || (!dirty && p.configured);
    $('refresh').disabled = busy;
    $('probe').disabled = busy || !active || dirty;
    $('restart').disabled = busy || dirty || !p.protectedFile;
    $('toggle').disabled = busy || !p.installed || (!active && !p.optedIn && (dirty || !p.configured || !p.protectedFile));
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
  $('toggle').onclick = () => confirm(current.props.state === 'active' || current.props.optedIn ? 'disable' : 'enable');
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
    const busy = !next.waiting || p.busy;
    if (!busy) {
      if (sent === 'save' && !p.error) dirty = false;
      sent = null;
    }
    disable(busy);
    $('note').textContent = busy ? (next.waiting ? 'Working…' : 'Panel closed.') : p.notice ?? '';
    $('body').hidden = !p.state;
    if (!p.state) { $('status').textContent = p.error ? 'Settings unavailable' : 'Checking service…'; return; }
    const active = p.state === 'active';
    $('status').textContent = active ? 'Running' : p.state === 'inactive' ? 'Stopped' : 'Service ' + p.state;
    $('status').dataset.on = String(active);
    $('endpoint').textContent = 'http://127.0.0.1:' + p.port + '/a2a';
    if (!dirty) for (const id of inputs) $(id).value = p[id];
    $('managed').hidden = !p.managed;
    $('key').textContent = p.protectedFile ? 'Protected key file' : 'Check key file';
    $('hint').textContent = !p.protectedFile ? 'Provision an owner-only bearer file outside chat.'
      : !p.installed ? 'Check the systemd user unit.' : active && !p.managed ? 'Stop the service to change its port.' : '';
    $('toggle').textContent = active || p.optedIn ? 'Disable' : 'Enable';
    $('restart').hidden = !active;
  }
  update(card);
  return { update, dispose() { el.replaceChildren(); } };
}
