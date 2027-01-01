import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SquareMessage, type OpenSquare } from "./client/square-message";
import { SquareFilePanel } from "./client/square-file-panel";
import { SquareWorkspacePanel } from "./client/square-workspace-panel";
import { squareWorkspaceParamsSchema } from "./shared/viewer-rpc";
import { transformSquareMessage, transformUserNotification } from "./client/transform";
import { squareMessageSchema } from "./shared/message";

export default function contribute(client: PluginClientContext) {
  const openSquare: OpenSquare = (workspaceId, target) => {
    try {
      client.workspaceLayout(workspaceId).open(
        { panelId: "squares", params: target },
        { placement: { type: "beside" }, intent: "reveal" },
      );
    } catch (error) {
      console.warn("Could not open Squares", error);
    }
  };
  const removals = [
    client.addTimelineTransformer({
      id: "square-message",
      query: { itemType: "tool_call" },
      transform: transformSquareMessage,
    }),
    client.addTimelineTransformer({
      id: "square-user-notification",
      query: { itemType: "user_message" },
      transform: transformUserNotification,
    }),
    client.addTimelineRenderer({
      kind: "square-message",
      version: 1,
      schema: squareMessageSchema,
      Component: props => <SquareMessage {...props} openSquare={openSquare} />,
    }),
    client.addFilePanel({
      id: "square-file",
      title: "Square",
      icon: "MessagesSquare",
      files: { extensions: ["square"] },
      Component: SquareFilePanel,
    }),
    client.addWorkspacePanel({
      id: "squares",
      title: "Squares",
      icon: "MessagesSquare",
      locations: ["workspace", "explorer"],
      params: squareWorkspaceParamsSchema,
      Component: SquareWorkspacePanel,
    }),
    client.addCommandCenterItem({
      id: "open-squares",
      title: "Open Squares",
      icon: "MessagesSquare",
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open({ panelId: "squares" });
      },
    }),
  ];
  return () => { for (const remove of removals) remove(); };
}
