// Called only by the generated, immutable release entry point, before wallet imports.
// No application/test environment variable may change this policy.
const debugNames = ['inspect', 'inspect-brk', 'inspect-brk-node', 'inspect-port',
  'inspect-publish-uid', 'debug', 'debug-brk', 'debug-port',
  'remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address',
  'auto-open-devtools-for-tabs'];
const isDebugName = name => /^(?:inspect|debug|remote-debugging)(?:-|$)/.test(name) || name === 'auto-open-devtools-for-tabs';

export function hardenReleaseStartup(app, argv = process.argv, env = process.env) {
  for (const name of Object.keys(env)) if (/^NOID_/i.test(name)) delete env[name];
  const supplied = argv.flatMap(value => {
    if (typeof value !== 'string') return [];
    // Chromium on Windows can accept both a hyphen and slash switch prefix.
    const match = /^(?:--?|\/)([^=:]+)(?:[=:]|$)/.exec(value);
    return match && isDebugName(match[1].toLowerCase()) ? [match[1].toLowerCase()] : [];
  });
  const native = debugNames.filter(name => app.commandLine.hasSwitch(name));
  // Remove Chromium switches immediately, before either readiness or a wallet import.
  // Removal does not edit process.argv. Refuse the launch instead of silently retaining
  // a debugging request that a future runtime might interpret differently.
  for (const name of new Set([...debugNames, ...supplied])) app.commandLine.removeSwitch(name);
  if (supplied.length || native.length) {
    app.exit(64);
    return false;
  }
  return true;
}
