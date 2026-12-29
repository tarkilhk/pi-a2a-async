import { control } from './src/control.mjs';

export default function a2aAsync(pi) {
  pi.registerCommand('a2a-async', {
    description: 'Configure the local A2A receiver',
    async handler(_args, ctx) {
      if (!ctx.hasUI || ctx.mode !== 'tui') return;
      await ctx.ui.custom((tui, _theme, _keys, done) => {
        let view = {}, closed = false;
        async function act(message) {
          if (closed || view.busy || (!view.state && message?.action !== 'refresh')) return;
          view = { ...view, busy: true, notice: '' };
          tui.requestRender();
          try { view = await control(message); }
          catch {
            view = { ...view, busy: false, notice: message?.action === 'probe'
              ? 'No response. Check that the service is running.'
              : 'Could not apply or read settings. Check configuration and refresh.', error: true };
          }
          if (!closed) tui.requestRender();
        }
        pi.events.emit('pi-web/v1/claim-ui', {
          entry: './web/panel.mjs', placement: 'panel', props: () => view, onMessage: act,
        });
        void act({ action: 'refresh' });
        return {
          render(width) {
            return ['a2a-async', view.busy ? 'Checking…' : view.state ?? view.notice,
              view.port ? '127.0.0.1:' + view.port : '', 'Configure in Pi Web. Esc to close.']
              .map(line => line.slice(0, width));
          },
          handleInput(key) { if (key === '\x1b') done(); },
          invalidate() {}, dispose() { closed = true; },
        };
      });
    },
  });
}
