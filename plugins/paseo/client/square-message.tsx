import { useAgent, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { MarkdownBlock } from "@astrosheep/paseo-ui/markdown";
import { CollapsibleFadeBox } from "@astrosheep/paseo-ui/primitives";
import {
  cardSpacing,
  fontWeights,
  hairlineWidth,
  hitSlop,
  readableColor,
  typography,
  withAlpha,
  type PluginPlatform,
  type Typography,
} from "@astrosheep/paseo-ui/theme";
import {
  activityLabel,
  formatHandle,
  isDirectCardReach,
  isSquareOrigin,
  shortOrigin,
  timeLabel,
} from "../shared/card-format";
import type { SquareMessageData } from "../shared/message";
import {
  buildSummaryLabel,
  outgoingActivityLabel,
  perceiveMetaLabel,
  type SquareBuild,
  type SquareOutgoing,
  type SquarePerceive,
} from "../shared/square-tools";
import {
  SquareByline,
  SquareMarkdownBody,
  squareMarkdownOverrides,
  squareMarkdownTokens,
} from "./markdown";
import {
  squareCardChrome,
  squareOutgoingChrome,
  squareOutgoingSurface,
  squarePalette,
  squareStatusTagColors,
  type SquarePalette,
} from "./palette";

export type OpenSquare = (workspaceId: string, target: { path: string; cwd: string; focusId?: string }) => void;

type StampKind = "incoming" | "direct" | "outgoing" | "watching" | "quiet";

interface ActivityCardRow {
  body: string;
  author?: string;
  label?: string;
  direct: boolean;
  reference?: string;
  onPressReference?: () => void;
  time?: string;
}

/** Unboxed mineral square seal: crisp 0px-radius ■ / □ marks across every Square card. */
function SquareMark({ kind, palette }: { kind: StampKind; palette: SquarePalette }) {
  const { accent, foregroundMuted } = palette.theme.colors;
  const radius = palette.seal.borderRadius;
  if (kind === "outgoing") {
    return (
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: radius,
          borderWidth: 1.25,
          borderColor: accent,
          flexShrink: 0,
        }}
      />
    );
  }
  if (kind === "watching") {
    return (
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: radius,
          borderWidth: 1,
          borderColor: accent,
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <View style={{ width: 2, height: 2, borderRadius: radius, backgroundColor: accent }} />
      </View>
    );
  }
  if (kind === "quiet") {
    return (
      <View
        style={{
          width: 6,
          height: 6,
          borderRadius: radius,
          borderWidth: 1,
          borderColor: withAlpha(foregroundMuted, 0.55),
          flexShrink: 0,
        }}
      />
    );
  }
  return (
    <View
      style={{
        width: 6,
        height: 6,
        borderRadius: radius,
        backgroundColor: kind === "direct" ? palette.warm : accent,
        flexShrink: 0,
      }}
    />
  );
}

function StatusTag({
  label,
  tint,
  theme,
  type,
}: {
  label: string;
  tint: string;
  theme: PluginTimelineItemProps<SquareMessageData>["theme"];
  type: Typography;
}) {
  const colors = squareStatusTagColors(theme, tint);
  return (
    <View
      accessibilityLabel={label.toLowerCase()}
      style={{
        paddingHorizontal: 5,
        paddingVertical: 1,
        borderRadius: 3,
        backgroundColor: colors.bg,
        borderWidth: hairlineWidth,
        borderColor: colors.border,
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          ...type.monoSm,
          fontWeight: fontWeights.semibold,
          letterSpacing: 0.4,
          color: colors.fg,
        }}
      >
        {label}
      </Text>
    </View>
  );
}

