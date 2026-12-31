import type { PluginServerContext } from "@getpaseo/plugin/server";
import { leaveSquareAsHuman, listWorkspaceSquares, loadOlderHistory, sendSquareMessage, watchSquare, watchWorkspaceSquares } from "./server/squares.ts";
import { squaresHistoryRpc, squaresLeaveRpc, squaresListRpc, squaresSendRpc, squaresWatchListSub, squaresWatchSub } from "./shared/viewer-rpc.ts";

export default function contribute(server: PluginServerContext) {
  server.handle(squaresListRpc, listWorkspaceSquares);
  server.handle(squaresWatchListSub, watchWorkspaceSquares);
  server.handle(squaresHistoryRpc, loadOlderHistory);
  server.handle(squaresSendRpc, sendSquareMessage);
  server.handle(squaresLeaveRpc, leaveSquareAsHuman);
  server.handle(squaresWatchSub, watchSquare);
  // Paseo releases each watch before disposing the contribution.
  return () => {};
}
