import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useRpc, useSubscription, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { MarkdownBlock } from "@astrosheep/paseo-ui/markdown";
import {
  bgImageStyle,
  fontWeights,
  hairlineWidth,
  hitSlop,
  typography,
  withAlpha,
  type PluginPlatform,
  type Typography,
} from "@astrosheep/paseo-ui/theme";
import { formatHandle, shortOrigin, timeLabel } from "../shared/card-format";
import { squaresHistoryRpc, squaresWatchSub } from "../shared/viewer-rpc";
import {
  appendLiveActivity,
  applySnapshot,
  buildViewerStream,
  prependOlderPage,
  type ReplyPreview,
  type ViewerState,
} from "../shared/viewer-state";
import { squareMarkdownOverrides, squareMarkdownTokens } from "./markdown";
import { squareCardChrome, squarePalette, squareRefChipStyle, type SquarePalette } from "./palette";

interface ViewerProps extends Pick<PluginHostProps, "theme" | "layout"> {
  squarePath: string;
  cwd?: string;
  focusId?: string;
  focusKey?: string;
  platform: PluginPlatform;
  contextLines?: string[];
  onBack?: () => void;
  onResolved?: (path: string) => void;
}

function PresenceMark({
  kind,
  palette,
  liveColor,
}: {
  kind: "live" | "connecting" | "error" | "active" | "watching" | "away";
  palette: SquarePalette;
  liveColor?: string;
}) {
  const { accent, foregroundMuted, statusSuccess, statusWarning, statusDanger } = palette.theme.colors;
  if (kind === "live" || kind === "connecting" || kind === "error") {
    const tone = kind === "live" ? (liveColor ?? statusSuccess) : kind === "connecting" ? statusWarning : statusDanger;
    return (
      <View
        accessibilityLabel={kind}
        style={{
          width: 9,
          height: 9,
          borderRadius: 4.5,
          borderWidth: 0.75,
          borderColor: withAlpha(tone, 0.48),
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: tone }} />
      </View>
    );
  }
  if (kind === "active") {
    return <View style={{ width: 4.5, height: 4.5, borderRadius: 2.25, backgroundColor: accent, flexShrink: 0 }} />;
  }
  if (kind === "watching") {
    return (
      <View
        style={{
          width: 7.5,
          height: 7.5,
          borderRadius: 4,
          borderWidth: 0.85,
          borderColor: accent,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <View style={{ width: 2.5, height: 2.5, borderRadius: 1.25, backgroundColor: accent }} />
      </View>
    );
  }
  return (
    <View
      style={{
        width: 5.5,
        height: 5.5,
        borderRadius: 3,
        borderWidth: 0.85,
        borderColor: withAlpha(foregroundMuted, 0.55),
        flexShrink: 0,
      }}
    />
  );
}

function InlineReplyBar({
  reply,
  onSeek,
  palette,
  type,
}: {
  reply: ReplyPreview;
  onSeek: (id: string) => void;
  palette: SquarePalette;
  type: Typography;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Jump to ${reply.id}`}
      hitSlop={hitSlop}
      onPress={() => onSeek(reply.id)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "baseline",
        gap: 5,
        marginBottom: 3,
        minWidth: 0,
        opacity: pressed ? 0.65 : 1,
      })}
    >
      <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>↩</Text>
      {reply.author !== undefined && (
        <Text style={{ ...type.sm, fontWeight: fontWeights.medium, color: palette.theme.colors.foregroundMuted, flexShrink: 0 }}>
          {reply.author}
        </Text>
      )}
      <Text numberOfLines={1} style={{ ...type.sm, color: palette.faint, flex: 1, minWidth: 0 }}>
        {reply.snippet ?? reply.id}
      </Text>
    </Pressable>
  );
}

function CollapsibleUtterance({
  text,
  focused,
  fadeSurface,
  palette,
  type,
  platform,
}: {
  text: string;
  focused: boolean;
  fadeSurface: string;
  palette: SquarePalette;
  type: Typography;
  platform: PluginPlatform;
}) {
  const [expanded, setExpanded] = useState(focused);
  const [contentHeight, setContentHeight] = useState(0);
  const tokens = useMemo(() => squareMarkdownTokens(palette), [palette]);
  const overrides = useMemo(() => squareMarkdownOverrides(palette), [palette]);

  useEffect(() => {
    if (focused) setExpanded(true);
  }, [focused]);

  const lineHeight = type.body.lineHeight ?? 21;
  const collapsedMaxHeight = Math.round(lineHeight * 5 + 2);
  const overflows = contentHeight > collapsedMaxHeight + Math.round(lineHeight * 0.75);
  const collapsed = overflows && !expanded;
  const hiddenLines = Math.max(1, Math.round((contentHeight - collapsedMaxHeight) / lineHeight));

  const fadeStyle = useMemo(
    () =>
      bgImageStyle(platform, [
        {
          image: `linear-gradient(180deg, ${withAlpha(fadeSurface, 0)} 0%, ${withAlpha(fadeSurface, 0.86)} 68%, ${fadeSurface} 100%)`,
        },
      ]),
    [fadeSurface, platform],
  );

  const body = (
    <View style={collapsed ? { maxHeight: collapsedMaxHeight, overflow: "hidden", position: "relative" } : undefined}>
      <View onLayout={event => setContentHeight(Math.ceil(event.nativeEvent.layout.height))}>
        <MarkdownBlock
          text={text}
          tokens={tokens}
          type={type}
          overrides={overrides}
          openLinks={!collapsed}
        />
      </View>
      {collapsed && (
        <View
          pointerEvents="none"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: 0,
            height: Math.round(lineHeight * 1.5),
            ...fadeStyle,
          }}
        />
      )}
    </View>
  );

  if (!overflows) return body;

  return (
    <View>
      {collapsed ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Show ${hiddenLines} more lines`}
          onPress={() => setExpanded(true)}
          style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1 })}
        >
          {body}
        </Pressable>
      ) : (
        body
      )}
      {(!focused || collapsed) && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={collapsed ? `Show ${hiddenLines} more lines` : "Collapse message"}
          hitSlop={hitSlop}
          onPress={() => setExpanded(value => !value)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            alignSelf: "flex-start",
            gap: 4,
            paddingTop: 3,
            opacity: pressed ? 0.65 : 1,
          })}
        >
          <Text style={{ ...type.sm, fontWeight: fontWeights.medium, color: palette.theme.colors.foregroundMuted }}>
            {collapsed ? `+${hiddenLines} lines` : "Collapse"}
          </Text>
          <Icon name={collapsed ? "ChevronDown" : "ChevronUp"} size={11} color={palette.faint} />
        </Pressable>
      )}
    </View>
  );
}

