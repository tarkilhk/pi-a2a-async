// Installed in ordinary Pi sessions too. Only an explicitly launched worker
// receives a policy. This extension never opens a socket or reads credentials.
export default function workerGuard(pi) {
  if (!process.env.PI_A2A_TOOLS) return;
  const { tools, readFiles } = JSON.parse(process.env.PI_A2A_TOOLS);
  const allowed = new Set(tools);
  const files = new Set(readFiles);
  pi.on('tool_call', event => {
    if (process.env.PI_A2A_SNAPSHOT === '1' || !allowed.has(event.toolName)
        || (event.toolName === 'read' && !files.has(event.input.path)))
      return { block: true, reason: 'Not permitted by this worker profile.' };
  });
  pi.registerCommand('a2a-worker-guard', { handler: async () => {} });
}
