import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, Text, TextInput, View, type KeyboardEvent } from "react-native";
import { useRpc, useSubscription, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { MarkdownBlock } from "@astrosheep/paseo-ui/markdown";
import {
  bgImageStyle,
  fontWeights,
  hairlineWidth,
  hitSlop,
  isDarkTheme,
  typography,
  withAlpha,
  type PluginPlatform,
  type Typography,
} from "@astrosheep/paseo-ui/theme";
import { formatHandle, shortOrigin, timeLabel } from "../shared/card-format";
import { squaresHistoryRpc, squaresLeaveRpc, squaresSendRpc, squaresWatchSub, type HistoryPage } from "../shared/viewer-rpc";
import {
  appendLiveActivity,
  applyMentionCompletion,
  applySnapshot,
  buildViewerStream,
  computeKeyboardOverlap,
  draftHasStandingMention,
  findActiveMention,
  formatViewerTransition,
  inferCursorAfterEdit,
  prependOlderPage,
  rankMentionCandidates,
  reconcileScrollEvent,
  reconcileScrollViewport,
  resolveFocusedKeyboardFrame,
  singleLineSnippet,
  viewerPresence,
  type KeyboardState,
  type MentionCandidate,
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
  kind: "live" | "connecting" | "error" | MentionCandidate["presence"];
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

function RosterMention({ person, onMention, palette, type }: {
  person: MentionCandidate;
  onMention: (name: string) => void;
  palette: SquarePalette;
  type: Typography;
}) {
  const { name, presence } = person;
  const { foreground, foregroundMuted } = palette.theme.colors;
  const muted = presence === "lingering" || presence === "away";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${formatHandle(name)}, ${presence === "lingering" ? "idle" : presence}`}
      disabled={name.toLowerCase() === "human"}
      onPress={() => onMention(name)}
      hitSlop={hitSlop}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, opacity: pressed ? 0.65 : 1 })}
    >
      <PresenceMark kind={presence} palette={palette} />
      <Text style={{ ...type.sm, color: muted ? foregroundMuted : foreground }}>{formatHandle(name)}</Text>
    </Pressable>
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

  const lineHeight = type.base.lineHeight ?? 21;
  const collapsedMaxHeight = Math.round(lineHeight * 5 + 2);
  const overflows = contentHeight > collapsedMaxHeight + Math.round(lineHeight * 0.85);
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

  return (
    <View>
      <View
        style={
          collapsed
            ? { height: collapsedMaxHeight, overflow: "hidden", position: "relative" }
            : { position: "relative" }
        }
      >
        <View
          style={collapsed ? { position: "absolute", top: 0, left: 0, right: 0 } : undefined}
          onLayout={event => {
            const next = Math.ceil(event.nativeEvent.layout.height);
            setContentHeight(prev => (Math.abs(prev - next) <= 1 ? prev : next));
          }}
        >
          <MarkdownBlock
            text={text}
            tokens={tokens}
            type={type}
            overrides={overrides}
            openLinks={!collapsed}
          />
        </View>
        {collapsed && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Show ${hiddenLines} more lines`}
            onPress={() => setExpanded(true)}
            style={({ pressed }) => ({
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              justifyContent: "flex-end",
              opacity: pressed ? 0.85 : 1,
            })}
          >
            <View
              pointerEvents="none"
              style={{
                height: Math.round(lineHeight * 1.6),
                ...fadeStyle,
              }}
            />
          </Pressable>
        )}
      </View>
      {overflows && (!focused || collapsed) && (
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

function MentionLabel({
  name,
  matchRange,
  palette,
  type,
  colors,
}: {
  name: string;
  matchRange?: [number, number];
  palette: SquarePalette;
  type: Typography;
  colors: PluginHostProps["theme"]["colors"];
}) {
  if (!matchRange) {
    return (
      <Text numberOfLines={1} style={{ ...type.base, flex: 1, minWidth: 0, color: colors.foreground, fontWeight: fontWeights.medium }}>
        <Text style={{ color: palette.faint }}>@</Text>
        {name}
      </Text>
    );
  }
  const [start, end] = matchRange;
  return (
    <Text numberOfLines={1} style={{ ...type.base, flex: 1, minWidth: 0, color: colors.foregroundMuted }}>
      <Text style={{ color: palette.faint }}>@</Text>
      {name.slice(0, start)}
      <Text style={{ color: colors.foreground, fontWeight: fontWeights.semibold }}>{name.slice(start, end)}</Text>
      {name.slice(end)}
    </Text>
  );
}

function MentionAutocomplete({
  candidates,
  selectedIndex,
  keyboardScrollSeq,
  resetKey,
  onSelect,
  onHover,
  palette,
  type,
  colors,
  compact,
  platform,
  padX,
}: {
  candidates: readonly MentionCandidate[];
  selectedIndex: number;
  keyboardScrollSeq: number;
  resetKey: string;
  onSelect: (name: string) => void;
  onHover: (index: number) => void;
  palette: SquarePalette;
  type: Typography;
  colors: PluginHostProps["theme"]["colors"];
  compact: boolean;
  platform: PluginPlatform;
  padX: number;
}) {
  const listRef = useRef<ScrollView>(null);
  const selectedIndexRef = useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  const candidateCountRef = useRef(candidates.length);
  candidateCountRef.current = candidates.length;
  const dark = isDarkTheme(palette.theme);
  const rowHeight = compact ? 40 : 34;
  const maxHeight = compact ? 168 : 210;
  const activeBg = withAlpha(palette.theme.colors.accent, dark ? 0.16 : 0.11);

  useEffect(() => {
    listRef.current?.scrollTo({ y: 0, animated: false });
  }, [resetKey]);

  useEffect(() => {
    const contentHeight = candidateCountRef.current * (rowHeight + 2) + 6;
    if (platform !== "web" || keyboardScrollSeq === 0 || contentHeight <= maxHeight) return;
    listRef.current?.scrollTo({
      y: Math.max(0, selectedIndexRef.current * (rowHeight + 2) - rowHeight * 2),
      animated: false,
    });
  }, [keyboardScrollSeq, maxHeight, platform, rowHeight]);

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: padX,
        right: padX,
        bottom: 6,
      }}
    >
      <View
        style={{
          maxWidth: 820,
          width: "100%",
          alignSelf: "center",
          backgroundColor: colors.surface1,
          borderColor: colors.border,
          borderWidth: hairlineWidth,
          borderRadius: palette.card.borderRadius,
          boxShadow: palette.card.boxShadow,
          maxHeight,
          overflow: "hidden",
        }}
      >
        <ScrollView
          ref={listRef}
          showsVerticalScrollIndicator={false}
          {...(platform === "web" ? {} : { keyboardShouldPersistTaps: "handled" as const })}
          contentContainerStyle={{ padding: 4, gap: 2 }}
        >
          {candidates.map((candidate, index) => {
            const isSelected = platform === "web" && index === selectedIndex;
            const presenceLabel = candidate.presence === "lingering" ? "idle" : candidate.presence;
            return (
              <Pressable
                key={candidate.name}
                accessibilityRole="button"
                accessibilityLabel={`Mention ${formatHandle(candidate.name)}, ${presenceLabel}`}
                onPress={() => onSelect(candidate.name)}
                {...(platform === "web"
                  ? ({
                      onMouseDown: (event: { preventDefault?: () => void }) => event.preventDefault?.(),
                      onHoverIn: () => onHover(index),
                    } as Record<string, unknown>)
                  : {})}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: rowHeight,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 3,
                  backgroundColor: pressed || isSelected ? activeBg : "transparent",
                  ...(isSelected
                    ? { borderLeftWidth: 2, borderLeftColor: palette.theme.colors.accent, paddingLeft: 8 }
                    : {}),
                })}
              >
                <PresenceMark kind={candidate.presence} palette={palette} />
                <MentionLabel
                  name={candidate.name}
                  matchRange={candidate.matchRange}
                  palette={palette}
                  type={type}
                  colors={colors}
                />
                <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>
                  {presenceLabel}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>
    </View>
  );
}

