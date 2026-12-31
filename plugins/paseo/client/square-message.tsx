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
import { outgoingActivityLabel, type SquareOutgoing } from "../shared/square-express";
import { SquareByline, SquareMarkdownBody, squareMarkdownTokens } from "./markdown";
import {
  squareCardChrome,
  squareOutgoingChrome,
  squareOutgoingSurface,
  squarePalette,
  squareStatusTagColors,
  type SquarePalette,
} from "./palette";

export type OpenSquare = (workspaceId: string, target: { path: string; cwd: string; focusId?: string }) => void;

interface IncomingRow {
  body: string;
  author?: string;
  label?: string;
  direct: boolean;
  reference?: string;
  onPressReference?: () => void;
  time?: string;
}

function CardHeader({
  seal,
  title,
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
  seal: "solid" | "hollow";
  title: string;
  onJump?: () => void;
  overflows: boolean;
  open: boolean;
  onToggle: () => void;
  expandLabel: string;
  right?: ReactNode;
  palette: SquarePalette;
  type: Typography;
  platform: PluginPlatform;
}) {
  const [hovered, setHovered] = useState(false);
  const { accent, foregroundMuted: muted } = palette.theme.colors;
  const detail = platform === "web" && hovered ? muted : palette.faint;
  const mark = (
    <>
      <View
        style={[
          { flexShrink: 0 },
          seal === "solid"
            ? { width: 5, height: 5, backgroundColor: accent }
            : { width: 5.5, height: 5.5, borderWidth: 1.2, borderColor: accent },
        ]}
      />
      <Text numberOfLines={1} style={{ ...type.sm, color: muted, fontWeight: fontWeights.medium, flexShrink: 1, minWidth: 0 }}>
        {title}
      </Text>
    </>
  );

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 17 }}>
      {onJump && (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open ${title}`}
          hitSlop={hitSlop}
          onPress={onJump}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, gap: 6 }}
        >
          {mark}
          <Icon name="ArrowUpRight" size={12} color={detail} />
        </Pressable>
      )}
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
          flexGrow: 1,
          flexShrink: onJump ? 0 : 1,
          minWidth: onJump ? undefined : 0,
          height: 17,
        }}
      >
        {!onJump && mark}
        <View style={{ flex: 1 }} />
        {right}
        {overflows && <Icon name={open ? "ChevronUp" : "ChevronDown"} size={11} color={detail} />}
      </Pressable>
    </View>
  );
}

function IncomingSquareCard({
  rows,
  originName,
  onJump,
  palette,
  type,
  platform,
  compact,
}: {
  rows: IncomingRow[];
  originName: string;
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
  const open = overflows && expanded;
  const collapsed = overflows && !open;
  const bodyLineHeight = type.body.lineHeight ?? 21;
  const lone = rows.length === 1 ? rows[0] : undefined;
  // 4 body lines (+ byline when batched inside the scroll box), scaled dynamically with host typography.
  const collapsedMaxHeight = Math.round(bodyLineHeight * 4 + (lone ? 4 : 28));
  const extraCount = rows.length > 1 ? rows.length - 1 : 0;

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
        seal="solid"
        title={originName}
        onJump={onJump}
        overflows={overflows}
        open={open}
        onToggle={() => setExpanded(value => !value)}
        expandLabel={`${open ? "Collapse" : "Expand"} ${originName}`}
        right={rows.length > 1 ? (
          <Text style={{ ...type.monoSm, color: palette.faint }} accessibilityLabel={`${rows.length} messages`}>
            {rows.length}
          </Text>
        ) : undefined}
        palette={palette}
        type={type}
        platform={platform}
      />

      <View style={{ marginTop: 6, marginLeft: 2 }}>
        {lone ? (
          <View
            style={{
              borderLeftWidth: 1,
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
              time={lone.time}
              marginBottom={lone.body.length > 0 ? 4 : 0}
            />
            {lone.body.length > 0 && (
              <CollapsibleFadeBox
                expanded={expanded}
                collapsedMaxHeight={collapsedMaxHeight}
                expandedMaxHeight={300}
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
                <MarkdownBlock text={lone.body} tokens={tokens} type={type} openLinks={!collapsed} />
              </CollapsibleFadeBox>
            )}
          </View>
        ) : (
          <CollapsibleFadeBox
            expanded={expanded}
            collapsedMaxHeight={collapsedMaxHeight}
            expandedMaxHeight={300}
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
                  borderLeftWidth: 1,
                  borderLeftColor: row.direct ? palette.directGuide : palette.ambientGuide,
                  paddingLeft: palette.quote.paddingLeft,
                  marginTop: index > 0 ? 10 : 0,
                }}
              >
                <SquareMarkdownBody
                  text={row.body}
                  palette={palette}
                  type={type}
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
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const chrome = useMemo(() => squareOutgoingChrome(theme), [theme]);
  const surface = useMemo(() => squareOutgoingSurface(theme), [theme]);
  const tokens = useMemo(() => squareMarkdownTokens(palette), [palette]);

  const roomName = shortOrigin(outgoing.location);
  const handle = outgoing.as ? formatHandle(outgoing.as) : undefined;
  const mentionsLabel = outgoingActivityLabel(outgoing) || undefined;
  const sentTime = timestamp ? timeLabel(timestamp.getTime(), Date.now(), compact) : undefined;
  const open = overflows && expanded;
  const collapsed = overflows && !open;
  const bodyLineHeight = type.body.lineHeight ?? 21;
  const collapsedMaxHeight = Math.round(bodyLineHeight * 4 + 4);

  const errorColor = readableColor(theme.colors.statusDanger, {
    surface0: surface,
    foreground: palette.theme.colors.foreground,
  }, 4.5);
  const showTag = outgoing.status === "running" || outgoing.status === "error";
  const statusTag = showTag
    ? squareStatusTagColors(theme, outgoing.status === "running" ? palette.warm : errorColor)
    : undefined;
  const tagFontSize = Math.max(9.5, type.sm.fontSize - 2);
  const hasContent = outgoing.body.length > 0 || handle !== undefined || mentionsLabel !== undefined || outgoing.reply !== undefined;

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
        seal="hollow"
        title={roomName}
        onJump={onJump}
        overflows={overflows}
        open={open}
        onToggle={() => setExpanded(value => !value)}
        expandLabel={`${open ? "Collapse" : "Expand"} outgoing message to ${roomName}`}
        right={(
          <>
            {statusTag && (
              <View
                accessibilityLabel={outgoing.status}
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 3,
                  backgroundColor: statusTag.bg,
                  borderWidth: hairlineWidth,
                  borderColor: statusTag.border,
                  flexShrink: 0,
                }}
              >
                <Text
                  style={{
                    fontSize: tagFontSize,
                    lineHeight: Math.round(tagFontSize * 1.3),
                    fontFamily: type.sm.fontFamily,
                    fontWeight: fontWeights.semibold,
                    letterSpacing: 0.45,
                    color: statusTag.fg,
                  }}
                >
                  {outgoing.status === "running" ? "SENDING" : "FAILED"}
                </Text>
              </View>
            )}
            {sentTime !== undefined && (
              <Text style={{ ...type.monoSm, color: palette.faint, flexShrink: 0 }}>{sentTime}</Text>
            )}
          </>
        )}
        palette={palette}
        type={type}
        platform={platform}
      />

      {outgoing.status === "error" && outgoing.error !== undefined && (
        <Text
          selectable
          numberOfLines={expanded ? undefined : 1}
          style={{ ...type.sm, color: errorColor, marginTop: 4 }}
        >
          {outgoing.error}
        </Text>
      )}

      {hasContent && (
        <View
          style={{
            marginTop: 6,
            marginLeft: 2,
            borderLeftWidth: 1,
            borderLeftColor: palette.ambientGuide,
            paddingLeft: palette.quote.paddingLeft,
          }}
        >
          <SquareByline
            palette={palette}
            type={type}
            author={handle}
            reach={mentionsLabel}
            reachColor={palette.action}
            reference={outgoing.reply ? `↩ ${outgoing.reply}` : undefined}
            onPressReference={outgoing.reply ? onJumpReply : undefined}
            marginBottom={outgoing.body.length > 0 ? 4 : 0}
          />
          {outgoing.body.length > 0 && (
            <CollapsibleFadeBox
              expanded={expanded}
              collapsedMaxHeight={collapsedMaxHeight}
              expandedMaxHeight={300}
              fadeColor={surface}
              platform={platform}
              onOverflowChange={setOverflows}
              onExpand={() => setExpanded(true)}
              expandAccessibilityLabel={`Expand outgoing message to ${roomName}`}
              overflowHint={
                <Text style={{ ...type.sm, color: palette.faint, fontWeight: fontWeights.medium }}>
                  Show more
                </Text>
              }
            >
              <MarkdownBlock text={outgoing.body} tokens={tokens} type={type} openLinks={!collapsed} />
            </CollapsibleFadeBox>
          )}
        </View>
      )}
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
  const outgoing = "outgoing" in item.data ? item.data.outgoing : undefined;

  if (outgoing !== undefined) {
    return (
      <OutgoingSquareCard
        outgoing={outgoing}
        onJump={jump(outgoing.location)}
        onJumpReply={outgoing.reply ? jump(outgoing.location, outgoing.reply) : undefined}
        palette={palette}
        theme={theme}
        type={type}
        platform={layout.platform}
        compact={layout.compact}
        timestamp={timestamp}
      />
    );
  }

  const entries = "items" in item.data ? item.data.items : "text" in item.data ? [{ text: item.data.text }] : [];
  const presentations = entries.filter(entry => "origin" in entry);
  const origins = [...new Set(presentations.map(entry => entry.origin.trim()))];
  const originName = [...new Set(origins.map(shortOrigin))].join(", ") || "Notification";
  const singleOrigin = origins.length === 1 && isSquareOrigin(origins[0]) ? origins[0] : undefined;
  const now = Date.now();
  const rows: IncomingRow[] = entries.map(entry => {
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
      onJump={singleOrigin ? jump(singleOrigin, rows.length === 1 ? rows[0].reference : undefined) : undefined}
      palette={palette}
      type={type}
      platform={layout.platform}
      compact={layout.compact}
    />
  );
}
