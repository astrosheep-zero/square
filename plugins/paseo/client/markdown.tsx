import { useMemo } from "react";
import { Text, View } from "react-native";
import { MarkdownBlock, type MarkdownTokens } from "@astrosheep/paseo-ui/markdown";
import { fontWeights, type Typography } from "@astrosheep/paseo-ui/theme";
import type { SquarePalette } from "./palette";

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

/** Speaker, reach and time form the left group; the message's own reference stands alone at right. */
export function SquareMarkdownBody({ text, palette, type, author, reach, reachColor, reference, onPressReference, time, openLinks = true }: {
  text: string;
  palette: SquarePalette;
  type: Typography;
  author?: string;
  reach?: string;
  reachColor?: string;
  reference?: string;
  onPressReference?: () => void;
  time?: string;
  openLinks?: boolean;
}) {
  const tokens = useMemo(() => squareMarkdownTokens(palette), [palette]);
  const hasByline = author !== undefined || reach !== undefined || reference !== undefined || time !== undefined;
  return <View>
    {hasByline && <View style={{ flexDirection: "row", alignItems: "baseline", gap: 12, marginBottom: 4 }}>
      <Text numberOfLines={1} style={{ ...type.sm, flex: 1, minWidth: 0 }}>
        {author !== undefined && <Text style={{ ...type.base, color: palette.name, fontWeight: fontWeights.semibold }}>{author}</Text>}
        {reach !== undefined && <Text style={{ fontWeight: fontWeights.medium, color: reachColor ?? palette.warm }}>{author === undefined ? "" : " "}{reach}</Text>}
        {time !== undefined && <Text style={{ color: palette.faint, fontVariant: ["tabular-nums"] }}>
          {author !== undefined || reach !== undefined ? "  " : ""}{time}
        </Text>}
      </Text>
      {reference !== undefined && <Text numberOfLines={1}
        accessibilityRole={onPressReference ? "link" : undefined}
        onPress={onPressReference && (event => {
          event.stopPropagation();
          onPressReference();
        })}
        style={{ ...type.monoSm, color: onPressReference ? palette.theme.colors.accent : palette.faint, textAlign: "right", flexShrink: 0 }}>
        {reference}
      </Text>}
    </View>}
    <MarkdownBlock text={text} tokens={tokens} type={type} openLinks={openLinks} />
  </View>;
}
