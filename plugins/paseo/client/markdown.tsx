import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { MarkdownBlock, type MarkdownProse, type MarkdownTokens } from "@astrosheep/paseo-ui/markdown";
import { fontWeights, hitSlop, withAlpha, type Typography } from "@astrosheep/paseo-ui/theme";
import { squareRefChipStyle, type SquarePalette } from "./palette";

export function squareMarkdownOverrides(palette: SquarePalette) {
  return {
    block: { gap: 4 },
    list: { gap: 2 },
    quote: {
      borderLeftWidth: 0,
      backgroundColor: withAlpha(palette.theme.colors.foreground, 0.045),
      paddingHorizontal: 9,
      paddingVertical: 5,
      borderRadius: 3,
      gap: 4,
    },
  };
}

export function squareMarkdownTokens(palette: SquarePalette): MarkdownTokens {
  const colors = palette.theme.colors;
  return {
    text: palette.body,
    muted: colors.foregroundMuted,
    heading: colors.foreground,
    strong: colors.foreground,
    // Stage actions (*leans back*) step back half a shade from spoken lines, especially in CJK where italics barely slant.
    em: palette.action,
    link: colors.accent,
    code: palette.code,
    inlineCodeBg: palette.inlineCode,
    codeBg: colors.surface0,
    border: colors.border,
  };
}

export interface SquareBylineProps {
  palette: SquarePalette;
  type: Typography;
  author?: string;
  reach?: string;
  reachColor?: string;
  reference?: string;
  onPressReference?: () => void;
  time?: string;
  interactive?: boolean;
  marginBottom?: number;
}

/** Speaker, reach and time form the left group; the message's own reference stands alone at right. */
export function SquareByline({
  palette,
  type,
  author,
  reach,
  reachColor,
  reference,
  onPressReference,
  time,
  interactive = true,
  marginBottom = 4,
}: SquareBylineProps) {
  const chipStyle = useMemo(() => squareRefChipStyle(palette), [palette]);
  const hasByline = author !== undefined || reach !== undefined || reference !== undefined || time !== undefined;
  if (!hasByline) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom }}>
      <Text numberOfLines={1} style={{ ...type.sm, flex: 1, minWidth: 0 }}>
        {author !== undefined && <Text style={{ ...type.sm, color: palette.name, fontWeight: fontWeights.semibold }}>{author}</Text>}
        {reach !== undefined && <Text style={{ fontWeight: fontWeights.medium, color: reachColor ?? palette.warm }}>{author === undefined ? "" : " "}{reach}</Text>}
        {time !== undefined && <Text style={{ color: palette.faint, fontVariant: ["tabular-nums"] }}>
          {author !== undefined || reach !== undefined ? "  " : ""}{time}
        </Text>}
      </Text>
      {reference !== undefined && (onPressReference && interactive ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={`Open ${reference}`}
          hitSlop={hitSlop}
          onPress={event => {
            event.stopPropagation();
            onPressReference();
          }}
          style={[chipStyle, { flexShrink: 0 }]}
        >
          <Text numberOfLines={1} style={{ ...type.monoSm, color: palette.theme.colors.accent }}>
            {reference}
          </Text>
        </Pressable>
      ) : (
        <Text numberOfLines={1}
          style={{ ...type.monoSm, color: palette.faint, textAlign: "right", flexShrink: 0 }}>
          {reference}
        </Text>
      ))}
    </View>
  );
}

export function SquareMarkdownBody({ text, palette, type, prose = "sm", author, reach, reachColor, reference, onPressReference, time, openLinks = true }: {
  text: string;
  palette: SquarePalette;
  type: Typography;
  prose?: MarkdownProse;
  author?: string;
  reach?: string;
  reachColor?: string;
  reference?: string;
  onPressReference?: () => void;
  time?: string;
  openLinks?: boolean;
}) {
  const tokens = useMemo(() => squareMarkdownTokens(palette), [palette]);
  const overrides = useMemo(() => squareMarkdownOverrides(palette), [palette]);
  return <View>
    <SquareByline
      palette={palette}
      type={type}
      author={author}
      reach={reach}
      reachColor={reachColor}
      reference={reference}
      onPressReference={onPressReference}
      time={time}
      interactive={openLinks}
      marginBottom={text.length > 0 ? 4 : 0}
    />
    {text.length > 0 && (
      <MarkdownBlock
        text={text}
        tokens={tokens}
        type={type}
        prose={prose}
        overrides={overrides}
        openLinks={openLinks}
      />
    )}
  </View>;
}
