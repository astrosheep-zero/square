import { type CommandContext, type CommandSpec, fail, nativeCommandIdentity } from './context.js';
import { akumaActorFromEnvironment } from '../hosts/participant-identity.js';

export const mcpServerCommand: CommandSpec<undefined, void> = {
  parse(argv) {
    if (argv.length > 0) fail('Usage: square mcp-server');
    return undefined;
  },
  async execute(_intent, context: CommandContext) {
    const { runSquareMcpStdio } = await import('../surfaces/mcp.js');
    const { cwd, env } = context;
    // Bundled shared servers bind per call, even if the launcher had its own identity.
    if (env.SQUARE_CLAUDE_MCP_CONTEXT === '1' || env.SQUARE_ANTIGRAVITY_MCP_CONTEXT === '1') {
      return runSquareMcpStdio({ cwd, env });
    }
    const owner = context.owner ?? env.SQUARE_OWNER;
    if (owner !== undefined) return runSquareMcpStdio({ cwd, env, owner });
    const dedicatedActor = akumaActorFromEnvironment(env);
    await runSquareMcpStdio({ cwd, env, ...(dedicatedActor === undefined ? nativeCommandIdentity(env) : { dedicatedActor }) });
  },
  present() {},
};
