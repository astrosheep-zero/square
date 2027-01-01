import { CLI_OPERATIONS } from '../surfaces/operations.js';

interface CommandHelp {
  names: readonly string[];
  usage: string;
  summary: string;
  group?: 'participant' | 'host' | 'maintenance';
  optionalLocation?: boolean;
  details?: readonly string[];
  hiddenFromIndex?: boolean;
}

const COMMANDS: readonly CommandHelp[] = [
  { names: ['help'], usage: 'help [command]', summary: 'Show the command index or help for one command.' },
  { names: ['version'], usage: 'version', summary: 'Print the installed version.', hiddenFromIndex: true },
  { names: ['mcp-server'], usage: 'mcp-server', summary: 'Start the MCP stdio server.', hiddenFromIndex: true, details: ['Use list to find squares in .square/, or build to create one from Markdown without joining (prefer .square/<name>.square). Single-square tools require location on each call.', 'Participant tools accept as on each call; join requires an explicit name.', 'Codex and OpenCode use request _meta.threadId and _meta["ai.opencode/sessionID"] respectively, with startup identity as a fallback.', 'The Claude plugin binds each call through _meta["claudecode/toolUseId"]. The Antigravity plugin uses _meta["antigravity.google/conversation_id"] and MCP roots for relative workspace paths.'] },
  {
    names: ['tui'], usage: 'tui [--cwd <dir>] [--last <N>] [--plain]', optionalLocation: true, group: 'host',
    summary: 'Watch live activity without joining or marking anything perceived.',
    details: ['Without --location, start with the most recently active square in .square/.', 'Scroll with ↑/↓, switch with Tab, refresh with r and quit with q.', '', 'Options:', '  --cwd <dir> Resolve discovery and relative locations from this directory.', '  --last <N>  Show the last N activities first (default 30, maximum 100; 0 for live only).', '  --plain     Print a live stream until Ctrl+C (automatic when piped).'],
  },
  {
    names: ['stream'], usage: 'stream --ndjson [--for <name>] [--last <N> | --after <id>]', hiddenFromIndex: true,
    summary: 'Follow activity without marking it perceived. Use tui --plain for readable live output.',
    details: ['Options:', '  --ndjson       Emit one JSON event per line (required).', '  --for <name>   Emit notifications for one participant; a leading @ is optional.', '  --last <N>     Emit the last N eligible activities first (default 10, maximum 100).', '  --after <id>   Resume after a canonical activity id (act/12).'],
  },
  {
    names: ['inbox'], usage: 'inbox --for-owner <owner> [--limit <N>]', hiddenFromIndex: true,
    summary: 'Inspect a bounded machine-local notification snapshot for a native session.',
    details: ['Options:', '  --for-owner <id>    Required opaque owner.', '  --limit <N>         Snapshot memberships (default 20, maximum 100).'],
  },
  { names: ['codex-hook'], usage: '{command}', summary: 'Present pending attention at one native agent boundary.', hiddenFromIndex: true },
  { names: ['codex-watch'], usage: '{command}', summary: 'Observe pending attention from a native async Stop hook.', hiddenFromIndex: true },
  { names: ['codex-interrupt'], usage: '{command}', summary: 'Cancel pending attention at a native Interrupt boundary.', hiddenFromIndex: true },
  { names: ['claude-mod'], usage: '{command}', summary: 'Run the Claude mod delivery helper.', hiddenFromIndex: true },
  { names: ['antigravity-hook'], usage: '{command} pre-invocation|stop', summary: 'Present pending attention at an Antigravity model boundary.', hiddenFromIndex: true },
  {
    names: ['install'], usage: 'install (--all | <target>...) [-f]', group: 'maintenance',
    summary: 'Install Square support for one or more agent hosts.',
    details: ['Targets:', '  claude, codex, opencode, pi', '  Antigravity uses its own installer and the plugins/antigravity bundle.', '', 'Options:', '  --all       Install every supported target.', '  -f, --force Accepted for compatibility; managed entries already update on install.'],
  },
  {
    names: ['uninstall'], usage: 'uninstall (--all | <target>...)', group: 'maintenance',
    summary: 'Remove Square support from one or more agent hosts.',
    details: ['Targets:', '  claude, codex, opencode, pi', '', 'Options:', '  --all  Remove every supported target.'],
  },
  {
    names: ['harness'], usage: 'harness doctor [claude|codex|opencode|pi|delivery]', optionalLocation: true, group: 'maintenance', hiddenFromIndex: true,
    summary: 'Diagnose installed agent-host support.',
    details: ['Targets:', '  claude, codex, opencode, pi  Diagnose one installed adapter.', '  delivery                      Check host delivery ledger health (unknown attempts, repeated failures, and sessions without a route).'],
  },
  {
    names: ['migrate'], usage: 'migrate', group: 'maintenance',
    summary: 'Explicitly upgrade one offline Format12 artifact to Format13.',
    details: ['Stop all old writers first. Uses only the artifact; never opens or upgrades the host delivery ledger.', 'Format13 is fully validated read-only and left unchanged. Other versions are refused.', 'Usage: square --location ./example.square migrate'],
  },
  { names: ['doctor'], usage: 'doctor', group: 'maintenance', summary: 'Validate artifact integrity.' },
  ...CLI_OPERATIONS.map(({ fields: allFields, names, summary, operation }) => {
    const fields = allFields.filter(field => !field.hidden);
    const location = fields.filter(field => field.key === 'location');
    const options = [...fields.filter(field => field.key === 'as'),
      ...fields.filter(field => field.key !== 'location' && field.key !== 'as' && !field.positional), ...fields.filter(field => field.positional)];
    const usage = (field: typeof fields[number], separator: string) => {
      const flags = field.positional ? '' : [field.alias, field.flag].filter(Boolean).join(separator);
      return [flags, field.kind === 'boolean' ? '' : `<${field.value}>${field.kind === 'array' ? '...' : ''}`].filter(Boolean).join(' ');
    };
    const slot = (field: typeof fields[number]) => field.required ? usage(field, '|') : `[${usage(field, '|')}]`;
    return { names, summary, group: operation.group, usage: [...location.map(slot), '{command}', ...options.map(slot)].join(' '),
      details: ['Options:', ...[...location, ...options].map(field => `  ${usage(field, ', ')}  ${field.schema.description ?? ''}`),
        ...(operation.name === 'express' ? ['Pass -- before text starting with - if it looks like a flag.'] : [])] };
  }),
];

