import { setTimeout as sleep } from 'node:timers/promises';

import {
  daemonCredential,
  openPaseoClient,
  resolvePaseoDaemon,
  type PaseoClient,
} from '../packages/agent-delivery/src/paseo-native.js';

export type PaseoToolStatus = 'running' | 'completed' | 'failed';
export interface PaseoToolCallSnapshot { callId: string; status: PaseoToolStatus; }
export interface PaseoTimelineSnapshot { agentStatus: string; toolCalls: PaseoToolCallSnapshot[]; }
export interface WaitForPaseoToolBoundaryOptions {
  pollIntervalMs?: number;
  timeoutMs?: number;
  readSnapshot?: (agentId: string) => Promise<PaseoTimelineSnapshot>;
  delay?: (ms: number) => Promise<void>;
}

async function waitSnapshots(agentId: string, read: (id: string) => Promise<PaseoTimelineSnapshot>, opts: WaitForPaseoToolBoundaryOptions): Promise<boolean> {
  const initial = await read(agentId);
  if (initial.agentStatus === 'idle') return true;
  if (initial.agentStatus !== 'running') return false;
  const running = new Set(initial.toolCalls.filter((tool) => tool.status === 'running').map((tool) => tool.callId));
  if (running.size === 0) return true;
  const delay = opts.delay ?? ((ms: number) => sleep(ms));
  const interval = opts.pollIntervalMs ?? 100;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    await delay(interval);
    const current = await read(agentId);
    if (current.agentStatus === 'idle') return true;
    if (current.agentStatus !== 'running') return false;
    const states = new Map(current.toolCalls.map((tool) => [tool.callId, tool.status]));
    if ([...running].every((id) => states.get(id) === 'completed' || states.get(id) === 'failed')) return true;
  }
  return false;
}

export async function waitForPaseoToolBoundary(agentId: string, opts: WaitForPaseoToolBoundaryOptions = {}): Promise<boolean> {
  if (opts.readSnapshot !== undefined) {
    try { return await waitSnapshots(agentId, opts.readSnapshot, opts); }
    catch { return false; }
  }

  const target = resolvePaseoDaemon(undefined);
  if (target === undefined) return false;
  let client: PaseoClient | undefined;
  try {
    client = await openPaseoClient(target, daemonCredential({ endpointPassword: target.password, ownerEndpoint: target.ownerEndpoint }), 3_000);
    await client.connect();
    return await waitSnapshots(
      agentId,
      async (id) => {
        const payload = await client!.fetchAgentTimeline(id, {
          direction: 'tail',
          limit: 200,
          projection: 'projected',
          timeout: 3_000,
        });
        const tools = new Map<string, PaseoToolStatus>();
        for (const entry of payload.entries ?? []) {
          const { type, callId, status } = entry.item;
          if (type === 'tool_call' && callId !== undefined &&
            (status === 'running' || status === 'completed' || status === 'failed')) {
            tools.set(callId, status);
          }
        }
        return {
          agentStatus: payload.agent?.status ?? 'unknown',
          toolCalls: [...tools].map(([callId, status]) => ({ callId, status })),
        };
      },
      opts
    );
  } catch {
    return false;
  } finally {
    await client?.close().catch(() => {});
  }
}
