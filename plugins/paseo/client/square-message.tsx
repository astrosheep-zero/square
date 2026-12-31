import { useAgent, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { MarkdownBlock } from "@astrosheep/paseo-ui/markdown";
import { CollapsibleFadeBox } from "@astrosheep/paseo-ui/primitives";
import {
  cardSpacing,
  fontWeights,
  hitSlop,
  isDarkTheme,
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
import { outgoingActivityLabel, type SquareOutgoing } from "../shared/square-express";
import { SquareMarkdownBody, squareMarkdownTokens } from "./markdown";
import {
  squareCardChrome,
  squareOutgoingChrome,
  squareOutgoingPillColors,
  squareOutgoingSurface,
  squarePalette,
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
  const [hovered, setHovered] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const chrome = useMemo(() => squareCardChrome(palette, platform), [palette, platform]);
  const { accent, foregroundMuted: muted } = palette.theme.colors;
  const detail = platform === "web" && hovered ? muted : palette.faint;
  const open = overflows && expanded;
  const collapsed = overflows && !open;
  const bodyLineHeight = type.body.lineHeight ?? 21;
  // 4 body lines + byline + top breathing room, scaled dynamically with host typography.
  const collapsedMaxHeight = Math.round(bodyLineHeight * 4 + 28);
  const extraCount = rows.length > 1 ? rows.length - 1 : 0;
  const title = (
    <>
      <View style={{ width: 5, height: 5, backgroundColor: accent }} />
      <Text numberOfLines={1} style={{ ...type.sm, color: muted, fontWeight: fontWeights.medium, flexShrink: 1 }}>
        {originName}
      </Text>
    </>
  );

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
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        {onJump && (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel={`Open ${originName}`}
            onPress={onJump}
            style={{ flexDirection: "row", alignItems: "center", maxWidth: "80%", gap: 7 }}
          >
            {title}
            <Icon name="ArrowUpRight" size={12} color={accent} />
          </Pressable>
        )}
        <Pressable
          disabled={!overflows}
          hitSlop={overflows ? hitSlop : undefined}
          onPress={() => setExpanded((value) => !value)}
          accessibilityRole={overflows ? "button" : undefined}
          accessibilityLabel={`${open ? "Collapse" : "Expand"} ${originName}`}
          aria-expanded={overflows ? open : undefined}
          onHoverIn={() => setHovered(true)}
          onHoverOut={() => setHovered(false)}
          style={{ flexDirection: "row", alignItems: "center", gap: 7, height: 16, flex: 1 }}
        >
          {!onJump && title}
          <View style={{ flex: 1 }} />
          {rows.length > 1 && (
            <Text style={{ ...type.monoSm, color: detail }} accessibilityLabel={`${rows.length} messages`}>
              {rows.length}
            </Text>
          )}
          {overflows && <Icon name={open ? "ChevronUp" : "ChevronDown"} size={11} color={detail} />}
        </Pressable>
      </View>

      <View style={{ marginTop: 4, marginLeft: 2 }}>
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
            <Text style={{ ...type.sm, color: detail, fontWeight: fontWeights.medium }}>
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
                reference={row.reference}
                onPressReference={row.onPressReference}
                time={row.time}
                openLinks={!collapsed}
              />
            </View>
          ))}
        </CollapsibleFadeBox>
      </View>
    </View>
  );
}