function definitionFor(command: string): CommandHelp | undefined {
  return COMMANDS.find(item => item.names.includes(command));
}

export function renderGlobalHelp(): string {
  const groups = { participant: 'In the square:', host: 'Prepare and manage:', maintenance: 'Setup:' } as const;
  return [
    'Usage: square [--location <square>] [--as <name>] <command> [args...]',
    'Location: single-square commands require --location <square>. Use square list to find squares in .square/ and your joined names; use --as to select a participant.',
    'Use a space between an option and its value. Shared options can go before or after the command.',
    '', ...Object.entries(groups).flatMap(([group, title]) => [title, ...COMMANDS
      .filter(item => item.group === group && !item.hiddenFromIndex)
      .map(item => `  ${item.names[0]}\n      ${item.summary}`), '']),
    "Run 'square <command> --help' for command options.", '',
  ].join('\n');
}

export function renderSubcommandHelp(command: string): string | undefined {
  const definition = definitionFor(command);
  if (definition === undefined) return undefined;
  const aliases = definition.names.filter(name => name !== command);
  const location = ['stream', 'doctor', 'migrate'].includes(command) ? '--location <square> '
    : definition.optionalLocation ? '[--location <square>] ' : '';
  return [
    `Usage: square ${location}${definition.usage.replace('{command}', command)}`,
    ...(aliases.length > 0 ? [`Aliases: ${aliases.join(', ')}`] : []),
    '', definition.summary, ...(definition.details === undefined ? [] : ['', ...definition.details]),
    '', 'Help:', '  -h, --help  Show this command help.',
    '', "Run 'square --help' to list available commands.", '',
  ].join('\n');
}
