import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginHostProps } from "@getpaseo/plugin/client";
import { fontWeights, hitSlop, typography, withAlpha, type PluginPlatform } from "@astrosheep/paseo-ui/theme";
import { formatHandle, shortOrigin, timeLabel } from "../shared/card-format";
import { squaresHistoryRpc, squaresWatchSub, type SquareActivity } from "../shared/viewer-rpc";
import { appendLiveActivity, applySnapshot, formatActivityMeta, prependOlderPage, type ViewerState } from "../shared/viewer-state";
import { SquareMarkdownBody } from "./markdown";
import { squareCardChrome, squarePalette } from "./palette";

interface ViewerProps extends Pick<PluginHostProps, "theme" | "layout"> {
  squarePath: string;
  cwd?: string;
  focusId?: string;
  platform: PluginPlatform;
  contextLines?: string[];
  onBack?: () => void;
  onResolved?: (path: string) => void;
}

function presenceLine(row: SquareActivity) {
  const actor = formatHandle(row.actor);
  switch (row.kind) {
    case "join": return `${actor} joined`;
    case "done": return `${actor} stepped out${row.body ? ` · ${row.body}` : ""}`;
    case "listen": return `${actor} listened to ${row.target}`;
    case "ignore": return `${actor} ignored ${row.target}`;
    case "unlisten": return `${actor} cleared attention to ${row.target}`;
  }
}