interface SearchState {
  text: string;
  author?: string;
  loading: boolean;
  page?: HistoryPage;
  error?: string;
}

const emptySearch: SearchState = { text: "", loading: false };
type SetSearchTimer = typeof setTimeout;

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
  const [showSearch, setShowSearch] = useState(false);
  const [search, setSearch] = useState(emptySearch);
  const searchSeq = useRef(0);
  const searchTimer = useRef<ReturnType<SetSearchTimer> | undefined>(undefined);
  const searchButton = useRef<View>(null);
  const filtered = showSearch && Boolean(search.text.trim() || search.author);
  const [viewerWidth, setViewerWidth] = useState(layout.compact ? 360 : 720);
  const [activeFocusId, setActiveFocusId] = useState(focusId);
  const [seekSeq, setSeekSeq] = useState(0);
  const [draft, setDraft] = useState("");
  const [replyTarget, setReplyTarget] = useState<ReplyPreview | undefined>(undefined);
  const [sending, setSending] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [sendError, setSendError] = useState("");
  const [sendNotices, setSendNotices] = useState(() => [] as string[]);
  const [keyboardInset, setKeyboardInset] = useState(0);
  const [inputFocused, setInputFocused] = useState(false);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [selectedMentionIndex, setSelectedMentionIndex] = useState(0);
  const [mentionNavSeq, setMentionNavSeq] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState(-1);

  const rootRef = useRef<View>(null);
  const rootBoxRef = useRef({ width: 0, height: 0 });
  const keyboardStateRef = useRef<KeyboardState>({ status: "unknown" });
  const inputFocusedRef = useRef(false);
  const searchFocusedRef = useRef(false);
  const keyboardMeasureSeq = useRef(0);
  const composerEditSeq = useRef(0);
  const draftRef = useRef("");
  const selectionRef = useRef({ start: 0, end: 0 });
  const cancelCursorMoveRef = useRef<(() => void) | undefined>(undefined);
  const scroll = useRef<ScrollView>(null);
  const contentRef = useRef<View>(null);
  const inputRef = useRef<TextInput>(null);
  const viewport = useRef({
    pinned: !focusId,
    height: 0,
    viewportHeight: 0,
    repinning: false,
    offset: 0,
    prepending: false,
  });
  const rowOffsets = useRef(new Map() as Map<string, number>);
  const rowRefs = useRef(new Map() as Map<string, View>);
  const activeSeek = useRef({ token: 1, id: focusId ?? "", settled: false, until: 0 });
  const padX = layout.compact ? 14 : 22;

  const currentSeekId = () => {
    const cur = activeSeek.current;
    return cur.id && (!cur.settled || Date.now() <= cur.until) ? cur.id : "";
  };

  const beginManualScroll = useCallback(() => {
    viewport.current.repinning = false;
    activeSeek.current = { token: activeSeek.current.token + 1, id: "", settled: false, until: 0 };
  }, []);

  const hasFocusedInput = useCallback(() => inputFocusedRef.current || searchFocusedRef.current, []);

  const clearKeyboardInset = useCallback(() => {
    keyboardMeasureSeq.current += 1;
    setKeyboardInset(0);
  }, []);

  const blurSearchInput = useCallback(() => {
    searchFocusedRef.current = false;
    if (!hasFocusedInput()) clearKeyboardInset();
  }, [clearKeyboardInset, hasFocusedInput]);

  const syncKeyboardInset = useCallback(() => {
    const seq = ++keyboardMeasureSeq.current;
    if (platform === "web" || !hasFocusedInput()) {
      setKeyboardInset(prev => (prev === 0 ? prev : 0));
      return;
    }
    const frame = resolveFocusedKeyboardFrame(
      keyboardStateRef.current,
      typeof Keyboard.metrics === "function" ? () => Keyboard.metrics() : undefined,
    );
    if (!frame) {
      setKeyboardInset(prev => (prev === 0 ? prev : 0));
      return;
    }
    const node = rootRef.current;
    if (node && typeof node.measureInWindow === "function") {
      node.measureInWindow((_x, y, _w, height) => {
        if (keyboardMeasureSeq.current !== seq || !hasFocusedInput()) return;
        const state = keyboardStateRef.current;
        const latest = state.status === "shown" ? state.frame : state.status === "unknown" ? frame : null;
        if (!latest) return;
        const next = computeKeyboardOverlap({ y, height }, latest);
        setKeyboardInset(prev => (Math.abs(prev - next) <= 1 ? prev : next));
      });
      return;
    }
    const next = computeKeyboardOverlap(null, frame);
    setKeyboardInset(prev => (Math.abs(prev - next) <= 1 ? prev : next));
  }, [hasFocusedInput, platform]);

  useEffect(() => {
    if (platform === "web") return;
    const onShow = (event: KeyboardEvent) => {
      const coords = event?.endCoordinates;
      if (!coords || coords.height <= 0) {
        keyboardStateRef.current = { status: "hidden" };
        clearKeyboardInset();
        return;
      }
      keyboardStateRef.current = {
        status: "shown",
        frame: { screenY: coords.screenY, height: coords.height },
      };
      syncKeyboardInset();
    };
    const onHide = () => {
      keyboardStateRef.current = { status: "hidden" };
      clearKeyboardInset();
    };
    const subscriptions =
      platform === "ios"
        ? [
            Keyboard.addListener("keyboardWillShow", onShow),
            Keyboard.addListener("keyboardDidShow", onShow),
            Keyboard.addListener("keyboardWillChangeFrame", onShow),
            Keyboard.addListener("keyboardWillHide", onHide),
            Keyboard.addListener("keyboardDidHide", onHide),
          ]
        : [
            Keyboard.addListener("keyboardDidShow", onShow),
            Keyboard.addListener("keyboardDidHide", onHide),
          ];
    return () => {
      keyboardMeasureSeq.current += 1;
      for (const sub of subscriptions) sub.remove();
    };
  }, [clearKeyboardInset, platform, syncKeyboardInset]);

  const scrollToKnownRow = useCallback((id: string, animated: boolean) => {
    const token = activeSeek.current.token;
    if (!id || activeSeek.current.id !== id) return false;
    if (activeSeek.current.settled && Date.now() > activeSeek.current.until) return false;
    const applyY = (y: number) => {
      const cur = activeSeek.current;
      if (cur.token !== token || cur.id !== id) return;
      if (cur.settled && Date.now() > cur.until) return;
      rowOffsets.current.set(id, y);
      if (!cur.settled) {
        cur.settled = true;
        cur.until = Date.now() + 450;
      }
      viewport.current.pinned = false;
      scroll.current?.scrollTo({ y: Math.max(0, y - 12), animated });
    };
    const rowNode = rowRefs.current.get(id);
    const baseNode = contentRef.current;
    if (rowNode && baseNode && typeof rowNode.measureLayout === "function") {
      rowNode.measureLayout(
        baseNode,
        (_x, y) => applyY(y),
        () => {
          const cached = rowOffsets.current.get(id);
          if (cached !== undefined) applyY(cached);
        },
      );
      return true;
    }
    const cached = rowOffsets.current.get(id);
    if (cached === undefined) return false;
    applyY(cached);
    return true;
  }, []);

  const seekToActivity = useCallback((id: string) => {
    setActiveFocusId(id);
    activeSeek.current = { token: activeSeek.current.token + 1, id, settled: false, until: 0 };
    viewport.current.pinned = false;
    viewport.current.repinning = false;
    if (!scrollToKnownRow(id, false)) setSeekSeq(value => value + 1);
  }, [scrollToKnownRow]);

  const history = useRpc(squaresHistoryRpc);
  const requestMatches = async (seq: number, text: string, author?: string, previous?: HistoryPage) => {
    try {
      const page = await history({
        path: squarePath, cwd, before: previous?.oldestId,
        search: text.trim() || undefined, from: author ? [author] : undefined,
      });
      if (searchSeq.current !== seq) return;
      setSearch(current => ({ ...current, loading: false, page: previous ? prependOlderPage(previous, page) : page }));
    } catch (error) {
      if (searchSeq.current !== seq) return;
      setSearch(current => ({ ...current, loading: false, error: error instanceof Error ? error.message : String(error) }));
    }
  };

  const invalidateSearch = useCallback(() => {
    clearTimeout(searchTimer.current);
    return ++searchSeq.current;
  }, []);

  const updateSearch = (text: string, author?: string, debounce = false) => {
    // Fence in-flight pages immediately, even while the next text query is debouncing.
    const seq = invalidateSearch();
    const loading = Boolean(text.trim() || author);
    setSearch({ text, author, loading });
    if (!loading) return;
    if (debounce) searchTimer.current = setTimeout(() => void requestMatches(seq, text, author), 250);
    else void requestMatches(seq, text, author);
  };

  const closeSearch = useCallback(() => {
    invalidateSearch();
    blurSearchInput();
    setShowSearch(false);
    setSearch(emptySearch);
  }, [blurSearchInput, invalidateSearch]);

  useEffect(() => {
    if (focusId) {
      closeSearch();
      seekToActivity(focusId);
    } else {
      setActiveFocusId(undefined);
      activeSeek.current = { token: activeSeek.current.token + 1, id: "", settled: false, until: 0 };
    }
  }, [focusKey, focusId, closeSearch, seekToActivity]);

  useEffect(() => () => { invalidateSearch(); }, [invalidateSearch]);

  const loadOlderMatches = () => {
    if (search.loading || !search.page?.hasMore || !search.page.oldestId) return;
    setSearch(current => ({ ...current, loading: true, error: undefined }));
    void requestMatches(++searchSeq.current, search.text, search.author, search.page);
  };

  const sendMessage = useRpc(squaresSendRpc);
  const leaveSquare = useRpc(squaresLeaveRpc);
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
      viewport.current.prepending = !currentSeekId() && page.activities.length > 0;
      setState(current => (current?.oldestId === before ? prependOlderPage(current, page) : current));
    } catch (error) {
      setPageError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [before, cwd, history, loading, squarePath]);

  // Page backward when seeking an activity older than the loaded page.
  useEffect(() => {
    const cur = activeSeek.current;
    if (!state || !cur.id || cur.settled) return;
    if (state.activities.some(row => row.id === cur.id)) {
      scrollToKnownRow(cur.id, false);
      return;
    }
    if (state.hasMore && before && /^act\/\d+$/.test(cur.id) && Number(cur.id.slice(4)) < Number(before.slice(4))) {
      if (!pageError) void loadOlder();
    } else {
      activeSeek.current = { token: cur.token + 1, id: "", settled: false, until: 0 };
      viewport.current.pinned = true;
      scroll.current?.scrollToEnd({ animated: false });
    }
  }, [state, before, pageError, loadOlder, scrollToKnownRow, seekSeq]);

  const stream = useMemo(() => (state ? buildViewerStream(state.activities) : []), [state]);
  const participants = state?.participants;
  const speakers = useMemo(() => (participants ?? []).filter(p => p.presence !== "never-joined")
    .map(p => p.name).sort((a, b) => a.localeCompare(b)), [participants]);
  const standingMentionNames = useMemo(() => rankMentionCandidates(participants ?? [], "").map(({ name }) => name), [participants]);
  const reachCue = draft.trim().length > 0 && !replyTarget && !draftHasStandingMention(draft, standingMentionNames);
  const humanStanding = Boolean(state?.humanStanding);

  const activeMention = useMemo(
    () => (inputFocused && selection.start === selection.end ? findActiveMention(draft, selection.start) : null),
    [draft, inputFocused, selection.end, selection.start],
  );
  const mentionCandidates = useMemo(
    () => (activeMention ? rankMentionCandidates(participants ?? [], activeMention.query) : []),
    [activeMention, participants],
  );
  const mentionMenuOpen =
    activeMention !== null &&
    activeMention.start !== dismissedMentionStart &&
    mentionCandidates.length > 0;
  const safeSelectedMentionIndex =
    mentionCandidates.length > 0 ? Math.min(selectedMentionIndex, mentionCandidates.length - 1) : 0;

  useEffect(() => {
    setSelectedMentionIndex(0);
    setMentionNavSeq(0);
  }, [activeMention?.start, activeMention?.query]);

  useEffect(() => {
    if (dismissedMentionStart !== -1 && (activeMention === null || activeMention.start !== dismissedMentionStart)) {
      setDismissedMentionStart(-1);
    }
  }, [activeMention, dismissedMentionStart]);

  const cancelPendingCursorMove = useCallback(() => {
    cancelCursorMoveRef.current?.();
    cancelCursorMoveRef.current = undefined;
  }, []);

  useEffect(() => cancelPendingCursorMove, [cancelPendingCursorMove]);

  const updateSelection = useCallback((start: number, end: number) => {
    const prev = selectionRef.current;
    selectionRef.current = { start, end };
    if (prev.start !== start || prev.end !== end) {
      setSelection({ start, end });
    }
  }, []);

  const acceptMention = useCallback((name: string) => {
    const prevText = draftRef.current;
    const trigger = findActiveMention(prevText, selectionRef.current.start) ?? activeMention;
    if (!trigger) return;
    cancelPendingCursorMove();
    const { text: nextText, cursor: nextCursor } = applyMentionCompletion(prevText, trigger, name);
    composerEditSeq.current += 1;
    draftRef.current = nextText;
    setDraft(nextText);
    updateSelection(nextCursor, nextCursor);
    setDismissedMentionStart(-1);
    setSelectedMentionIndex(0);
    if (nextCursor < nextText.length || nextText === prevText) {
      const timer = setTimeout(() => {
        cancelCursorMoveRef.current = undefined;
        const node = inputRef.current as
          | (TextInput & { setSelectionRange?: (start: number, end: number) => void })
          | null;
        if (node && typeof node.setSelectionRange === "function") {
          node.setSelectionRange(nextCursor, nextCursor);
        } else {
          node?.setSelection?.(nextCursor, nextCursor);
        }
      }, 0);
      cancelCursorMoveRef.current = () => clearTimeout(timer);
    }
    if (platform === "web") inputRef.current?.focus();
  }, [activeMention, cancelPendingCursorMove, platform, updateSelection]);

  const insertMention = useCallback((name: string) => {
    if (name.toLowerCase() === "human") return;
    cancelPendingCursorMove();
    const token = formatHandle(name);
    composerEditSeq.current += 1;
    const current = draftRef.current;
    if (!current.endsWith(`${token} `)) {
      const prefix = current.length === 0 || /\s$/.test(current) ? current : `${current} `;
      const next = `${prefix}${token} `;
      draftRef.current = next;
      setDraft(next);
      updateSelection(next.length, next.length);
    }
    inputRef.current?.focus();
  }, [cancelPendingCursorMove, updateSelection]);

  const handleSend = useCallback(async () => {
    if (sending || draft.trim().length === 0) return;
    cancelPendingCursorMove();
    const body = draft;
    const reply = replyTarget;
    const sendEpoch = ++composerEditSeq.current;
    setSending(true);
    setSendError("");
    setSendNotices([]);
    draftRef.current = "";
    setDraft("");
    updateSelection(0, 0);
    setDismissedMentionStart(-1);
    setReplyTarget(undefined);
    try {
      const res = await sendMessage({
        path: squarePath,
        cwd,
        body,
        ...(reply ? { reply: reply.id } : {}),
      });
      setSendNotices(res.notices);
      beginManualScroll();
      viewport.current.pinned = true;
      setUnreadNew(0);
      // Let the authoritative live watch stream append join/say in monotonic index order.
      scroll.current?.scrollToEnd({ animated: true });
    } catch (error) {
      if (composerEditSeq.current === sendEpoch) {
        draftRef.current = body;
        setDraft(body);
        updateSelection(body.length, body.length);
        setReplyTarget(reply);
      }
      setSendError(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }, [beginManualScroll, cancelPendingCursorMove, cwd, draft, replyTarget, sendMessage, sending, squarePath, updateSelection]);

  const handleLeave = useCallback(async () => {
    if (leaving) return;
    setLeaving(true);
    setSendError("");
    try {
      await leaveSquare({ path: squarePath, cwd });
    } catch (error) {
      setSendError(error instanceof Error ? error.message : String(error));
    } finally {
      setLeaving(false);
    }
  }, [cwd, leaveSquare, leaving, squarePath]);

  const twoColumn = !layout.compact && viewerWidth >= 500;
  const statusKind =
    subscription.status === "error"
      ? "error"
      : subscription.status === "live" && state
        ? "live"
        : "connecting";
  const context = state?.context ?? contextLines;
  const roster = state ? viewerPresence(state, Boolean(context?.length)) : undefined;
  const hasDrawerInfo = roster?.hasDrawerInfo ?? Boolean(context?.length);
  const now = Date.now();

  const escapeSearch = (event: {
    key?: string;
    nativeEvent: { key?: string; isComposing?: boolean; keyCode?: number };
    preventDefault(): void;
    stopPropagation(): void;
  }) => {
    const { key, isComposing, keyCode } = event.nativeEvent;
    if ((event.key ?? key) !== "Escape" || isComposing || keyCode === 229) return;
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
    searchButton.current?.focus();
  };

  return (
    <View
      ref={rootRef}
      collapsable={false}
      onLayout={event => {
        const nextWidth = Math.round(event.nativeEvent.layout.width);
        const nextHeight = Math.round(event.nativeEvent.layout.height);
        const changed =
          Math.abs(rootBoxRef.current.width - nextWidth) > 1 ||
          Math.abs(rootBoxRef.current.height - nextHeight) > 1;
        if (changed) {
          rootBoxRef.current = { width: nextWidth, height: nextHeight };
          setViewerWidth(prev => (Math.abs(prev - nextWidth) <= 1 ? prev : nextWidth));
          if (platform !== "web" && hasFocusedInput() && keyboardStateRef.current.status !== "hidden") {
            syncKeyboardInset();
          }
        }
      }}
      style={{
        flex: 1,
        minWidth: 0,
        position: "relative",
        backgroundColor: colors.surface0,
        paddingBottom: keyboardInset,
      }}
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
          <View style={{ width: 6, height: 6, borderRadius: palette.seal.borderRadius, backgroundColor: palette.theme.colors.accent, flexShrink: 0 }} />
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
          <Pressable
            ref={searchButton}
            accessibilityRole="button"
            accessibilityLabel={showSearch ? "Close search" : "Search"}
            accessibilityState={{ expanded: showSearch }}
            onPress={() => showSearch ? closeSearch() : setShowSearch(true)}
            hitSlop={hitSlop}
            style={({ pressed }) => ({ paddingHorizontal: 4, opacity: pressed ? 0.65 : 1 })}
          >
            <Icon name={showSearch ? "X" : "Search"} size={14} color={showSearch ? colors.accent : palette.faint} />
          </Pressable>
          <PresenceMark kind={statusKind} palette={palette} liveColor={colors.statusSuccess} />
        </View>

        {(roster || hasDrawerInfo) && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            <ScrollView
              horizontal
              {...(platform === "web" ? {} : { keyboardShouldPersistTaps: "handled" as const })}
              showsHorizontalScrollIndicator={false}
              style={{ flex: 1, minWidth: 0 }}
              contentContainerStyle={{ alignItems: "center", gap: twoColumn ? 13 : 10 }}
            >
              {roster?.activeHere.length === 0 ? (
                <Text style={{ ...type.sm, color: palette.faint }}>nobody active right now</Text>
              ) : (
                roster?.activeHere.map(person => (
                  <RosterMention key={person.name} person={person} onMention={insertMention} palette={palette} type={type} />
                ))
              )}
            </ScrollView>

            {hasDrawerInfo ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={roster ? `Square context, ${roster.summary}` : "Square context"}
                accessibilityState={{ expanded: showContext }}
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
                <Text style={{ ...type.monoSm, color: palette.faint }}>{roster?.summary ?? "Context"}</Text>
                <Icon name={showContext ? "ChevronUp" : "ChevronDown"} size={11} color={palette.faint} />
              </Pressable>
            ) : (
              <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>{roster?.summary}</Text>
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
            {!!context?.length && (
              <MarkdownBlock
                text={context.join("\n")}
                tokens={squareMarkdownTokens(palette)}
                type={type}
                prose="sm"
                overrides={squareMarkdownOverrides(palette)}
              />
            )}
            {roster && ([["idle", roster.lingering], ["away", roster.away]] as const).map(([label, people]) => people.length > 0 && (
              <View key={label} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text style={{ ...type.monoSm, color: palette.faint }}>{label}:</Text>
                <ScrollView
                  horizontal
                  {...(platform === "web" ? {} : { keyboardShouldPersistTaps: "handled" as const })}
                  showsHorizontalScrollIndicator={false}
                  style={{ flex: 1, minWidth: 0 }}
                  contentContainerStyle={{ alignItems: "center", gap: 10 }}
                >
                  {people.map(person => (
                    <RosterMention key={person.name} person={person} onMention={insertMention} palette={palette} type={type} />
                  ))}
                </ScrollView>
              </View>
            ))}
            {roster && (state?.hardCap != null || state?.throttlePerMinute !== undefined || roster.departed.length > 0) && (
              <Text style={{ ...type.monoSm, color: palette.faint }}>
                {[
                  state?.hardCap != null ? `cap ${state.hardCap}` : undefined,
                  state?.throttlePerMinute !== undefined ? `${state.throttlePerMinute}/min` : undefined,
                  roster.departed.length > 0 ? `stepped out: ${roster.departed.map(formatHandle).join(", ")}` : undefined,
                ].filter(Boolean).join(" · ")}
              </Text>
            )}
          </View>
        )}
      </View>

      {showSearch && (
        <View
          {...(platform === "web" ? { onKeyDown: escapeSearch } : {})}
          style={{
            backgroundColor: colors.surface1, borderBottomWidth: hairlineWidth, borderBottomColor: palette.divider,
            paddingHorizontal: padX, paddingVertical: 6, gap: 5,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Search" size={13} color={palette.faint} />
            <TextInput
              autoFocus={platform === "web"}
              accessibilityLabel="Search square activity"
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              value={search.text}
              onChangeText={text => updateSearch(text, search.author, true)}
              onFocus={() => {
                searchFocusedRef.current = true;
                syncKeyboardInset();
              }}
              onBlur={blurSearchInput}
              onKeyPress={platform === "web" ? escapeSearch : undefined}
              placeholder="Search text, /regex/, or act/N…"
              placeholderTextColor={palette.faint}
              style={{ ...type.sm, color: colors.foreground, flex: 1, minWidth: 0, paddingVertical: 3 }}
            />
            {!!search.text && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Clear search text"
                hitSlop={hitSlop}
                onPress={() => updateSearch("", search.author)}
              >
                <Icon name="X" size={13} color={palette.faint} />
              </Pressable>
            )}
          </View>
          {speakers.length > 0 && (
            <ScrollView
              horizontal
              {...(platform === "web" ? {} : { keyboardShouldPersistTaps: "handled" as const })}
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={{ alignItems: "center", gap: 5 }}
            >
              {speakers.map(name => {
                const selected = search.author === name;
                return (
                  <Pressable
                    key={name}
                    accessibilityRole="button"
                    accessibilityLabel={`Filter by ${formatHandle(name)}`}
                    accessibilityState={{ selected }}
                    onPress={() => updateSearch(search.text, selected ? undefined : name)}
                    style={[
                      chipStyle,
                      !selected && { backgroundColor: colors.surface0, borderColor: palette.divider },
                    ]}
                  >
                    <Text style={{ ...type.monoSm, color: selected ? colors.accent : colors.foregroundMuted }}>
                      {formatHandle(name)}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          )}
        </View>
      )}

      {subscription.status === "error" && (
        <Text selectable style={{ ...type.sm, paddingHorizontal: padX, paddingVertical: 10, color: colors.statusDanger }}>
          {subscription.error.message}
        </Text>
      )}

      <View style={{ flex: 1, minHeight: 0, position: "relative" }}>
      {state && (
        <ScrollView
          ref={scroll}
          // Keep the live list mounted at its current scroll position behind filtered results.
          aria-hidden={filtered}
          pointerEvents={filtered ? "none" : "auto"}
          style={{ flex: 1, ...(platform === "web" && filtered ? { visibility: "hidden" as const } : {}) }}
          scrollEventThrottle={32}
          onScrollBeginDrag={beginManualScroll}
          onTouchStart={beginManualScroll}
          {...(platform === "web"
            ? ({ onWheel: beginManualScroll, onMouseDown: beginManualScroll } as Record<string, unknown>)
            : {
                keyboardShouldPersistTaps: "handled" as const,
                keyboardDismissMode: "on-drag" as const,
                onLayout: ({ nativeEvent: { layout: { height } } }: { nativeEvent: { layout: { height: number } } }) => {
                  const view = viewport.current;
                  if (reconcileScrollViewport(view, height, view.height, Boolean(currentSeekId()))) {
                    scroll.current?.scrollToEnd({ animated: false });
                  }
                },
              })}
          onScroll={({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }) => {
            const view = viewport.current;
            view.offset = contentOffset.y;
            if (platform === "web") {
              if (currentSeekId()) return;
              view.pinned = contentSize.height - layoutMeasurement.height - contentOffset.y < 48;
              if (view.pinned) setUnreadNew(prev => (prev === 0 ? prev : 0));
              return;
            }
            const next = reconcileScrollEvent(
              view,
              {
                offsetY: contentOffset.y,
                contentHeight: contentSize.height,
                viewportHeight: layoutMeasurement.height,
              },
              Boolean(currentSeekId()),
            );
            if (next.scrollToEnd) {
              scroll.current?.scrollToEnd({ animated: false });
              return;
            }
            if (next.pinned) setUnreadNew(prev => (prev === 0 ? prev : 0));
          }}
          onContentSizeChange={(_, height) => {
            const view = viewport.current;
            const prevHeight = view.height;
            const delta = Math.abs(height - prevHeight);
            view.height = height;
            const seekId = currentSeekId();
            if (view.prepending) {
              scroll.current?.scrollTo({ y: view.offset + height - prevHeight, animated: false });
              view.prepending = false;
            } else if (seekId && delta >= 1) {
              scrollToKnownRow(seekId, false);
            } else if (delta >= 1 && view.pinned && !seekId) {
              scroll.current?.scrollToEnd({ animated: false });
            }
          }}
        >
          <View
            ref={contentRef}
            style={{
              paddingHorizontal: padX,
              paddingTop: 8,
              paddingBottom: 40,
              maxWidth: 820,
              width: "100%",
              alignSelf: "center",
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
                  ref={node => {
                    for (const id of entry.ids) {
                      if (node) rowRefs.current.set(id, node);
                      else rowRefs.current.delete(id);
                    }
                  }}
                  onLayout={({ nativeEvent: { layout: { y } } }) => {
                    const prevY = entry.ids[0] ? rowOffsets.current.get(entry.ids[0]) : undefined;
                    for (const id of entry.ids) rowOffsets.current.set(id, y);
                    const seekId = currentSeekId();
                    if (
                      seekId &&
                      entry.ids.includes(seekId) &&
                      (!activeSeek.current.settled || prevY === undefined || Math.abs(prevY - y) > 1)
                    ) {
                      scrollToKnownRow(seekId, false);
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
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Reply to ${row.id}`}
                  hitSlop={hitSlop}
                  onPress={() => {
                    composerEditSeq.current += 1;
                    setReplyTarget({
                      id: row.id,
                      author: speaker,
                      ...(singleLineSnippet(row.body, 80) ? { snippet: singleLineSnippet(row.body, 80) } : {}),
                    });
                    inputRef.current?.focus();
                  }}
                  style={({ pressed }) => ({ opacity: pressed ? 0.55 : 0.72, paddingHorizontal: 2 })}
                >
                  <Text style={{ ...type.monoSm, color: palette.faint }}>↩</Text>
                </Pressable>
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
              </View>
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
                ref={node => {
                  if (node) rowRefs.current.set(row.id, node);
                  else rowRefs.current.delete(row.id);
                }}
                onLayout={({ nativeEvent: { layout: { y } } }) => {
                  const prevY = rowOffsets.current.get(row.id);
                  rowOffsets.current.set(row.id, y);
                  if (
                    currentSeekId() === row.id &&
                    (!activeSeek.current.settled || prevY === undefined || Math.abs(prevY - y) > 1)
                  ) {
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
                            style={{ ...type.base, color: palette.name, fontWeight: fontWeights.semibold }}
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
                          <Text style={{ ...type.base, color: palette.name, fontWeight: fontWeights.semibold }}>{speaker}</Text>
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
          </View>
        </ScrollView>
      )}

      {filtered && (
        <ScrollView
          style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0, backgroundColor: colors.surface0 }}
          {...(platform === "web" ? {} : { keyboardShouldPersistTaps: "handled" as const })}
        >
          <View style={{ maxWidth: 820, width: "100%", alignSelf: "center", paddingHorizontal: padX, paddingVertical: 8 }}>
            <Text accessibilityLiveRegion="polite" style={{ ...type.monoSm, color: palette.faint, paddingVertical: 4 }}>
              {search.page ? (search.page.totalMatches === 0 ? "No matches" :
                `${search.page.totalMatches} ${search.page.totalMatches === 1 ? "match" : "matches"}`) :
                search.loading ? "Searching…" : "Search"}
            </Text>
            {!!search.error && <Text selectable style={{ ...type.sm, color: colors.statusDanger }}>{search.error}</Text>}
            {search.page?.hasMore && (
              <Pressable
                accessibilityRole="button"
                onPress={loadOlderMatches}
                disabled={search.loading}
                hitSlop={hitSlop}
                style={{ alignSelf: "center", paddingVertical: 7 }}
              >
                <Text style={{ ...type.monoSm, color: colors.foregroundMuted }}>
                  {search.loading ? "Loading older matches…" : "↑ Load older matches"}
                </Text>
              </Pressable>
            )}
            {search.page?.activities.map(row => (
              <View key={row.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8,
                paddingVertical: 7, borderTopWidth: hairlineWidth, borderTopColor: palette.divider }}>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ ...type.sm, fontWeight: fontWeights.semibold, color: palette.name }}>
                    {formatHandle(row.actor)}
                    <Text style={{ ...type.monoSm, color: palette.faint }}> · {timeLabel(row.at, now, true)}</Text>
                  </Text>
                  <Text numberOfLines={2} style={{ ...type.sm, color: colors.foregroundMuted }}>
                    {singleLineSnippet(row.body, 220) ?? (row.kind === "say" ? "Structured activity" : formatViewerTransition(row))}
                  </Text>
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Jump to ${row.id}`}
                  style={chipStyle}
                  hitSlop={hitSlop}
                  onPress={() => { closeSearch(); seekToActivity(row.id); }}
                >
                  <Text style={{ ...type.monoSm, color: colors.accent }}>{row.id}</Text>
                </Pressable>
              </View>
            ))}
          </View>
        </ScrollView>
      )}

      {!filtered && unreadNew > 0 && !mentionMenuOpen && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Jump to ${unreadNew} new activities`}
          hitSlop={hitSlop}
          onPress={() => {
            beginManualScroll();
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

      {mentionMenuOpen && activeMention && (
        <MentionAutocomplete
          candidates={mentionCandidates}
          selectedIndex={safeSelectedMentionIndex}
          keyboardScrollSeq={mentionNavSeq}
          resetKey={`${activeMention.start}:${activeMention.query}`}
          onSelect={acceptMention}
          onHover={setSelectedMentionIndex}
          palette={palette}
          type={type}
          colors={colors}
          compact={layout.compact}
          platform={platform}
          padX={padX}
        />
      )}
      </View>

      {state && (
        <View
          style={{
            borderTopWidth: hairlineWidth,
            borderTopColor: colors.border,
            backgroundColor: colors.surface0,
            paddingHorizontal: padX,
            paddingVertical: layout.compact ? 7 : 9,
          }}
        >
          <View style={{ maxWidth: 820, width: "100%", alignSelf: "center", gap: 5 }}>
            {replyTarget && (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text style={{ ...type.monoSm, color: palette.warm, flexShrink: 0 }}>↩</Text>
                <Text numberOfLines={1} style={{ ...type.sm, color: colors.foregroundMuted, flex: 1, minWidth: 0 }}>
                  {replyTarget.author ? `${replyTarget.author} ` : ""}
                  <Text style={{ color: palette.faint }}>{replyTarget.snippet ?? replyTarget.id}</Text>
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel reply"
                  hitSlop={hitSlop}
                  onPress={() => {
                    composerEditSeq.current += 1;
                    setReplyTarget(undefined);
                  }}
                  style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1 })}
                >
                  <Icon name="X" size={12} color={palette.faint} />
                </Pressable>
              </View>
            )}

            {!!sendError && (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} ellipsizeMode="tail" selectable style={{ ...type.sm, color: colors.statusDanger, flex: 1, minWidth: 0 }}>
                  {sendError}
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Dismiss error" hitSlop={hitSlop} onPress={() => setSendError("")}>
                  <Icon name="X" size={12} color={palette.faint} />
                </Pressable>
              </View>
            )}

            {sendNotices.length > 0 && !sendError && (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} ellipsizeMode="tail" style={{ ...type.sm, color: palette.warm, flex: 1, minWidth: 0 }}>
                  {sendNotices.join(" · ")}
                </Text>
                <Pressable accessibilityRole="button" accessibilityLabel="Dismiss notice" hitSlop={hitSlop} onPress={() => setSendNotices([])}>
                  <Icon name="X" size={12} color={palette.faint} />
                </Pressable>
              </View>
            )}

            <View
              style={{
                flexDirection: "row",
                alignItems: "flex-end",
                gap: 8,
                borderWidth: hairlineWidth,
                borderColor: colors.border,
                borderRadius: 4,
                backgroundColor: colors.surface1,
                paddingHorizontal: 10,
                paddingVertical: 6,
              }}
            >
              <TextInput
                ref={inputRef}
                multiline
                value={draft}
                onChangeText={text => {
                  cancelPendingCursorMove();
                  const node = inputRef.current as
                    | (TextInput & { selectionStart?: number; selectionEnd?: number })
                    | null;
                  const liveStart = typeof node?.selectionStart === "number" ? node.selectionStart : undefined;
                  const liveEnd = typeof node?.selectionEnd === "number" ? node.selectionEnd : liveStart;
                  const fallback = inferCursorAfterEdit(draftRef.current, text, selectionRef.current.start);
                  const nextStart = liveStart !== undefined ? Math.max(0, Math.min(text.length, liveStart)) : fallback;
                  const nextEnd = liveEnd !== undefined ? Math.max(0, Math.min(text.length, liveEnd)) : nextStart;
                  composerEditSeq.current += 1;
                  draftRef.current = text;
                  setDraft(text);
                  updateSelection(nextStart, nextEnd);
                }}
                onSelectionChange={event => {
                  if (cancelCursorMoveRef.current !== undefined) return;
                  const { start, end } = event.nativeEvent.selection;
                  updateSelection(start, end);
                }}
                placeholder={replyTarget ? `Reply to ${replyTarget.author ?? replyTarget.id}…` : "Speak as @human…"}
                placeholderTextColor={palette.faint}
                accessibilityLabel="Message to send as @human"
                onFocus={() => {
                  inputFocusedRef.current = true;
                  setInputFocused(true);
                  syncKeyboardInset();
                }}
                onBlur={() => {
                  inputFocusedRef.current = false;
                  setInputFocused(false);
                  if (!hasFocusedInput()) clearKeyboardInset();
                }}
                onKeyPress={event => {
                  if (platform !== "web") return;
                  const native = event.nativeEvent as {
                    key?: string;
                    keyCode?: number;
                    shiftKey?: boolean;
                    ctrlKey?: boolean;
                    metaKey?: boolean;
                    altKey?: boolean;
                    isComposing?: boolean;
                  };
                  const keyCode = native.keyCode ?? (event as { keyCode?: number }).keyCode;
                  if (native.isComposing || native.key === "Process" || keyCode === 229) return;
                  const unmodifiedEnter =
                    native.key === "Enter" && !native.shiftKey && !native.ctrlKey && !native.metaKey && !native.altKey;
                  if (mentionMenuOpen) {
                    if (native.key === "ArrowDown") {
                      (event as { preventDefault?: () => void }).preventDefault?.();
                      setSelectedMentionIndex(index => (index + 1) % mentionCandidates.length);
                      setMentionNavSeq(seq => seq + 1);
                      return;
                    }
                    if (native.key === "ArrowUp") {
                      (event as { preventDefault?: () => void }).preventDefault?.();
                      setSelectedMentionIndex(index => (index - 1 + mentionCandidates.length) % mentionCandidates.length);
                      setMentionNavSeq(seq => seq + 1);
                      return;
                    }
                    if (native.key === "Tab" || unmodifiedEnter) {
                      (event as { preventDefault?: () => void }).preventDefault?.();
                      const chosen = mentionCandidates[safeSelectedMentionIndex];
                      if (chosen) acceptMention(chosen.name);
                      return;
                    }
                    if (native.key === "Escape") {
                      (event as { preventDefault?: () => void }).preventDefault?.();
                      if (activeMention) setDismissedMentionStart(activeMention.start);
                      return;
                    }
                  }
                  if (native.key === "Escape" && replyTarget) {
                    composerEditSeq.current += 1;
                    setReplyTarget(undefined);
                  } else if (unmodifiedEnter) {
                    (event as { preventDefault?: () => void }).preventDefault?.();
                    void handleSend();
                  }
                }}
                style={{
                  ...type.base,
                  flex: 1,
                  minWidth: 0,
                  color: colors.foreground,
                  maxHeight: 110,
                  paddingVertical: 2,
                }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Send as @human"
                disabled={sending || draft.trim().length === 0}
                onPress={() => void handleSend()}
                hitSlop={hitSlop}
                style={({ pressed }) => [
                  chipStyle,
                  {
                    paddingHorizontal: 7,
                    paddingVertical: 4,
                    opacity: sending || draft.trim().length === 0 ? 0.35 : pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Icon name="ArrowUp" size={13} color={palette.theme.colors.accent} />
              </Pressable>
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 1 }}>
                @human{humanStanding ? " · in the square" : " · joins on send"}
                {reachCue ? " · @name to reach someone" : ""}
              </Text>
              {humanStanding && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Step out of the square"
                  disabled={leaving}
                  hitSlop={hitSlop}
                  onPress={() => void handleLeave()}
                  style={({ pressed }) => ({ opacity: leaving ? 0.45 : pressed ? 0.65 : 1 })}
                >
                  <Text style={{ ...type.monoSm, color: colors.foregroundMuted }}>
                    {leaving ? "Stepping out…" : "Step out"}
                  </Text>
                </Pressable>
              )}
            </View>
          </View>
        </View>
      )}
    </View>
  );
}