function CardHeader({
  stamp,
  title,
  subtitle,
  onJump,
  overflows,
  open,
  onToggle,
  expandLabel,
  right,
  palette,
  type,
  platform,
}: {
  stamp: StampKind;
  title: string;
  subtitle?: string;
  onJump?: () => void;
  overflows: boolean;
  open: boolean;
  onToggle?: () => void;
  expandLabel?: string;
  right?: ReactNode;
  palette: SquarePalette;
  type: Typography;
  platform: PluginPlatform;
}) {
  const [hovered, setHovered] = useState(false);
  const muted = palette.theme.colors.foregroundMuted;
  const detail = platform === "web" && hovered ? muted : palette.faint;
  const mark = (
    <>
      <SquareMark kind={stamp} palette={palette} />
      <Text numberOfLines={1} style={{ ...type.sm, color: muted, fontWeight: fontWeights.medium, flexShrink: 1, minWidth: 0 }}>
        {title}
      </Text>
    </>
  );

  const trailing = (
    <>
      {!onJump && mark}
      {subtitle !== undefined && subtitle.length > 0 && (
        <Text numberOfLines={1} style={{ ...type.sm, color: palette.faint, flexShrink: 1, minWidth: 0 }}>
          · {subtitle}
        </Text>
      )}
      <View style={{ flex: 1 }} />
      {right}
      {overflows && <Icon name={open ? "ChevronUp" : "ChevronDown"} size={11} color={detail} />}
    </>
  );

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 18 }}>
      {onJump && (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open ${title}`}
          hitSlop={hitSlop}
          onPress={onJump}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexShrink: 1,
            minWidth: 56,
            maxWidth: subtitle ? "52%" : "68%",
            gap: 6,
          }}
        >
          {mark}
          <Icon name="ArrowUpRight" size={11} color={detail} />
        </Pressable>
      )}
      {onToggle ? (
        <Pressable
          disabled={!overflows}
          hitSlop={overflows ? hitSlop : undefined}
          onPress={onToggle}
          accessibilityRole={overflows ? "button" : undefined}
          accessibilityLabel={expandLabel}
          aria-expanded={overflows ? open : undefined}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            flex: 1,
            minWidth: 0,
            minHeight: 18,
          }}
        >
          {trailing}
        </Pressable>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0, minHeight: 18 }}>
          {trailing}
        </View>
      )}
    </View>
  );
}

function IncomingSquareCard({
  rows,
  originName,
  subtitle,
  stamp,
  headerTag,
  headerMeta,
  notice,
  onJump,
  palette,
  type,
  platform,
  compact,
}: {
  rows: ActivityCardRow[];
  originName: string;
  subtitle?: string;
  stamp?: StampKind;
  headerTag?: ReactNode;
  headerMeta?: string;
  notice?: { text: string; color: string };
  onJump?: () => void;
  palette: SquarePalette;
  type: Typography;
  platform: PluginPlatform;
  compact: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const chrome = useMemo(() => squareCardChrome(palette, platform), [palette, platform]);
  const tokens = useMemo(() => squareMarkdownTokens(palette), [palette]);
  const overrides = useMemo(() => squareMarkdownOverrides(palette), [palette]);
  const open = overflows && expanded;
  const collapsed = overflows && !open;
  const bodyLineHeight = type.sm.lineHeight ?? 17;
  const lone = rows.length === 1 ? rows[0] : undefined;
  const collapsedMaxHeight = Math.round(bodyLineHeight * 4 + (lone || rows.length === 0 ? 4 : 26));
  const extraCount = rows.length > 1 ? rows.length - 1 : 0;
  const resolvedStamp = stamp ?? (rows.some(row => row.direct) ? "direct" : "incoming");
  const rightMeta = headerMeta ?? (lone?.time ? undefined : rows.length > 1 ? String(rows.length) : undefined);

  return (
    <View
      style={[
        chrome,
        {
          paddingVertical: compact ? cardSpacing.compactPaddingVertical : cardSpacing.paddingVertical,
          paddingHorizontal: cardSpacing.paddingHorizontal,
          marginBottom: cardSpacing.marginBottom,
        },
      ]}
    >
      <CardHeader
        stamp={resolvedStamp}
        title={originName}
        subtitle={subtitle}
        onJump={onJump}
        overflows={overflows}
        open={open}
        onToggle={() => setExpanded(value => !value)}
        expandLabel={`${open ? "Collapse" : "Expand"} ${originName}`}
        right={(
          <>
            {headerTag}
            {rightMeta !== undefined && (
              <Text
                style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}
                accessibilityLabel={rows.length > 1 && !headerMeta ? `${rows.length} messages` : undefined}
              >
                {rightMeta}
              </Text>
            )}
            {lone?.time !== undefined && (
              <Text style={{ ...type.sm, color: palette.faint, fontVariant: ["tabular-nums"], flexShrink: 0 }}>
                {lone.time}
              </Text>
            )}
          </>
        )}
        palette={palette}
        type={type}
        platform={platform}
      />

      <View style={{ marginTop: 6, marginLeft: 2 }}>
        {notice !== undefined && rows.length > 0 && (
          <Text selectable style={{ ...type.sm, color: notice.color, marginBottom: 6 }}>
            {notice.text}
          </Text>
        )}
        {rows.length === 0 ? (
          notice !== undefined ? (
            <View
              style={{
                borderLeftWidth: palette.quote.borderLeftWidth,
                borderLeftColor: palette.ambientGuide,
                paddingLeft: palette.quote.paddingLeft,
              }}
            >
              <CollapsibleFadeBox
                expanded={expanded}
                collapsedMaxHeight={collapsedMaxHeight}
                expandedMaxHeight={320}
                fadeColor={palette.theme.colors.surface1}
                platform={platform}
                onOverflowChange={setOverflows}
                onExpand={() => setExpanded(true)}
                expandAccessibilityLabel={`Expand ${originName}`}
              >
                <Text selectable style={{ ...type.sm, color: notice.color }}>
                  {notice.text}
                </Text>
              </CollapsibleFadeBox>
            </View>
          ) : null
        ) : lone ? (
          <View
            style={{
              borderLeftWidth: palette.quote.borderLeftWidth,
              borderLeftColor: lone.direct ? palette.directGuide : palette.ambientGuide,
              paddingLeft: palette.quote.paddingLeft,
            }}
          >
            <SquareByline
              palette={palette}
              type={type}
              author={lone.author}
              reach={lone.label}
              reachColor={lone.direct ? palette.warm : palette.faint}
              reference={lone.reference}
              onPressReference={lone.onPressReference}
              marginBottom={lone.body.length > 0 ? 4 : 0}
            />
            {lone.body.length > 0 && (
              <CollapsibleFadeBox
                expanded={expanded}
                collapsedMaxHeight={collapsedMaxHeight}
                expandedMaxHeight={320}
                fadeColor={palette.theme.colors.surface1}
                platform={platform}
                onOverflowChange={setOverflows}
                onExpand={() => setExpanded(true)}
                expandAccessibilityLabel={`Expand ${originName}`}
                overflowHint={
                  <Text style={{ ...type.sm, color: palette.faint, fontWeight: fontWeights.medium }}>
                    Show more
                  </Text>
                }
              >
                <MarkdownBlock
                  text={lone.body}
                  tokens={tokens}
                  type={type}
                  prose="sm"
                  overrides={overrides}
                  openLinks={!collapsed}
                />
              </CollapsibleFadeBox>
            )}
          </View>
        ) : (
          <CollapsibleFadeBox
            expanded={expanded}
            collapsedMaxHeight={collapsedMaxHeight}
            expandedMaxHeight={320}
            fadeColor={palette.theme.colors.surface1}
            platform={platform}
            onOverflowChange={setOverflows}
            onExpand={() => setExpanded(true)}
            expandAccessibilityLabel={`Expand ${originName}`}
            overflowHint={
              <Text style={{ ...type.sm, color: palette.faint, fontWeight: fontWeights.medium }}>
                {extraCount > 0 ? `+${extraCount} more · Show all` : "Show more"}
              </Text>
            }
          >
            {rows.map((row, index) => (
              <View
                key={index}
                style={{
                  borderLeftWidth: palette.quote.borderLeftWidth,
                  borderLeftColor: row.direct ? palette.directGuide : palette.ambientGuide,
                  paddingLeft: palette.quote.paddingLeft,
                  marginTop: index > 0 ? 10 : 0,
                }}
              >
                <SquareMarkdownBody
                  text={row.body}
                  palette={palette}
                  type={type}
                  prose="sm"
                  author={row.author}
                  reach={row.label}
                  reachColor={row.direct ? palette.warm : palette.faint}
                  reference={row.reference}
                  onPressReference={row.onPressReference}
                  time={row.time}
                  openLinks={!collapsed}
                />
              </View>
            ))}
          </CollapsibleFadeBox>
        )}
      </View>
    </View>
  );
}

function HollowMarkdownCard({
  roomName,
  subtitle,
  status,
  runningLabel,
  error,
  output,
  trailingMeta,
  byline,
  body,
  actionSubject,
  onJump,
  palette,
  theme,
  type,
  platform,
  compact,
}: {
  roomName: string;
  subtitle?: string;
  status: "running" | "ok" | "error";
  runningLabel: string;
  error?: string;
  output?: string;
  trailingMeta?: ReactNode;
  byline?: ReactNode;
  body: string;
  actionSubject: string;
  onJump?: () => void;
  palette: SquarePalette;
  theme: PluginTimelineItemProps<SquareMessageData>["theme"];
  type: Typography;
  platform: PluginPlatform;
  compact: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const chrome = useMemo(() => squareOutgoingChrome(theme), [theme]);
  const surface = useMemo(() => squareOutgoingSurface(theme), [theme]);
  const tokens = useMemo(() => squareMarkdownTokens(palette), [palette]);
  const overrides = useMemo(() => squareMarkdownOverrides(palette), [palette]);
  const open = overflows && expanded;
  const collapsed = overflows && !open;
  const collapsedMaxHeight = Math.round((type.sm.lineHeight ?? 17) * 4 + 2);
  const errorColor = readableColor(theme.colors.statusDanger, {
    surface0: surface,
    foreground: palette.theme.colors.foreground,
  }, 4.5);

  return (
    <View
      style={[
        chrome,
        {
          paddingVertical: compact ? cardSpacing.compactPaddingVertical : cardSpacing.paddingVertical,
          paddingHorizontal: cardSpacing.paddingHorizontal,
          marginBottom: cardSpacing.marginBottom,
        },
      ]}
    >
      <CardHeader
        stamp="outgoing"
        title={roomName}
        subtitle={subtitle}
        onJump={onJump}
        overflows={overflows}
        open={open}
        onToggle={() => setExpanded(value => !value)}
        expandLabel={`${open ? "Collapse" : "Expand"} ${actionSubject}`}
        right={(
          <>
            {(status === "running" || status === "error") && (
              <StatusTag
                label={status === "running" ? runningLabel : "FAILED"}
                tint={status === "running" ? palette.warm : errorColor}
                theme={theme}
                type={type}
              />
            )}
            {trailingMeta}
          </>
        )}
        palette={palette}
        type={type}
        platform={platform}
      />

      {(output ?? error) !== undefined && (
        <Text selectable style={{ ...type.sm, color: status === "error" ? errorColor : palette.faint, marginTop: 4 }}>
          {output ?? error}
        </Text>
      )}

      {(byline !== undefined || body.length > 0) && (
        <View
          style={{
            marginTop: 6,
            marginLeft: 2,
            borderLeftWidth: palette.quote.borderLeftWidth,
            borderLeftColor: palette.ambientGuide,
            paddingLeft: palette.quote.paddingLeft,
          }}
        >
          {byline}
          {body.length > 0 && (
            <CollapsibleFadeBox
              expanded={expanded}
              collapsedMaxHeight={collapsedMaxHeight}
              expandedMaxHeight={320}
              fadeColor={surface}
              platform={platform}
              onOverflowChange={setOverflows}
              onExpand={() => setExpanded(true)}
              expandAccessibilityLabel={`Expand ${actionSubject}`}
              overflowHint={
                <Text style={{ ...type.sm, color: palette.faint, fontWeight: fontWeights.medium }}>
                  Show more
                </Text>
              }
            >
              <MarkdownBlock
                text={body}
                tokens={tokens}
                type={type}
                prose="sm"
                overrides={overrides}
                openLinks={!collapsed}
              />
            </CollapsibleFadeBox>
          )}
        </View>
      )}
    </View>
  );
}

function OutgoingSquareCard({
  outgoing,
  onJump,
  onJumpReply,
  palette,
  theme,
  type,
  platform,
  compact,
  timestamp,
}: {
  outgoing: SquareOutgoing;
  onJump?: () => void;
  onJumpReply?: () => void;
  palette: SquarePalette;
  theme: PluginTimelineItemProps<SquareMessageData>["theme"];
  type: Typography;
  platform: PluginPlatform;
  compact: boolean;
  timestamp?: Date;
}) {
  const roomName = shortOrigin(outgoing.location);
  const handle = outgoing.author ?? (outgoing.as ? formatHandle(outgoing.as) : undefined);
  const mentionsLabel = outgoingActivityLabel(outgoing) || undefined;
  const reference = outgoing.reply ? `↩ ${outgoing.reply}` : outgoing.ref;
  const sentTime = timestamp ? timeLabel(timestamp.getTime(), Date.now(), compact) : undefined;
  const showByline = handle !== undefined || mentionsLabel !== undefined || reference !== undefined;
  const body = outgoing.body?.trim() ? outgoing.body : "(structured activity)";

  return (
    <HollowMarkdownCard
      roomName={roomName}
      status={outgoing.status}
      runningLabel="SENDING"
      error={outgoing.error}
      output={outgoing.output ?? outgoing.notice}
      trailingMeta={
        sentTime !== undefined ? (
          <Text style={{ ...type.sm, color: palette.faint, fontVariant: ["tabular-nums"], flexShrink: 0 }}>
            {sentTime}
          </Text>
        ) : undefined
      }
      byline={
        showByline ? (
          <SquareByline
            palette={palette}
            type={type}
            author={handle}
            reach={mentionsLabel}
            reachColor={palette.action}
            reference={reference}
            onPressReference={outgoing.reply ? onJumpReply : onJump}
            marginBottom={4}
          />
        ) : undefined
      }
      body={body}
      actionSubject={`outgoing message to ${roomName}`}
      onJump={onJump}
      palette={palette}
      theme={theme}
      type={type}
      platform={platform}
      compact={compact}
    />
  );
}

function BuildSquareCard({
  build,
  onJump,
  palette,
  theme,
  type,
  platform,
  compact,
}: {
  build: SquareBuild;
  onJump?: () => void;
  palette: SquarePalette;
  theme: PluginTimelineItemProps<SquareMessageData>["theme"];
  type: Typography;
  platform: PluginPlatform;
  compact: boolean;
}) {
  const roomName = shortOrigin(build.location);
  return (
    <HollowMarkdownCard
      roomName={roomName}
      subtitle={buildSummaryLabel(build)}
      status={build.status}
      runningLabel="BUILDING"
      error={build.error}
      output={build.output}
      body={build.markdown.trim().length > 0 ? build.markdown : ""}
      actionSubject={`built square ${roomName}`}
      onJump={onJump}
      palette={palette}
      theme={theme}
      type={type}
      platform={platform}
      compact={compact}
    />
  );
}

function PerceiveSquareCard({
  perceive,
  jump,
  palette,
  theme,
  type,
  platform,
  compact,
}: {
  perceive: SquarePerceive;
  jump: (path: string, focusId?: string) => (() => void) | undefined;
  palette: SquarePalette;
  theme: PluginTimelineItemProps<SquareMessageData>["theme"];
  type: Typography;
  platform: PluginPlatform;
  compact: boolean;
}) {
  const chrome = useMemo(() => squareOutgoingChrome(theme), [theme]);
  const roomName = shortOrigin(perceive.location);
  const canJump = perceive.status === "ok" && perceive.output === undefined && isSquareOrigin(perceive.location);
  const onJump = canJump ? jump(perceive.location) : undefined;
  const meta = perceiveMetaLabel(perceive);
  const errorColor = readableColor(theme.colors.statusDanger, {
    surface0: palette.theme.colors.surface1,
    foreground: palette.theme.colors.foreground,
  }, 4.5);
  const diagnostic = perceive.status === "error" ? (perceive.error ?? "Perceive failed")
    : perceive.output ?? ([perceive.stopNotice, perceive.rows.length > 0 ? perceive.summary : undefined]
      .filter(Boolean).join("\n") || undefined);

  if (perceive.rows.length > 0 || diagnostic !== undefined) {
    const rows: ActivityCardRow[] = perceive.rows.map(row => ({
      body: row.body,
      author: row.author,
      label: row.label,
      direct: row.direct,
      reference: row.ref,
      onPressReference: row.ref && canJump ? jump(perceive.location, row.ref) : undefined,
      time: row.time,
    }));
    const subtitle = rows.length > 0
      ? (perceive.as ? formatHandle(perceive.as) : undefined)
      : (meta || undefined);
    const headerMeta = [
      rows.length > 1 ? String(rows.length) : undefined,
      perceive.remaining ? `+${perceive.remaining}` : undefined,
    ].filter(Boolean).join(" · ") || undefined;
    return (
      <IncomingSquareCard
        rows={rows}
        originName={roomName}
        subtitle={subtitle}
        stamp="watching"
        headerTag={perceive.status === "error" ? <StatusTag label="FAILED" tint={errorColor} theme={theme} type={type} /> : undefined}
        headerMeta={headerMeta}
        notice={diagnostic ? { text: diagnostic, color: perceive.status === "error" ? errorColor : palette.warm } : undefined}
        onJump={canJump ? jump(perceive.location, rows.length === 1 ? rows[0]?.reference : undefined) : undefined}
        palette={palette}
        type={type}
        platform={platform}
        compact={compact}
      />
    );
  }

  const running = perceive.status === "running";
  const quietSubtitle = running
    ? (meta || "listening")
    : perceive.summary === undefined ? meta
      : [perceive.summary, perceive.as ? `for ${formatHandle(perceive.as)}` : undefined].filter(Boolean).join(" ");

  return (
    <View
      style={[
        chrome,
        {
          paddingVertical: compact ? 7 : 8,
          paddingHorizontal: cardSpacing.paddingHorizontal,
          marginBottom: cardSpacing.marginBottom,
        },
      ]}
    >
      <CardHeader
        stamp={running ? "watching" : "quiet"}
        title={roomName}
        subtitle={quietSubtitle}
        onJump={onJump}
        overflows={false}
        open={false}
        right={(
          <>
            {running && <StatusTag label="LISTENING" tint={palette.warm} theme={theme} type={type} />}
            {!running && (perceive.quietLabel !== undefined || perceive.remaining !== undefined) && (
              <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>
                {[perceive.quietLabel, perceive.remaining ? `+${perceive.remaining}` : undefined].filter(Boolean).join(" · ")}
              </Text>
            )}
          </>
        )}
        palette={palette}
        type={type}
        platform={platform}
      />
    </View>
  );
}

export function SquareMessage({ agentId, item, theme, layout, timestamp, openSquare }:
  PluginTimelineItemProps<SquareMessageData> & { openSquare?: OpenSquare }) {
  const agent = useAgent(agentId, a => ({ workspaceId: a.workspaceId, cwd: a.cwd }));
  const jump = (path: string, focusId?: string) => agent && openSquare
    ? () => openSquare(agent.workspaceId, { path, cwd: agent.cwd, focusId })
    : undefined;
  const palette = useMemo(() => squarePalette(theme), [theme]);
  const type = useMemo(() => typography(theme, layout.platform), [theme, layout.platform]);

  if ("outgoing" in item.data) {
    const { outgoing } = item.data;
    return (
      <OutgoingSquareCard
        outgoing={outgoing}
        onJump={outgoing.ref && isSquareOrigin(outgoing.location) ? jump(outgoing.location, outgoing.ref) : undefined}
        onJumpReply={outgoing.ref && outgoing.reply && isSquareOrigin(outgoing.location) ? jump(outgoing.location, outgoing.reply) : undefined}
        palette={palette}
        theme={theme}
        type={type}
        platform={layout.platform}
        compact={layout.compact}
        timestamp={timestamp}
      />
    );
  }

  if ("build" in item.data) {
    const { build } = item.data;
    return (
      <BuildSquareCard
        build={build}
        onJump={isSquareOrigin(build.location) ? jump(build.location) : undefined}
        palette={palette}
        theme={theme}
        type={type}
        platform={layout.platform}
        compact={layout.compact}
      />
    );
  }

  if ("perceive" in item.data) {
    return (
      <PerceiveSquareCard
        perceive={item.data.perceive}
        jump={jump}
        palette={palette}
        theme={theme}
        type={type}
        platform={layout.platform}
        compact={layout.compact}
      />
    );
  }

  const entries = "items" in item.data ? item.data.items : "text" in item.data ? [{ text: item.data.text }] : [];
  const presentations = entries.filter(entry => "origin" in entry);
  const origins = [...new Set(presentations.map(entry => entry.origin.trim()))];
  const originName = [...new Set(origins.map(shortOrigin))].join(", ") || "Notification";
  const singleOrigin = origins.length === 1 && isSquareOrigin(origins[0]) ? origins[0] : undefined;
  const now = Date.now();
  const rows: ActivityCardRow[] = entries.map(entry => {
    if (!("origin" in entry)) return { body: entry.text, direct: false };
    const visibleLabel = entry.label === "express" ? undefined : entry.label;
    return {
      body: entry.body,
      author: entry.author !== undefined ? formatHandle(entry.author) : undefined,
      label: activityLabel(entry.reach, entry.recipient, entry.replyTo, visibleLabel) || undefined,
      direct: isDirectCardReach(entry.reach),
      reference: entry.ref,
      onPressReference: entry.ref && isSquareOrigin(entry.origin) ? jump(entry.origin.trim(), entry.ref) : undefined,
      time: entry.at === undefined ? undefined : timeLabel(entry.at, now, layout.compact),
    };
  });

  return (
    <IncomingSquareCard
      rows={rows}
      originName={originName}
      onJump={singleOrigin ? jump(singleOrigin, rows.length === 1 ? rows[0]?.reference : undefined) : undefined}
      palette={palette}
      type={type}
      platform={layout.platform}
      compact={layout.compact}
    />
  );
}
