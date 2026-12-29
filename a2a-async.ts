// Keep the command and its local imports on Pi's TS loader. Native .mjs
// imports survive a session reload and can leave new cards talking to old code.
import { control } from './src/control.ts';
import { secretChannel } from './src/secret-channel.ts';

export default function a2aAsync(pi) {
  pi.registerCommand('a2a-async', {
    description: 'Configure the local A2A receiver',
    async handler(_args, ctx) {
      if (!ctx.hasUI || ctx.mode !== 'tui') return;
      await ctx.ui.custom((tui, _theme, _keys, done) => {
        let view = {}, closed = false, channel;
        async function act(message) {
          if (closed || view.busy || (!view.state && message?.action !== 'refresh')) return;
          view = { ...view, busy: true, notice: '' };
          tui.requestRender();
          const saving = message?.action === 'saveSecret';
          try {
            const open = channel?.open;
            if (!channel || saving) channel = await secretChannel();
            view = await control(message, undefined, undefined, open);
          } catch {
            view = { ...view, busy: false, notice: saving
              ? 'Could not save the shared secret. Check that the receiver is disabled and the folder is writable, then refresh.'
              : message?.action === 'probe'
              ? 'No response. Check that the service is running.'
              : 'Could not apply or read settings. Check configuration and refresh.', error: true };
          }
          if (!closed) tui.requestRender();
        }
        pi.events.emit('pi-web/v1/claim-ui', {
          entry: './web/panel.mjs', placement: 'panel', props: () => ({ ...view, recipient: channel?.recipient }), onMessage: act,
        });
        void act({ action: 'refresh' });
        return {
          render(width) {
            return ['a2a-async', view.busy ? 'Checking…' : view.state ?? view.notice,
              view.port ? '127.0.0.1:' + view.port : '', 'Configure in Pi Web. Esc to close.']
              .map(line => line.slice(0, width));
          },
          handleInput(key) { if (key === '\x1b') done(); },
          invalidate() {}, dispose() { closed = true; channel = undefined; },
        };
      });
    },
  });
}
