import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc, useTabState, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { fontWeights, hitSlop, typography, withAlpha } from "@astrosheep/paseo-ui/theme";
import { z } from "zod";
import { timeLabel } from "../shared/card-format";
import { squaresListRpc, squareWorkspaceParamsSchema, type SquareList, type SquareWorkspaceParams } from "../shared/viewer-rpc";
import { SquareViewer } from "./square-viewer";

const selectionSchema = squareWorkspaceParamsSchema.extend({ revision: z.number() });

export function SquareWorkspacePanel({ workspaceId, params, revision, tab, theme, layout }: PluginWorkspacePanelProps<SquareWorkspaceParams>) {
  const directory = useWorkspace(workspaceId, w => w.directory);
  const list = useRpc(squaresListRpc);
  const [result, setResult] = useState<SquareList>();
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [saved, save] = useTabState(tab, selectionSchema, { revision: -1 });
  const [resolved, setResolved] = useState("");
  const { compact, platform } = layout;
  const { colors } = theme;
  const type = typography(theme, platform);
  const hint = { ...type.sm, color: colors.foregroundMuted };

  useEffect(() => {
    if (!directory) return;
    let active = true;
    setError("");
    list({ cwd: directory }).then(
      data => { if (active) setResult(data); },
      reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); },
    );
    return () => { active = false; };
  }, [directory, list, refresh, revision]);

  // A reveal is a one-shot hint. Switching squares or going back must not replay it.
  const target = revision !== saved.revision && params.path ? params : saved;
  const path = target.path ?? (compact ? undefined : result?.items[0]?.path);
  const { cwd, focusId } = target;
  const base = cwd ?? directory ?? undefined;
  useEffect(() => {
    if (path && (revision !== saved.revision || path !== saved.path)) {
      save({ revision, path, ...(cwd && { cwd }), ...(focusId && { focusId }) });
    }
  }, [revision, path, cwd, focusId, saved.revision, saved.path, save]);
  useEffect(() => setResolved(""), [path, cwd, revision]);
  const selected = result?.items.find(item => item.path === (resolved || path));

  return (
    <View style={{ flex: 1, flexDirection: "row", backgroundColor: colors.surface0 }}>
      {(!compact || !path) && <View style={compact ? { flex: 1 } : {
        width: "32%", maxWidth: 280, borderRightWidth: 1, borderRightColor: colors.border,
      }}>
        <View style={{ flexDirection: "row", alignItems: "center", padding: 12, gap: 6 }}>
          <Text numberOfLines={1} style={{ ...type.base, flex: 1, color: colors.foreground, fontWeight: fontWeights.semibold }}>Squares</Text>
          <Pressable accessibilityRole="button" onPress={() => setRefresh(value => value + 1)} hitSlop={hitSlop}>
            <Text style={{ ...type.sm, color: colors.accent }}>Refresh</Text>
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={{ padding: 6, gap: 4 }}>
          {!!error && <Text style={{ ...hint, color: colors.statusDanger }}>{error}</Text>}
          {!error && !result?.items.length && <Text style={{ ...hint, padding: 6 }}>
            {!directory ? "Workspace unavailable" : !result ? "Looking in .square/…" : "No squares in .square/"}
          </Text>}
          {result?.items.map(item => (
            <Pressable key={item.path} accessibilityRole="button" accessibilityState={{ selected: item === selected }}
              onPress={() => save({ revision, path: item.path })}
              style={({ pressed }) => ({
                padding: 10, gap: 3, borderRadius: 4,
                backgroundColor: pressed || item === selected ? withAlpha(colors.accent, 0.14) : colors.surface1,
              })}
            >
              <Text numberOfLines={1} style={{ ...type.base, fontWeight: fontWeights.medium, color: colors.foreground }}>{item.name}</Text>
              <Text numberOfLines={1} ellipsizeMode="middle" style={hint}>{item.displayPath}</Text>
              <Text style={hint}>{item.activities} activities · {timeLabel(item.lastActiveAt, Date.now(), true)}</Text>
            </Pressable>
          ))}
          {result && (result.stopped || result.total > result.items.length) && (
            <Text style={hint}>Showing {result.items.length} of {result.total}{result.stopped ? " · scan incomplete" : ""}</Text>
          )}
        </ScrollView>
      </View>}
      {path && <SquareViewer
        key={JSON.stringify([revision, path, base, focusId])}
        squarePath={path}
        cwd={base}
        focusId={focusId}
        theme={theme}
        layout={layout}
        platform={platform}
        contextLines={selected?.context}
        onResolved={setResolved}
        onBack={compact ? () => save({ revision }) : undefined}
      />}
    </View>
  );
}
