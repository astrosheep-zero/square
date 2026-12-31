import type { PluginTheme } from "@getpaseo/plugin";
import {
  bgImageStyle,
  hairlineWidth,
  isDarkTheme,
  mixColor,
  withAlpha,
  type PluginPlatform,
} from "@astrosheep/paseo-ui/theme";
import type { ViewStyle } from "react-native";
import { GRAIN_DARK, GRAIN_LIGHT } from "./grain.ts";

/**
 * Square's message card is a thin, matte neutral mineral slip: a 4px corner, square seal ■,
 * weak static grain under a flat veil, and cut edges inside the plane. It has no
 * cast shadow, glass sheen or convex gradient; Meantime owns the cooler frosted quartz.
 */
const DARK = {
  surface0: "#1a1d21",
  surface1: "#22262b",
  surface2: "#1a1d21",
  border: "#363d44",
  foreground: "#e4e6ea",
  foregroundMuted: "#858b94",
  accent: "#94a6b5",
} as const;

const LIGHT = {
  surface0: "#ebedef",
  surface1: "#f4f5f6",
  surface2: "#ebedef",
  border: "#dfe2e6",
  foreground: "#1f2226",
  foregroundMuted: "#6b727b",
  accent: "#71869a",
} as const;

export interface SquarePalette {
  /** Complete theme for the card and its Markdown surfaces. */
  theme: PluginTheme;
  /** Thin slip: a hairline ring and only plane-internal cut edges, never a cast shadow. */
  card: { borderRadius: number; borderWidth: number; boxShadow: string };
  /** The square ■ seal, unrounded and flat. */
  seal: { borderRadius: number };
  /** Body and metadata tones derived from the mineral theme. */
  body: string;
  action: string;
  code: string;
  faint: string;
  name: string;
  warm: string;
  directGuide: string;
  ambientGuide: string;
  divider: string;
  focusWash: string;
  inlineCode: string;
  /** The thin message guide rail under the header. */
  quote: { borderLeftWidth: number; borderLeftColor: string; paddingLeft: number };
}

/** Web gets restrained static grain; native keeps the identical base and cut edges without url(). */
export function squareCardChrome(palette: SquarePalette, platform: PluginPlatform): ViewStyle {
  const dark = isDarkTheme(palette.theme);
  const veil = dark ? "rgba(34,38,43,0.76)" : "rgba(244,245,246,0.74)";
  return {
    backgroundColor: palette.theme.colors.surface1,
    borderColor: palette.theme.colors.border,
    borderWidth: palette.card.borderWidth,
    borderRadius: palette.card.borderRadius,
    boxShadow: palette.card.boxShadow,
    ...(platform === "web"
      ? bgImageStyle("web", [
          { image: `linear-gradient(${veil}, ${veil})`, size: "100% 100%" },
          { image: `url(${dark ? GRAIN_DARK : GRAIN_LIGHT})`, size: "80px 80px" },
        ])
      : {}),
  };
}

export function squareOutgoingSurface(theme: PluginTheme): string {
  return theme.colors.surface0;
}

/** Crisp 3px micro-chip for clickable activity references (act/N, ↩ act/N). */
export function squareRefChipStyle(palette: SquarePalette): ViewStyle {
  const dark = isDarkTheme(palette.theme);
  const accent = palette.theme.colors.accent;
  return {
    backgroundColor: withAlpha(accent, dark ? 0.11 : 0.08),
    borderColor: withAlpha(accent, dark ? 0.24 : 0.2),
    borderWidth: hairlineWidth,
    borderRadius: 3,
    paddingHorizontal: 5,
    paddingVertical: 1,
  };
}

/** Restrained 3px hairline tag reserved for non-idle tool states (SENDING / FAILED / BUILDING / LISTENING). */
export function squareStatusTagColors(theme: PluginTheme, tint: string): { bg: string; border: string; fg: string } {
  const dark = isDarkTheme(theme);
  return {
    bg: withAlpha(tint, dark ? 0.16 : 0.1),
    border: withAlpha(tint, dark ? 0.38 : 0.28),
    fg: tint,
  };
}

/** Agent-initiated Square card: open-ground surface with a uniform hairline border. */
export function squareOutgoingChrome(theme: PluginTheme): ViewStyle {
  const dark = isDarkTheme(theme);
  return {
    backgroundColor: squareOutgoingSurface(theme),
    borderColor: dark ? "#363d44" : "#d0d5dc",
    borderWidth: hairlineWidth,
    borderRadius: 4,
  };
}

export function squarePalette(theme: PluginTheme): SquarePalette {
  const dark = isDarkTheme(theme);
  const palette = dark ? DARK : LIGHT;
  return {
    theme: {
      colors: {
        ...palette,
        accentForeground: theme.colors.accentForeground,
        statusSuccess: theme.colors.statusSuccess,
        statusWarning: theme.colors.statusWarning,
        statusDanger: theme.colors.statusDanger,
      },
    },
    card: {
      borderRadius: 4,
      borderWidth: hairlineWidth,
      boxShadow: dark
        ? "inset 0 0.5px 0 rgba(255,255,255,0.055), inset 0 -0.5px 0 rgba(0,0,0,0.30)"
        : "inset 0 0.5px 0 rgba(255,255,255,0.58), inset 0 -0.5px 0 rgba(70,85,100,0.065)",
    },
    seal: { borderRadius: 0 },
    body: mixColor(palette.foreground, palette.surface1, 0.1),
    action: mixColor(palette.foreground, palette.foregroundMuted, 0.55),
    code: mixColor(palette.accent, palette.foreground, 0.52),
    faint: mixColor(palette.foregroundMuted, palette.surface1, 0.3),
    name: mixColor(palette.accent, palette.foreground, 0.2),
    warm: theme.colors.statusWarning,
    // Warm amber belongs exclusively to incoming direct mentions/replies; ambient attention stays neutral stone.
    directGuide: withAlpha(theme.colors.statusWarning, 0.9),
    ambientGuide: withAlpha(palette.foregroundMuted, 0.35),
    divider: withAlpha(palette.foreground, dark ? 0.08 : 0.085),
    focusWash: mixColor(palette.surface1, theme.colors.statusWarning, dark ? 0.08 : 0.07),
    inlineCode: "transparent",
    quote: {
      borderLeftWidth: 1,
      borderLeftColor: withAlpha(palette.foregroundMuted, 0.35),
      paddingLeft: 9,
    },
  };
}
