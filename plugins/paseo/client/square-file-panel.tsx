import { useEffect } from "react";
import type { PluginFilePanelProps } from "@getpaseo/plugin/client";
import { shortOrigin } from "../shared/card-format";
import { SquareViewer } from "./square-viewer";

export function SquareFilePanel({ file, tab: { setTitle }, theme, layout }: PluginFilePanelProps) {
  useEffect(() => setTitle(shortOrigin(file.name)), [file.name, setTitle]);
  return <SquareViewer key={file.path} squarePath={file.path} theme={theme} layout={layout} platform={layout.platform} />;
}