export function SquareViewer({ squarePath, cwd, focusId, theme, layout, platform, contextLines, onBack, onResolved }: ViewerProps) {
  const palette = useMemo(() => squarePalette(theme), [theme]);
  const chrome = useMemo(() => squareCardChrome(palette, platform), [palette, platform]);
  const type = useMemo(() => typography(theme, platform), [theme, platform]);
  const colors = theme.colors;
  const hint = { ...type.sm, color: colors.foregroundMuted };
  const action = { ...type.sm, color: colors.accent, fontWeight: fontWeights.semibold };
  const [state, setState] = useState<ViewerState>();
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState("");
  const [hasNew, setHasNew] = useState(false);
  const scroll = useRef<ScrollView>(null);
  const viewport = useRef({ pinned: true, height: 0, offset: 0, prepending: false });
  const seeking = useRef(focusId);
  const history = useRpc(squaresHistoryRpc);
  const subscription = useSubscription(squaresWatchSub, { path: squarePath, cwd }, event => {
    if (event.type === "snapshot") {
      setState(applySnapshot(event));
      onResolved?.(event.path);
    } else if (event.type === "activity") {
      setState(current => current && appendLiveActivity(current, event.activity));
      if (!viewport.current.pinned) setHasNew(true);
    } else {
      const { type, ...status } = event;
      setState(current => current && { ...current, ...status });
    }
  });

  const before = state?.oldestId;
  const loadOlder = useCallback(async () => {
    if (!before || loading) return;
    setLoading(true);
    setPageError("");
    try {
      const page = await history({ path: squarePath, cwd, before });
      viewport.current.prepending = !seeking.current && page.activities.length > 0;
      setState(current => current?.oldestId === before ? prependOlderPage(current, page) : current);
    } catch (error) {
      setPageError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [before, cwd, history, loading, squarePath]);

  // A card can refer to an activity older than the first page. Stop at the page
  // spanning that id, even if the referenced activity is absent from history.
  useEffect(() => {
    const id = seeking.current;
    if (!state || !id || state.activities.some(row => row.id === id)) return;
    if (state.hasMore && before && /^act\/\d+$/.test(id) && Number(id.slice(4)) < Number(before.slice(4))) {
      if (!pageError) void loadOlder();
    } else {
      seeking.current = undefined;
      scroll.current?.scrollToEnd({ animated: false });
    }
  }, [state, before, pageError, loadOlder]);

  const now = Date.now();
  const label = subscription.status === "live" && !state ? "connecting" : subscription.status;
  const padding = layout.compact ? 10 : 14;
  return (
    <View style={{ flex: 1, minWidth: 0, backgroundColor: colors.surface0 }}>
      <View style={{ padding, gap: 5, borderBottomWidth: 1, borderBottomColor: colors.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {onBack && <Pressable accessibilityRole="button" onPress={onBack} hitSlop={hitSlop}>
            <Text style={action}>← Squares</Text>
          </Pressable>}
          <Text numberOfLines={1} style={{ ...type.base, flex: 1, color: colors.foreground, fontWeight: fontWeights.semibold }}>
            <Text style={{ color: palette.theme.colors.accent }}>■ </Text>{state?.name ?? shortOrigin(squarePath)}
          </Text>
          <Text style={[hint, label === "live" && { color: colors.statusSuccess }]}>{label}</Text>
        </View>
        {state && <Text style={hint}>
          {state.standingCount} standing · {state.totalMatches} {state.totalMatches === 1 ? "activity" : "activities"}
          {state.hardCap !== null && ` · cap ${state.hardCap}`}
          {state.throttlePerMinute !== undefined && ` · ${state.throttlePerMinute}/min`}
        </Text>}
        {!!contextLines?.length && <Text numberOfLines={2} style={hint}>{contextLines.join("\n")}</Text>}
        {!!state?.participants.length && <ScrollView horizontal style={{ flexGrow: 0 }} contentContainerStyle={{ gap: 12 }}>
          {state.participants.map(({ name, presence }) => (
            <Text key={name} accessibilityLabel={`${name}, ${presence}`} style={hint}>
              {presence === "active" ? "●" : presence === "watching" ? "◎" : "○"} {name}
            </Text>
          ))}
        </ScrollView>}
      </View>
      {subscription.status === "error" && <Text selectable style={{ ...type.body, padding, color: colors.statusDanger }}>
        {subscription.error.message}
      </Text>}
      {state && <ScrollView
        ref={scroll}
        style={{ flex: 1 }}
        contentContainerStyle={{ padding, gap: 10 }}
        scrollEventThrottle={32}
        onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
          const view = viewport.current;
          view.offset = contentOffset.y;
          view.pinned = contentSize.height - layoutMeasurement.height - contentOffset.y < 48;
          if (view.pinned) setHasNew(false);
        }}
        onContentSizeChange={(_, height) => {
          const view = viewport.current;
          if (view.prepending) {
            scroll.current?.scrollTo({ y: view.offset + height - view.height, animated: false });
            view.prepending = false;
          } else if (view.pinned && !seeking.current) {
            scroll.current?.scrollToEnd({ animated: false });
          }
          view.height = height;
        }}
      >
        {state.hasMore && <Pressable accessibilityRole="button" onPress={loadOlder} disabled={loading} style={{ alignSelf: "center", padding: 6 }}>
          <Text style={action}>{loading ? "Loading…" : "Load older"}</Text>
        </Pressable>}
        {!!pageError && <Text style={{ ...hint, color: colors.statusDanger }}>{pageError}</Text>}
        {!state.activities.length && <Text style={hint}>○ No activity yet</Text>}
        {state.activities.map(row => {
          const focused = row.id === focusId;
          const time = timeLabel(row.at, now, layout.compact);
          const meta = formatActivityMeta(row);
          return (
            <View key={row.id}
              onLayout={focused ? ({ nativeEvent: { layout: { y } } }) => {
                if (seeking.current !== row.id) return;
                seeking.current = undefined;
                viewport.current.pinned = false;
                scroll.current?.scrollTo({ y: Math.max(0, y - padding), animated: false });
              } : undefined}
              style={[
                row.kind === "say" && { ...chrome, padding: 10 },
                focused && { borderColor: colors.accent, borderWidth: 1, padding: 10, backgroundColor: withAlpha(colors.accent, 0.14) },
              ]}
            >
              {row.kind === "say" ? <View style={{ ...palette.quote, borderLeftColor: meta.direct ? palette.directGuide : palette.ambientGuide }}>
                <SquareMarkdownBody text={row.body || "(structured activity)"} palette={palette} type={type}
                  author={formatHandle(row.actor)} reach={meta.label} reference={row.id} time={time} />
              </View> : <Text style={hint}>{time} · {presenceLine(row)} · {row.id}</Text>}
            </View>
          );
        })}
      </ScrollView>}
      {hasNew && <Pressable accessibilityRole="button" onPress={() => {
        scroll.current?.scrollToEnd({ animated: true });
        setHasNew(false);
      }} style={{ alignSelf: "center", padding }}>
        <Text style={action}>↓ New activity</Text>
      </Pressable>}
    </View>
  );
}
