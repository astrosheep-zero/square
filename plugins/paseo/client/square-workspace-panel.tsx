import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc, useTabState, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { fontWeights, hairlineWidth, hitSlop, typography, withAlpha } from "@astrosheep/paseo-ui/theme";
import { z } from "zod";
import { timeLabel } from "../shared/card-format";
import { squaresListRpc, squareWorkspaceParamsSchema, type SquareList, type SquareWorkspaceParams } from "../shared/viewer-rpc";
import { squarePalette } from "./palette";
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
  const [panelWidth, setPanelWidth] = useState(0);
  const { compact, platform } = layout;
  const { colors } = theme;
  const palette = useMemo(() => squarePalette(theme), [theme]);
  const type = useMemo(() => typography(theme, platform), [theme, platform]);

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

  // Measure actual panel width so narrow desktop `beside` splits and Explorer panels never crush beside a sidebar.
  const wide = !compact && panelWidth >= 680;

  // A reveal is a one-shot hint. Switching squares or going back must not replay it.
  const target = revision !== saved.revision && params.path ? params : saved;
  const path = target.path ?? (wide ? result?.items[0]?.path : undefined);
  const { cwd, focusId } = target;
  const base = cwd ?? directory ?? undefined;

  useEffect(() => {
    if (path && (revision !== saved.revision || path !== saved.path || focusId !== saved.focusId)) {
      save({ revision, path, ...(cwd && { cwd }), ...(focusId && { focusId }) });
    }
  }, [revision, path, cwd, focusId, saved.revision, saved.path, saved.focusId, save]);

  useEffect(() => setResolved(""), [path, cwd]);

  const selected = result?.items.find(item => item.path === (resolved || path));
  const now = Date.now();

  return (
    <View
      onLayout={event => {
        const next = Math.round(event.nativeEvent.layout.width);
        setPanelWidth(prev => (Math.abs(prev - next) <= 1 ? prev : next));
      }}
      style={{ flex: 1, flexDirection: "row", backgroundColor: colors.surface0 }}
    >
      {(wide || !path) && (
        <View
          style={
            wide
              ? {
                  width: 204,
                  flexShrink: 0,
                  borderRightWidth: hairlineWidth,
                  borderRightColor: colors.border,
                }
              : { flex: 1 }
          }
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingHorizontal: 14,
              paddingTop: 12,
              paddingBottom: 8,
              gap: 8,
            }}
          >
            <Text
              style={{
                ...type.monoSm,
                fontWeight: fontWeights.semibold,
                letterSpacing: 0.7,
                color: palette.faint,
              }}
            >
              SQUARES
            </Text>
            <View style={{ flex: 1, height: hairlineWidth, backgroundColor: palette.divider }} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh squares"
              onPress={() => setRefresh(value => value + 1)}
              hitSlop={hitSlop}
              style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
            >
              <Icon name="RotateCw" size={12} color={palette.faint} />
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={{ paddingBottom: 12 }}>
            {!!error && (
              <Text style={{ ...type.sm, color: colors.statusDanger, paddingHorizontal: 14, paddingVertical: 6 }}>
                {error}
              </Text>
            )}
            {!error && !result?.items.length && (
              <Text style={{ ...type.sm, color: palette.faint, paddingHorizontal: 14, paddingVertical: 8 }}>
                {!directory ? "Workspace unavailable" : !result ? "Looking in .square/…" : "No squares in .square/"}
              </Text>
            )}
            {result?.items.map(item => {
              const active = item === selected;
              const livePeople = item.participants.length;
              return (
                <Pressable
                  key={item.path}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => save({ revision, path: item.path })}
                  style={({ pressed }) => ({
                    paddingVertical: 9,
                    paddingRight: 14,
                    paddingLeft: active ? 12.5 : 14,
                    gap: 2,
                    borderLeftWidth: active ? 1.5 : 0,
                    borderLeftColor: palette.theme.colors.accent,
                    borderBottomWidth: hairlineWidth,
                    borderBottomColor: palette.divider,
                    backgroundColor:
                      active || pressed
                        ? withAlpha(palette.theme.colors.accent, pressed ? 0.12 : 0.07)
                        : "transparent",
                  })}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                    {livePeople > 0 ? (
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: palette.seal.borderRadius,
                          backgroundColor: active
                            ? palette.theme.colors.accent
                            : withAlpha(colors.foregroundMuted, 0.6),
                          flexShrink: 0,
                        }}
                      />
                    ) : (
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: palette.seal.borderRadius,
                          borderWidth: 1,
                          borderColor: withAlpha(colors.foregroundMuted, 0.45),
                          flexShrink: 0,
                        }}
                      />
                    )}
                    <Text
                      numberOfLines={1}
                      style={{
                        ...type.sm,
                        flex: 1,
                        minWidth: 0,
                        fontWeight: active ? fontWeights.semibold : fontWeights.medium,
                        color: livePeople > 0 || active ? colors.foreground : colors.foregroundMuted,
                      }}
                    >
                      {item.name}
                    </Text>
                    <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>
                      {timeLabel(item.lastActiveAt, now, true)}
                    </Text>
                  </View>
                  <Text
                    numberOfLines={1}
                    style={{
                      ...type.monoSm,
                      color: active ? colors.foregroundMuted : palette.faint,
                      paddingLeft: 12,
                    }}
                  >
                    {livePeople > 0 ? `${livePeople} here` : "quiet"} · {item.activities}{" "}
                    {item.activities === 1 ? "act" : "acts"}
                  </Text>
                </Pressable>
              );
            })}
            {result && (result.stopped || result.total > result.items.length) && (
              <Text style={{ ...type.monoSm, color: palette.faint, paddingHorizontal: 14, paddingTop: 8 }}>
                Showing {result.items.length} of {result.total}
                {result.stopped ? " · scan incomplete" : ""}
              </Text>
            )}
          </ScrollView>
        </View>
      )}

      {path && (
        <SquareViewer
          key={JSON.stringify([path, base])}
          squarePath={path}
          cwd={base}
          focusId={focusId}
          focusKey={`${revision}:${focusId ?? ""}`}
          theme={theme}
          layout={layout}
          platform={platform}
          contextLines={selected?.context}
          onResolved={setResolved}
          onBack={!wide ? () => save({ revision }) : undefined}
        />
      )}
    </View>
  );
}
