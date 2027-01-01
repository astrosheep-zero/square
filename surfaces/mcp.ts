import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { SQUARE_TOOLS, SQUARE_TOOL_INSTRUCTIONS, runSquareTool, squareToolsEnabled } from './square-tools.js';
import { codexWakeAddress } from '../hosts/codex-address.js';
import { readClaudeMcpCall } from '../hosts/claude-mcp-context.js';
import { SQUARE_IDENTITY } from '../hosts/identity.js';
import { deliveryLedgerLocation, harnessOwner, type Owner } from '../api/square-api.js';
import { antigravityIdentity, resolveParticipantIdentity, type AkumaActor } from '../hosts/participant-identity.js';
import type { SquareAtInput } from '../api/types.js';
import { SquareError, type WakeAddress } from '../core/model.js';
import { markFailureLines } from './operation-presentation.js';

/** Each tool call chooses its square and owns its connection lifetime. */
export interface SquareMcpOptions extends Omit<SquareAtInput, 'path'> {
  readonly env?: NodeJS.ProcessEnv;
  readonly owner?: Owner;
  readonly wakeAddress?: WakeAddress;
  /** Only a launcher-bound, single-actor stdio server can supply this. */
  readonly dedicatedActor?: AkumaActor;
}
export type SquareMcpServer = Server;

async function resolveAntigravityCwd(
  server: Server,
  toolName: string,
  args: Record<string, unknown>,
  fallbackCwd: string | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const coordinate = toolName === 'list' ? 'cwd' : 'location';
  if (toolName === 'list' && typeof args.cwd === 'string' && path.isAbsolute(args.cwd)) return args.cwd;
  if (toolName === 'mute' && args.location === undefined) return fallbackCwd;
  if (toolName !== 'list' && typeof args.location === 'string' && path.isAbsolute(args.location)) return fallbackCwd;
  if (!server.getClientCapabilities()?.roots) return fallbackCwd;
  let roots: { uri: string }[];
  try {
    ({ roots } = await server.listRoots({}, signal ? { signal } : undefined));
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw new SquareError('invalid_args', `Antigravity could not resolve the workspace root; pass an explicit absolute ${coordinate}.`);
  }
  const localRoots: string[] = [];
  for (const root of roots) {
    try {
      const resolved = fileURLToPath(root.uri);
      if (!localRoots.includes(resolved)) localRoots.push(resolved);
    } catch {
      // Non-local root URIs cannot supply a filesystem coordinate.
    }
  }
  if (localRoots.length === 1) return localRoots[0];
  if (localRoots.length > 1) {
    throw new SquareError(
      'invalid_args',
      `Antigravity exposed multiple workspace roots (${localRoots.join(', ')}); pass an explicit absolute ${coordinate}.`,
    );
  }
  throw new SquareError(
    'invalid_args',
    `Antigravity reported no local workspace root; pass an explicit absolute ${coordinate}.`,
  );
}

export function createSquareMcpServer(options: SquareMcpOptions): SquareMcpServer {
  const { owner: configuredOwner, wakeAddress, dedicatedActor, ...resourceOptions } = options;
  const baseEnv = { ...(resourceOptions.env ?? process.env) };
  const clock = resourceOptions.clock ?? Date.now;
  const ledgerLocation = resourceOptions.ledgerLocation ?? deliveryLedgerLocation(baseEnv);
  const toolsEnabled = squareToolsEnabled(baseEnv);
  const server = new Server({ name: 'square', version: SQUARE_IDENTITY.packageVersion }, toolsEnabled
    ? { instructions: SQUARE_TOOL_INSTRUCTIONS, capabilities: { tools: { listChanged: true } } } : {});
  if (!toolsEnabled) return server;
  // The high-level SDK handler would validate before Square can render the same refusal as the CLI.
  const tools = SQUARE_TOOLS.map(({ name, description, inputSchema }) => ({ name, description,
    inputSchema: { ...z.toJSONSchema(inputSchema, { target: 'draft-7', io: 'input' }), type: 'object' as const } }));
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const tool = SQUARE_TOOLS.find(tool => tool.name === params.name);
    if (tool === undefined) return { isError: true,
      content: [{ type: 'text' as const, text: markFailureLines(`Tool ${params.name} not found`).join('\n') }] };
    return runSquareTool(tool, params.arguments ?? {}, { signal: extra.signal }, async () => {
        if (baseEnv.SQUARE_ANTIGRAVITY_MCP_CONTEXT === '1') {
          const identity = antigravityIdentity(
            extra._meta?.['antigravity.google/conversation_id'],
            extra._meta?.['antigravity.google/root_conversation_id'],
            baseEnv,
          );
          if (identity === undefined) throw new Error('Square MCP requires a valid Antigravity conversation UUID in request metadata (antigravity.google/conversation_id).');
          const cwd = await resolveAntigravityCwd(server, tool.name, params.arguments ?? {}, resourceOptions.cwd, extra.signal);
          return { identity, cwd, ledgerLocation, clock };
        }
        const threadId = extra._meta?.threadId;
        const opencodeSessionId = extra._meta?.['ai.opencode/sessionID'];
        // Claude's bundled mod requires a per-call native association; startup identity is not a fallback.
        const claude = baseEnv.SQUARE_CLAUDE_MCP_CONTEXT === '1'
          ? await readClaudeMcpCall(extra._meta?.['claudecode/toolUseId'], baseEnv)
          : undefined;
        const identity = resolveParticipantIdentity(claude === undefined ? dedicatedActor : claude.actor, () => {
          if (claude === undefined && typeof threadId === 'string' && threadId.trim()) {
            return { owner: harnessOwner({ channel: 'codex', session: threadId }),
              wakeAddress: { ...codexWakeAddress(threadId, baseEnv), kind: 'codex-queue' as const } };
          }
          const owner = claude !== undefined
            ? harnessOwner({ channel: 'claude-code', session: claude.sessionId, agent: claude.agentId })
            : typeof opencodeSessionId === 'string' && opencodeSessionId.trim()
              ? harnessOwner({ channel: 'opencode', session: opencodeSessionId }) : configuredOwner;
          const callWake = wakeAddress !== undefined && (owner === configuredOwner
            || wakeAddress.kind === 'paseo' && wakeAddress.address.agentId === baseEnv.PASEO_AGENT_ID
            || wakeAddress.kind === 'opencode-server' && wakeAddress.address.sessionId === opencodeSessionId)
            ? wakeAddress : undefined;
          return { owner, wakeAddress: callWake };
        });
        return { identity, cwd: claude?.cwd ?? resourceOptions.cwd, ledgerLocation, clock };
      }).then(({ text, isError, card }) => ({
        ...(isError ? { isError } : card ? { structuredContent: card } : {}), content: [{ type: 'text' as const, text }],
      }));
  });
  return server;
}

export async function runSquareMcpStdio(options: SquareMcpOptions): Promise<void> {
  const server = createSquareMcpServer(options);
  const transport = new StdioServerTransport();
  const close = () => { void server.close(); };
  process.stdin.once('end', close);
  process.stdin.once('close', close);
  await server.connect(transport);
}
