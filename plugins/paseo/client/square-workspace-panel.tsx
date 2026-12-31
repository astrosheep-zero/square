import { useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useSubscription, useTabState, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { fontWeights, hairlineWidth, hitSlop, typography, withAlpha } from "@astrosheep/paseo-ui/theme";
import { z } from "zod";
import { timeLabel } from "../shared/card-format";
import { squaresWatchListSub, squareWorkspaceParamsSchema, type SquareList, type SquareWorkspaceParams } from "../shared/viewer-rpc";
import { squarePalette } from "./palette";
import { SquareViewer } from "./square-viewer";

const selectionSchema = squareWorkspaceParamsSchema.extend({ revision: z.number() });

type PanelProps = PluginWorkspacePanelProps<SquareWorkspaceParams>;

export function SquareWorkspacePanel(props: PanelProps) {
  const directory = useWorkspace(props.workspaceId, w => w.directory);
  if (directory) return <WorkspaceSquares key={directory} {...props} directory={directory} />;
  const { theme, layout } = props;
  return (
    <Text style={{ ...typography(theme, layout.platform).sm, color: theme.colors.foregroundMuted, padding: 14 }}>
      Workspace unavailable
    </Text>
  );
}

function SquaresListSubscription({ directory, onList, onError }: {
  directory: string;
  onList: (result: SquareList) => void;
  onError: (message: string) => void;
}) {
  const subscription = useSubscription(squaresWatchListSub, { cwd: directory }, ({ type: _type, ...result }) => {
    onList(result);
    onError("");
  });
  useEffect(() => {
    if (subscription.status === "error") onError(subscription.error.message);
  }, [subscription, onError]);
  return null;
}

function WorkspaceSquares({ directory, params, revision, tab, theme, layout }: PanelProps & { directory: string }) {
  const [result, setResult] = useState<SquareList>();
  const [error, setError] = useState("");
  const [refreshKey, setRefreshKey] = useState(0);
  const [saved, save] = useTabState(tab, selectionSchema, { revision: -1 });
  const [resolved, setResolved] = useState("");
  const [panelWidth, setPanelWidth] = useState(0);
  const { compact, platform } = layout;
  const { colors } = theme;
  const palette = useMemo(() => squarePalette(theme), [theme]);
  const type = useMemo(() => typography(theme, platform), [theme, platform]);

  function refresh() {
    setError("");
    setRefreshKey(key => key + 1);
  }

  // Measure actual panel width so narrow desktop `beside` splits and Explorer panels never crush beside a sidebar.
  const wide = !compact && panelWidth >= 680;

  // A reveal is a one-shot hint. Switching squares or going back must not replay it.
  const target = revision !== saved.revision && params.path ? params : saved;
  const path = target.path ?? (wide ? result?.items[0]?.path : undefined);
  const { cwd, focusId } = target;
  const base = cwd ?? directory;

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
      <SquaresListSubscription key={`${directory}:${refreshKey}`} directory={directory} onList={setResult} onError={setError} />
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
              onPress={refresh}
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
                {!result ? "Looking in .square/…" : "No squares in .square/"}
              </Text>
            )}
            {result?.items.map(item => {
              const active = item === selected;
              const joined = item.participants.length;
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
                    {joined > 0 ? (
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
                        color: joined > 0 || active ? colors.foreground : colors.foregroundMuted,
                      }}
                    >
                      {item.name}
                    </Text>
                    <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>
                      {timeLabel(item.lastActiveAt, now, true)}
                    </Text>
                  </View>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 7, rowGap: 2, paddingLeft: 12 }}>
                    <Text style={{ ...type.monoSm, color: active ? colors.foregroundMuted : palette.faint }}>
                      {joined > 0 ? `${joined} joined` : "quiet"} · {item.activities} {item.activities === 1 ? "act" : "acts"}
                    </Text>
                    {item.humanPending > 0 ? (
                      <Text style={{
                        ...type.monoSm,
                        color: colors.accent,
                        backgroundColor: withAlpha(colors.accent, 0.12),
                        borderRadius: palette.seal.borderRadius,
                        paddingHorizontal: 4,
                        fontWeight: fontWeights.semibold,
                      }}>
                        {item.humanPending} unread
                      </Text>
                    ) : item.humanJoined && (
                      <Text style={{ ...type.monoSm, color: colors.foregroundMuted }}>@human</Text>
                    )}
                  </View>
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