function OutgoingSquareCard({
  outgoing,
  onJump,
  palette,
  theme,
  type,
  platform,
  compact,
  timestamp,
}: {
  outgoing: SquareOutgoing;
  onJump?: () => void;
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
  const targetLabel = outgoingActivityLabel(outgoing, roomName);
  const showRoomTag = Boolean(outgoing.mentions?.length || outgoing.reply !== undefined);
  const sentTime = timestamp ? timeLabel(timestamp.getTime(), Date.now(), compact) : undefined;
  const open = overflows && expanded;
  const collapsed = overflows && !open;
  const bodyLineHeight = type.body.lineHeight ?? 21;
  const collapsedMaxHeight = Math.round(bodyLineHeight * 4 + 8);

  const dark = isDarkTheme(theme);
  const sentPill = useMemo(() => squareOutgoingPillColors(theme), [theme]);
  const errorColor = readableColor(theme.colors.statusDanger, {
    surface0: surface,
    foreground: palette.theme.colors.foreground,
  }, 4.5);
  const isSent = outgoing.status !== "running" && outgoing.status !== "error";
  const statusTint = outgoing.status === "running" ? palette.warm : errorColor;
  const pillBg = isSent ? sentPill.bg : withAlpha(statusTint, dark ? 0.2 : 0.12);
  const pillFg = isSent ? sentPill.fg : statusTint;
  const pillBorder = isSent ? "transparent" : withAlpha(statusTint, dark ? 0.42 : 0.3);
  const pillLabel = outgoing.status === "running"
    ? "SENDING"
    : outgoing.status === "error"
      ? "FAILED"
      : "SENT";
  const pillFontSize = Math.max(9.5, type.sm.fontSize - 2);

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
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <Pressable
          disabled={!overflows}
          hitSlop={overflows ? hitSlop : undefined}
          onPress={() => setExpanded((value) => !value)}
          accessibilityRole={overflows ? "button" : undefined}
          accessibilityLabel={`${open ? "Collapse" : "Expand"} outgoing message to ${roomName}`}
          aria-expanded={overflows ? open : undefined}
          style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1 }}
        >
          <View
            accessibilityLabel={outgoing.status}
            style={{
              paddingHorizontal: 6,
              paddingVertical: 1.5,
              borderRadius: 999,
              backgroundColor: pillBg,
              borderWidth: isSent ? 0 : 0.5,
              borderColor: pillBorder,
              flexShrink: 0,
            }}
          >
            <Text
              style={{
                fontSize: pillFontSize,
                lineHeight: Math.round(pillFontSize * 1.25),
                fontFamily: type.sm.fontFamily,
                fontWeight: fontWeights.semibold,
                letterSpacing: 0.45,
                color: pillFg,
              }}
            >
              {pillLabel}
            </Text>
          </View>
          <Text numberOfLines={1} style={{ ...type.sm, flex: 1, minWidth: 0, color: palette.faint }}>
            {handle !== undefined && (
              <Text style={{ ...type.base, color: palette.name, fontWeight: fontWeights.semibold }}>
                {handle}{" "}
              </Text>
            )}
            {targetLabel.length > 0 && (
              <Text style={{ color: palette.action, fontWeight: fontWeights.medium }}>{targetLabel}</Text>
            )}
            {showRoomTag && <Text style={{ color: palette.faint }}> · {roomName}</Text>}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {sentTime !== undefined && (
              <Text style={{ ...type.monoSm, color: palette.faint }}>{sentTime}</Text>
            )}
            {overflows && <Icon name={open ? "ChevronUp" : "ChevronDown"} size={11} color={palette.faint} />}
          </View>
        </Pressable>
        {onJump && (
          <Pressable accessibilityRole="link" accessibilityLabel={`Open ${roomName}`} onPress={onJump} hitSlop={hitSlop}>
            <Icon name="ArrowUpRight" size={14} color={palette.theme.colors.accent} />
          </Pressable>
        )}
      </View>

      {outgoing.status === "error" && outgoing.error !== undefined && (
        <Text
          selectable
          numberOfLines={expanded ? undefined : 1}
          style={{ ...type.sm, color: errorColor, marginTop: 4 }}
        >
          {outgoing.error}
        </Text>
      )}

      {outgoing.body.length > 0 && (
        <View style={{ marginTop: 5 }}>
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
        onJump={jump(outgoing.location, outgoing.reply)}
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
  const presentations = entries.filter((entry) => "origin" in entry);
  const origins = [...new Set(presentations.map(entry => entry.origin.trim()))];
  const originName = [...new Set(origins.map(shortOrigin))].join(", ") || "Notification";
  const singleOrigin = origins.length === 1 && isSquareOrigin(origins[0]) ? origins[0] : undefined;
  const now = Date.now();
  const rows: IncomingRow[] = entries.map((entry) => {
    if (!("origin" in entry)) return { body: entry.text, direct: false };
    return {
      body: entry.body,
      author: entry.author !== undefined ? formatHandle(entry.author) : undefined,
      label: activityLabel(entry.reach, entry.recipient, entry.replyTo, entry.label) || undefined,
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
