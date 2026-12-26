import type { Config } from "tailwindcss";
import plugin from "tailwindcss/plugin";

/**
 * The design system's single source of truth: colour, type, shape, and
 * elevation tokens for both themes, mapped onto Tailwind so components use
 * semantic classes (`bg-surface`, `text-fg-muted`) and never a palette colour.
 *
 * The tokens are emitted as CSS custom properties on `:root` and
 * `[data-theme="dark"]`, so switching `data-theme` re-skins everything without
 * `dark:` variants. Colours are space-separated RGB channels, which lets
 * Tailwind apply opacity modifiers such as `bg-danger/10`.
 *
 * The palette is monochrome. Green and red are reserved for meaning:
 * success/online and danger/error. Never use them for decoration.
 */

type ThemeTokens = Record<string, string>;

const light: ThemeTokens = {
  // Mostly white
  canvas: "255 255 255", // page background
  surface: "255 255 255", // panels, cards, inputs
  "surface-muted": "245 245 245", // hover, received bubbles
  "surface-strong": "229 229 229", // selected rows, avatars
  border: "229 229 229",
  "border-strong": "163 163 163",
  fg: "10 10 10", // primary text
  "fg-muted": "82 82 82", // secondary text, labels
  "fg-subtle": "115 115 115", // hints, timestamps, placeholders
  accent: "10 10 10", // primary actions, sent bubbles
  "accent-fg": "255 255 255",
  success: "22 163 74",
  danger: "220 38 38",
  "danger-fg": "255 255 255",
  wallpaper: "250 250 250", // behind the message list
  "bubble-in": "255 255 255", // received messages
  "bubble-out": "10 10 10", // sent messages
  "bubble-out-fg": "255 255 255",
  "bubble-out-read": "34 197 94", // read ticks: brighter green to stay legible on black
};

const dark: ThemeTokens = {
  // Mostly black
  canvas: "0 0 0",
  surface: "10 10 10",
  "surface-muted": "23 23 23",
  "surface-strong": "38 38 38",
  border: "38 38 38",
  "border-strong": "82 82 82",
  fg: "250 250 250",
  "fg-muted": "163 163 163",
  "fg-subtle": "115 115 115",
  accent: "250 250 250",
  "accent-fg": "10 10 10",
  success: "34 197 94",
  danger: "239 68 68",
  "danger-fg": "255 255 255",
  wallpaper: "0 0 0",
  "bubble-in": "38 38 38",
  "bubble-out": "250 250 250",
  "bubble-out-fg": "10 10 10",
  "bubble-out-read": "22 163 74", // deeper green to stay legible on white
};

const colorVariables = (tokens: ThemeTokens) =>
  Object.fromEntries(Object.entries(tokens).map(([name, rgb]) => [`--ds-color-${name}`, rgb]));

const color = (name: keyof typeof light) => `rgb(var(--ds-color-${name}) / <alpha-value>)`;

export default {
  content: [],
  darkMode: ["selector", '[data-theme="dark"]'],
  theme: {
    extend: {
      colors: {
        canvas: color("canvas"),
        surface: { DEFAULT: color("surface"), muted: color("surface-muted"), strong: color("surface-strong") },
        line: { DEFAULT: color("border"), strong: color("border-strong") },
        fg: { DEFAULT: color("fg"), muted: color("fg-muted"), subtle: color("fg-subtle") },
        accent: { DEFAULT: color("accent"), fg: color("accent-fg") },
        success: color("success"),
        danger: { DEFAULT: color("danger"), fg: color("danger-fg") },
        wallpaper: color("wallpaper"),
        bubble: { in: color("bubble-in"), out: color("bubble-out"), "out-fg": color("bubble-out-fg"), "out-read": color("bubble-out-read") },
      },
      borderColor: { DEFAULT: color("border") },
      fontFamily: { sans: "var(--ds-font-sans)" },
      borderRadius: { control: "var(--ds-radius-control)", card: "var(--ds-radius-card)", panel: "var(--ds-radius-panel)" },
      boxShadow: { panel: "var(--ds-shadow-panel)", overlay: "var(--ds-shadow-overlay)" },
    },
  },
  plugins: [
    plugin(({ addBase, addUtilities }) => {
      addBase({
        ':root, [data-theme="light"]': {
          colorScheme: "light",
          ...colorVariables(light),
          "--ds-shadow-panel": "0 1px 2px rgb(0 0 0 / 0.04), 0 16px 48px rgb(0 0 0 / 0.06)",
          "--ds-shadow-overlay": "0 24px 64px rgb(0 0 0 / 0.18)",
        },
        '[data-theme="dark"]': {
          colorScheme: "dark",
          ...colorVariables(dark),
          "--ds-shadow-panel": "0 0 0 0 transparent",
          "--ds-shadow-overlay": "0 24px 64px rgb(0 0 0 / 0.7)",
        },
        ":root": {
          "--ds-font-sans": 'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          "--ds-radius-control": "0.75rem", // buttons, inputs, avatars
          "--ds-radius-card": "1rem", // notices, list rows, bubbles
          "--ds-radius-panel": "1.5rem", // app shell, dialogs
        },
        body: {
          minHeight: "100vh",
          backgroundColor: "rgb(var(--ds-color-canvas))",
          color: "rgb(var(--ds-color-fg))",
          fontFamily: "var(--ds-font-sans)",
          WebkitFontSmoothing: "antialiased",
          MozOsxFontSmoothing: "grayscale",
        },
        "button, input": { font: "inherit" },
        // theme.tsx sets this attribute for one frame while switching themes, so
        // controls with colour transitions don't fade while the rest switches instantly.
        "[data-theme-switching], [data-theme-switching] *, [data-theme-switching] *::before, [data-theme-switching] *::after": {
          transition: "none !important",
        },
      });
      addUtilities({
        ".scrollbar-thin": {
          "scrollbar-width": "thin",
          "scrollbar-color": "rgb(var(--ds-color-border-strong)) transparent",
        },
      });
    }),
  ],
} satisfies Config;
