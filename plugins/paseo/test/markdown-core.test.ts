import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { typography } from "@astrosheep/paseo-ui/theme";
import { squarePalette } from "../client/palette.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "react-native") {
      return { shortCircuit: true, url: "square-test:react-native" };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "square-test:react-native") {
      return {
        shortCircuit: true,
        format: "module",
        source: `
export const Linking = { openURL: () => Promise.resolve() };
export const Text = "Text";
export const View = "View";
export const ScrollView = "ScrollView";
`,
      };
    }
    return nextLoad(url, context);
  },
});

const { createMarkdownStyles, renderBlocks } = await import("@astrosheep/paseo-ui/markdown");
const { lexer } = await import("marked");

const darkTheme = {
  colors: {
    surface0: "#101215",
    surface1: "#1a1d20",
    surface2: "#15171a",
    border: "#2b2f34",
    foreground: "#e4e6ea",
    foregroundMuted: "#858b94",
    accent: "#8298ad",
    accentForeground: "#101215",
    statusSuccess: "#7fb26a",
    statusWarning: "#e9b45a",
    statusDanger: "#ef7d6b",
  },
};

function textOf(node: unknown): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node == null) return "";
  if (typeof node === "object") return textOf((node as { props?: { children?: unknown } }).props?.children);
  return String(node);
}

test("square palette maps cleanly into @astrosheep/paseo-ui/markdown", () => {
  const palette = squarePalette(darkTheme);
  const type = typography(darkTheme, "ios");
  const styles = createMarkdownStyles(
    {
      text: palette.body,
      muted: palette.theme.colors.foregroundMuted,
      heading: palette.theme.colors.foreground,
      strong: palette.theme.colors.foreground,
      em: palette.action,
      link: palette.theme.colors.accent,
      code: palette.code,
      inlineCodeBg: palette.inlineCode,
      codeBg: palette.theme.colors.surface0,
      border: palette.theme.colors.border,
    },
    type,
  );
  assert.equal("borderRadius" in styles.inlineCode, false);
  const compact = createMarkdownStyles(
    {
      text: palette.body,
      muted: palette.theme.colors.foregroundMuted,
      heading: palette.theme.colors.foreground,
      strong: palette.theme.colors.foreground,
      em: palette.action,
      link: palette.theme.colors.accent,
      code: palette.code,
      inlineCodeBg: palette.inlineCode,
      codeBg: palette.theme.colors.surface0,
      border: palette.theme.colors.border,
    },
    type,
    undefined,
    "sm",
  );
  assert.equal(compact.text.fontSize, type.sm.fontSize);
  const rendered = renderBlocks(lexer("**bold** *leans back* `code`"), compact, "sq");
  assert.equal(textOf(rendered), "bold leans back code");
});
