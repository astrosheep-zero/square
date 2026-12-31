import type { PluginServerContext } from "@getpaseo/plugin/server";
import { listWorkspaceSquares, loadOlderHistory, watchSquare } from "./server/squares.ts";
import { squaresHistoryRpc, squaresListRpc, squaresWatchSub } from "./shared/viewer-rpc.ts";

export default function contribute(server: PluginServerContext) {
  server.handle(squaresListRpc, listWorkspaceSquares);
  server.handle(squaresHistoryRpc, loadOlderHistory);
  server.handle(squaresWatchSub, watchSquare);
  // Paseo releases each watch before disposing the contribution.
  return () => {};
}