export function SquareViewer({
  squarePath,
  cwd,
  focusId,
  focusKey,
  theme,
  layout,
  platform,
  contextLines,
  onBack,
  onResolved,
}: ViewerProps) {
  const palette = useMemo(() => squarePalette(theme), [theme]);
  const slipChrome = useMemo(() => squareCardChrome(palette, platform), [palette, platform]);
  const chipStyle = useMemo(() => squareRefChipStyle(palette), [palette]);
  const type = useMemo(() => typography(theme, platform), [theme, platform]);
  const colors = theme.colors;

  const [state, setState] = useState<ViewerState>();
  const [loading, setLoading] = useState(false);
  const [pageError, setPageError] = useState("");
  const [unreadNew, setUnreadNew] = useState(0);
  const [showContext, setShowContext] = useState(false);
  const [viewerWidth, setViewerWidth] = useState(layout.compact ? 360 : 720);
  const [activeFocusId, setActiveFocusId] = useState(focusId);
  const [seekSeq, setSeekSeq] = useState(0);

  const scroll = useRef<ScrollView>(null);
  const viewport = useRef({ pinned: true, height: 0, offset: 0, prepending: false });
  const rowOffsets = useRef(new Map<string, number>());
  const seeking = useRef(focusId);
  const padX = layout.compact ? 14 : 22;

  const scrollToKnownRow = useCallback((id: string, animated: boolean) => {
    const y = rowOffsets.current.get(id);
    if (y === undefined) return false;
    seeking.current = undefined;
    viewport.current.pinned = false;
    scroll.current?.scrollTo({ y: Math.max(0, y - 12), animated });
    return true;
  }, []);

  const seekToActivity = useCallback((id: string) => {
    setActiveFocusId(id);
    seeking.current = id;
    if (!scrollToKnownRow(id, true)) setSeekSeq(value => value + 1);
  }, [scrollToKnownRow]);

  useEffect(() => {
    setActiveFocusId(focusId);
    seeking.current = focusId;
    if (focusId && !scrollToKnownRow(focusId, true)) {
      setSeekSeq(value => value + 1);
    }
  }, [focusKey, focusId, scrollToKnownRow]);

  const history = useRpc(squaresHistoryRpc);
  const subscription = useSubscription(squaresWatchSub, { path: squarePath, cwd }, event => {
    if (event.type === "snapshot") {
      rowOffsets.current.clear();
      setState(applySnapshot(event));
      onResolved?.(event.path);
    } else if (event.type === "activity") {
      setState(current => current && appendLiveActivity(current, event.activity));
      if (!viewport.current.pinned) setUnreadNew(count => count + 1);
    } else {
      const { type: _ignored, ...status } = event;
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
      setState(current => (current?.oldestId === before ? prependOlderPage(current, page) : current));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [before, cwd, history, loading, squarePath]);

  // Page backward when seeking an activity older than the loaded page.
  useEffect(() => {
    const id = seeking.current;
    if (!state || !id) return;
    if (state.activities.some(row => row.id === id)) {
      scrollToKnownRow(id, false);
      return;
    }
    if (state.hasMore && before && /^act\/\d+$/.test(id) && Number(id.slice(4)) < Number(before.slice(4))) {
      if (!pageError) void loadOlder();
    } else {
      seeking.current = undefined;
      scroll.current?.scrollToEnd({ animated: false });
    }
  }, [state, before, pageError, loadOlder, scrollToKnownRow, seekSeq]);

  const stream = useMemo(() => (state ? buildViewerStream(state.activities) : []), [state]);
  const standing = useMemo(
    () => (state?.participants ?? []).filter(p => p.presence === "active" || p.presence === "watching" || p.presence === "away"),
    [state?.participants],
  );
  const departed = useMemo(
    () => (state?.participants ?? []).filter(p => p.presence === "done"),
    [state?.participants],
  );

  const twoColumn = !layout.compact && viewerWidth >= 500;
  const statusKind =
    subscription.status === "error"
      ? "error"
      : subscription.status === "live" && state
        ? "live"
        : "connecting";
  const hasDrawerInfo = Boolean(contextLines?.length || departed.length > 0 || state?.throttlePerMinute !== undefined);
  const now = Date.now();

  return (
    <View
      onLayout={event => setViewerWidth(Math.round(event.nativeEvent.layout.width))}
      style={{ flex: 1, minWidth: 0, position: "relative", backgroundColor: colors.surface0 }}
    >
      {/* Compact 2-row architectural header */}
      <View
        style={{
          paddingHorizontal: padX,
          paddingTop: layout.compact ? 9 : 11,
          paddingBottom: layout.compact ? 8 : 9,
          gap: 6,
          borderBottomWidth: hairlineWidth,
          borderBottomColor: colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          {onBack && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Back to Squares"
              onPress={onBack}
              hitSlop={hitSlop}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                opacity: pressed ? 0.65 : 1,
                marginRight: 2,
              })}
            >
              <Icon name="ChevronLeft" size={14} color={colors.foregroundMuted} />
              {twoColumn && <Text style={{ ...type.sm, color: colors.foregroundMuted }}>Squares</Text>}
            </Pressable>
          )}
          <View style={{ width: 5, height: 5, backgroundColor: palette.theme.colors.accent, flexShrink: 0 }} />
          <Text
            numberOfLines={1}
            style={{ ...type.base, flex: 1, minWidth: 0, color: colors.foreground, fontWeight: fontWeights.semibold }}
          >
            {state?.name ?? shortOrigin(squarePath)}
          </Text>
          {state && (
            <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>
              {state.totalMatches} {state.totalMatches === 1 ? "act" : "acts"}
              {twoColumn && state.hardCap !== null ? ` · cap ${state.hardCap}` : ""}
            </Text>
          )}
          <PresenceMark kind={statusKind} palette={palette} liveColor={colors.statusSuccess} />
        </View>

        {state && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flex: 1, minWidth: 0 }}
              contentContainerStyle={{ alignItems: "center", gap: twoColumn ? 13 : 10 }}
            >
              {standing.length === 0 ? (
                <Text style={{ ...type.sm, color: palette.faint }}>nobody standing right now</Text>
              ) : (
                standing.map(({ name, presence }) => (
                  <View
                    key={name}
                    accessibilityLabel={`${name}, ${presence}`}
                    style={{ flexDirection: "row", alignItems: "center", gap: 5 }}
                  >
                    <PresenceMark
                      kind={presence === "watching" ? "watching" : presence === "away" ? "away" : "active"}
                      palette={palette}
                    />
                    <Text
                      style={{
                        ...type.sm,
                        color: presence === "away" ? colors.foregroundMuted : colors.foreground,
                      }}
                    >
                      {formatHandle(name)}
                    </Text>
                  </View>
                ))
              )}
            </ScrollView>

            {hasDrawerInfo ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={showContext ? "Hide square context" : "Show square context"}
                hitSlop={hitSlop}
                onPress={() => setShowContext(value => !value)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  flexShrink: 0,
                  opacity: pressed ? 0.65 : 1,
                })}
              >
                <Text style={{ ...type.monoSm, color: palette.faint }}>
                  {state.standingCount} here
                  {twoColumn ? " · context" : ""}
                </Text>
                <Icon name={showContext ? "ChevronUp" : "ChevronDown"} size={11} color={palette.faint} />
              </Pressable>
            ) : (
              <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>
                {state.standingCount} here
              </Text>
            )}
          </View>
        )}

        {showContext && hasDrawerInfo && (
          <View
            style={{
              paddingTop: 6,
              borderTopWidth: hairlineWidth,
              borderTopColor: palette.divider,
              gap: 4,
            }}
          >
            {!!contextLines?.length && (
              <Text selectable style={{ ...type.sm, color: colors.foregroundMuted }}>
                {contextLines.join("\n")}
              </Text>
            )}
            {(state?.hardCap !== null || state?.throttlePerMinute !== undefined || departed.length > 0) && (
              <Text style={{ ...type.monoSm, color: palette.faint }}>
                {[
                  state?.hardCap !== null && state?.hardCap !== undefined ? `cap ${state.hardCap}` : undefined,
                  state?.throttlePerMinute !== undefined ? `${state.throttlePerMinute}/min` : undefined,
                  departed.length > 0 ? `stepped out: ${departed.map(p => formatHandle(p.name)).join(", ")}` : undefined,
                ].filter(Boolean).join(" · ")}
              </Text>
            )}
          </View>
        )}
      </View>

      {subscription.status === "error" && (
        <Text selectable style={{ ...type.sm, paddingHorizontal: padX, paddingVertical: 10, color: colors.statusDanger }}>
          {subscription.error.message}
        </Text>
      )}

      {state && (
        <ScrollView
          ref={scroll}
          style={{ flex: 1 }}
          contentContainerStyle={{
            paddingHorizontal: padX,
            paddingTop: 8,
            paddingBottom: 44,
            maxWidth: 820,
            width: "100%",
            alignSelf: "center",
          }}
          scrollEventThrottle={32}
          onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
            const view = viewport.current;
            view.offset = contentOffset.y;
            view.pinned = contentSize.height - layoutMeasurement.height - contentOffset.y < 48;
            if (view.pinned) setUnreadNew(0);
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
          {state.hasMore && (
            <Pressable
              accessibilityRole="button"
              onPress={loadOlder}
              disabled={loading}
              hitSlop={hitSlop}
              style={({ pressed }) => ({
                alignSelf: "center",
                paddingVertical: 6,
                paddingHorizontal: 10,
                opacity: pressed ? 0.65 : 1,
              })}
            >
              <Text style={{ ...type.monoSm, color: colors.foregroundMuted }}>
                {loading ? "Loading older…" : "↑ Load older"}
              </Text>
            </Pressable>
          )}
          {!!pageError && <Text style={{ ...type.sm, color: colors.statusDanger, paddingVertical: 4 }}>{pageError}</Text>}
          {stream.length === 0 && (
            <Text style={{ ...type.sm, color: palette.faint, paddingVertical: 12 }}>○ Quiet — no activity yet</Text>
          )}

          {stream.map((entry, index) => {
            const focusHighlight = {
              marginHorizontal: -padX,
              paddingLeft: padX - 2,
              paddingRight: padX,
              borderLeftWidth: 2,
              borderLeftColor: palette.warm,
              backgroundColor: palette.focusWash,
            };

            if (entry.type === "transition") {
              const focused = activeFocusId !== undefined && entry.ids.includes(activeFocusId);
              const time = timeLabel(entry.at, now, !twoColumn);
              return (
                <View
                  key={entry.key}
                  onLayout={({ nativeEvent: { layout: { y } } }) => {
                    for (const id of entry.ids) rowOffsets.current.set(id, y);
                    if (seeking.current && entry.ids.includes(seeking.current)) {
                      scrollToKnownRow(seeking.current, false);
                    }
                  }}
                  style={[
                    { flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 6 },
                    focused && focusHighlight,
                  ]}
                >
                  <Text selectable style={{ ...type.monoSm, color: palette.faint, flexShrink: 1 }}>
                    {entry.text} · {time}
                  </Text>
                  <View style={{ flex: 1, minWidth: 20, height: hairlineWidth, backgroundColor: palette.divider }} />
                </View>
              );
            }

            const { activity: row, speaker, directedTo, continuation, replyPreview } = entry;
            const focused = row.id === activeFocusId;
            const grouped = continuation && !focused;
            const time = timeLabel(row.at, now, !twoColumn);
            const ruled = index > 0 && !grouped && !focused;
            const bodyText = row.body && row.body.length > 0 ? row.body : "*(structured activity)*";
            const fadeSurface = focused ? palette.focusWash : colors.surface0;

            const refBadge = (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Focus ${row.id}`}
                hitSlop={hitSlop}
                onPress={() => setActiveFocusId(current => (current === row.id ? undefined : row.id))}
                style={[chipStyle, { flexShrink: 0 }]}
              >
                <Text numberOfLines={1} style={{ ...type.monoSm, color: focused ? palette.warm : palette.theme.colors.accent }}>
                  {row.id}
                </Text>
              </Pressable>
            );
            const replyBar = replyPreview ? (
              <InlineReplyBar reply={replyPreview} onSeek={seekToActivity} palette={palette} type={type} />
            ) : null;
            const utterance = (
              <CollapsibleUtterance
                text={bodyText}
                focused={focused}
                fadeSurface={fadeSurface}
                palette={palette}
                type={type}
                platform={platform}
              />
            );

            return (
              <View
                key={row.id}
                onLayout={({ nativeEvent: { layout: { y } } }) => {
                  rowOffsets.current.set(row.id, y);
                  if (seeking.current === row.id) {
                    scrollToKnownRow(row.id, false);
                  }
                }}
                style={[
                  {
                    paddingTop: grouped ? 3 : 10,
                    paddingBottom: grouped ? 6 : 10,
                    borderTopWidth: ruled ? hairlineWidth : 0,
                    borderTopColor: palette.divider,
                  },
                  focused && focusHighlight,
                ]}
              >
                {twoColumn ? (
                  <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
                    <View style={{ width: 112, flexShrink: 0, paddingRight: 12, paddingTop: 1 }}>
                      {grouped ? (
                        <Text style={{ ...type.monoSm, color: withAlpha(palette.faint, 0.72) }}>{time}</Text>
                      ) : (
                        <>
                          <Text
                            numberOfLines={1}
                            style={{ ...type.sm, color: palette.name, fontWeight: fontWeights.semibold }}
                          >
                            {speaker}
                          </Text>
                          {directedTo !== undefined && (
                            <Text numberOfLines={1} style={{ ...type.sm, color: palette.warm }}>
                              {directedTo}
                            </Text>
                          )}
                          <Text style={{ ...type.monoSm, color: palette.faint }}>{time}</Text>
                        </>
                      )}
                    </View>

                    <View style={{ flex: 1, minWidth: 0 }}>
                      {replyBar}
                      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
                        <View style={{ flex: 1, minWidth: 0 }}>{utterance}</View>
                        <View style={{ paddingTop: 1 }}>{refBadge}</View>
                      </View>
                    </View>
                  </View>
                ) : (
                  <View>
                    {replyBar}
                    {!grouped && (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginBottom: 3 }}>
                        <Text numberOfLines={1} style={{ ...type.sm, flex: 1, minWidth: 0 }}>
                          <Text style={{ color: palette.name, fontWeight: fontWeights.semibold }}>{speaker}</Text>
                          {directedTo !== undefined && (
                            <Text style={{ color: palette.warm, fontWeight: fontWeights.medium }}> {directedTo}</Text>
                          )}
                          <Text style={{ color: palette.faint, fontVariant: ["tabular-nums"] }}>  {time}</Text>
                        </Text>
                        {refBadge}
                      </View>
                    )}
                    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                      <View style={{ flex: 1, minWidth: 0 }}>{utterance}</View>
                      {grouped && <View style={{ paddingTop: 1 }}>{refBadge}</View>}
                    </View>
                  </View>
                )}
              </View>
            );
          })}
        </ScrollView>
      )}

      {unreadNew > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Jump to ${unreadNew} new activities`}
          hitSlop={hitSlop}
          onPress={() => {
            viewport.current.pinned = true;
            setUnreadNew(0);
            scroll.current?.scrollToEnd({ animated: true });
          }}
          style={({ pressed }) => [
            slipChrome,
            {
              position: "absolute",
              bottom: 12,
              right: padX,
              borderRadius: 3,
              paddingHorizontal: 9,
              paddingVertical: 4,
              opacity: pressed ? 0.78 : 1,
            },
          ]}
        >
          <Text style={{ ...type.monoSm, color: colors.foreground }}>
            ↓ {unreadNew} new
          </Text>
        </Pressable>
      )}
    </View>
  );
}
