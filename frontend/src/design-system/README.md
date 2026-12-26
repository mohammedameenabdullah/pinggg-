# Design system

A small, framework-light design system for the pinggg! frontend. It has no
app-specific code, so the whole folder can be copied into another React +
Tailwind project.

## Principles

- **Monochrome first.** Interfaces are black, white, and greys.
- **Colour means something.** Green is only for success and "online", red only
  for errors and destructive actions. Nothing else gets a hue.
- **Two themes, one set of classes.** Light is mostly white and dark is mostly
  black. Components use semantic classes (`bg-surface`, `text-fg-muted`), so
  switching the `data-theme` attribute re-skins everything without `dark:`
  variants.

## How it fits together

```
tailwind-preset.ts    the tokens for light and dark (source of truth). Emits them
     │                as CSS custom properties and maps them to Tailwind
     │                colours, radii, and shadows; also sets the body styles
     │
components/*.tsx      React primitives built only from those semantic classes
theme.tsx             ThemeProvider + useTheme(): light/dark, saved in localStorage
index.ts              public exports, including prop types such as IconName and Tone
```

There is no separate stylesheet: the app's `src/index.css` is just the three
`@tailwind` directives.

## Tokens

The colour tokens live in the `light` and `dark` maps at the top of
`tailwind-preset.ts`. They're stored as RGB channels (`10 10 10`) so Tailwind
opacity modifiers work: `bg-danger/10`, `ring-fg/15`.

| Token | Tailwind class | Light | Dark | Use |
| --- | --- | --- | --- | --- |
| `--ds-color-canvas` | `bg-canvas` | `#ffffff` | `#000000` | Page background |
| `--ds-color-surface` | `bg-surface` | `#ffffff` | `#0a0a0a` | Panels, cards, inputs |
| `--ds-color-surface-muted` | `bg-surface-muted` | `#f5f5f5` | `#171717` | Hover, received bubbles |
| `--ds-color-surface-strong` | `bg-surface-strong` | `#e5e5e5` | `#262626` | Selected rows, avatars |
| `--ds-color-border` | `border-line` (and plain `border`) | `#e5e5e5` | `#262626` | Dividers, outlines |
| `--ds-color-border-strong` | `border-line-strong` | `#a3a3a3` | `#525252` | Emphasised outlines, scrollbars |
| `--ds-color-fg` | `text-fg` | `#0a0a0a` | `#fafafa` | Primary text |
| `--ds-color-fg-muted` | `text-fg-muted` | `#525252` | `#a3a3a3` | Labels, secondary text |
| `--ds-color-fg-subtle` | `text-fg-subtle` | `#737373` | `#737373` | Hints, timestamps, placeholders |
| `--ds-color-accent` | `bg-accent` | `#0a0a0a` | `#fafafa` | Primary buttons, sent bubbles |
| `--ds-color-accent-fg` | `text-accent-fg` | `#ffffff` | `#0a0a0a` | Text on accent |
| `--ds-color-success` | `text-success`, `bg-success` | `#16a34a` | `#22c55e` | Online, success messages |
| `--ds-color-danger` | `text-danger`, `bg-danger` | `#dc2626` | `#ef4444` | Errors, destructive actions |
| `--ds-color-danger-fg` | `text-danger-fg` | `#ffffff` | `#ffffff` | Text on danger |
| `--ds-color-wallpaper` | `bg-wallpaper` | `#fafafa` | `#000000` | Behind the message list |
| `--ds-color-bubble-in` | `bg-bubble-in` | `#ffffff` | `#262626` | Received messages |
| `--ds-color-bubble-out` | `bg-bubble-out` | `#0a0a0a` | `#fafafa` | Sent messages |
| `--ds-color-bubble-out-fg` | `text-bubble-out-fg` | `#ffffff` | `#0a0a0a` | Text in sent messages |
| `--ds-color-bubble-out-read` | `text-bubble-out-read` | `#22c55e` | `#16a34a` | Read ticks on a sent bubble. Brighter on black, deeper on white |

The accent and the sent-message bubble invert between themes: black on white
in light mode, white on black in dark mode.

| Token | Tailwind class | Value |
| --- | --- | --- |
| `--ds-font-sans` | `font-sans` | Inter, then the system UI font |
| `--ds-radius-control` | `rounded-control` | `0.75rem`: buttons, inputs, avatars |
| `--ds-radius-card` | `rounded-card` | `1rem`: rows, notices, bubbles |
| `--ds-radius-panel` | `rounded-panel` | `1.5rem`: app shell, dialogs |
| `--ds-shadow-panel` | `shadow-panel` | Soft lift in light mode; none in dark mode |
| `--ds-shadow-overlay` | `shadow-overlay` | Dialogs |

The preset also adds a `scrollbar-thin` utility, and a base rule that turns
off transitions while `<html>` has a `data-theme-switching` attribute.
`theme.tsx` uses that attribute for one frame so a theme switch is instant
everywhere.

## Theming

`ThemeProvider` stores the choice under the `ds-theme` key in `localStorage`.
With nothing stored it follows the operating system, and it keeps following
system changes until the user picks a theme. It sets `data-theme` on `<html>`
and updates `<meta name="theme-color">`.

To avoid a flash of the wrong theme, load a small blocking script in `<head>`
before any styles. This app keeps it in `frontend/public/theme-init.js` rather
than inline, so the page's Content-Security-Policy can forbid inline scripts:

```html
<script src="/theme-init.js"></script>
```

```js
// public/theme-init.js
(function () {
  var theme = null;
  try { theme = localStorage.getItem("ds-theme"); } catch (error) {}
  if (theme !== "light" && theme !== "dark") {
    theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  document.documentElement.dataset.theme = theme;
})();
```

```tsx
const { theme, setTheme, toggleTheme } = useTheme(); // theme is "light" | "dark"
```

## Components

All of them are imported from `src/design-system`.

| Component | Props | Notes |
| --- | --- | --- |
| `Button` | `variant`: `primary` \| `secondary` \| `ghost` \| `danger`; `size`: `sm` \| `md` \| `icon-sm` \| `icon`; `shape`: `rounded` \| `pill` | Defaults to `type="button"`; pass `type="submit"` in forms |
| `Input` | `variant`: `outline` \| `filled`; `shape`: `rounded` \| `pill`; plus input props | `outline` for forms, `filled` for inline boxes such as the composer |
| `Field` | `id`, `label`, `hint`, plus input props | Labelled `Input` with an optional hint |
| `SearchInput` | Input props | Filled search box with a leading magnifier |
| `Dialog` | `onClose`, `labelledBy` | Native `<dialog>`: focus trap, Escape, backdrop click. Mount it only while open |
| `Avatar` | `name`, `size`: `sm` \| `md` \| `lg`, `active`, `online` | Round initials; `active` inverts to the accent colour, `online` adds a green dot |
| `Eyebrow` | `children` | Small uppercase label above a heading |
| `CountBadge` | `count`, `label` | Accent pill for unread counts; renders nothing for 0 and shows `99+` above 99 |
| `MessageStatus` | `status`: `pending` \| `sent` \| `delivered` \| `read` \| `failed`; `inBubble`; `title` | Receipt icon: clock, ✓, ✓✓, green ✓✓, or a red alert. Grey states inherit the text colour; `inBubble` uses the bubble-tuned read green |
| `StatusDot` | `tone` | 6px status dot |
| `Notice` | `tone` | Boxed explanatory text |
| `FormMessage` | `tone`, `size`: `sm` \| `xs` | One line of feedback. Keeps its height when empty; `danger` uses `role="alert"` |
| `Icon` | `name`, `className` | 24px stroke icons: `alert`, `arrow`, `attachment`, `back`, `chat`, `check`, `check-double`, `clock`, `close`, `devices`, `download`, `info`, `lock`, `logout`, `moon`, `network`, `plus`, `search`, `send`, `shield`, `sun`, `users`, `trash` |
| `ThemeToggle` | `variant`, `className` | Sun/moon button bound to `useTheme()` |
| `cx` | `...classes` | Joins class names, skipping falsy values |

`tone` is always `neutral`, `success`, or `danger`.

`className` adds classes; it can't override one the component already sets for
the same property. Tailwind decides conflicts by stylesheet order, not by the
order of classes in the attribute, so `rounded-full` loses to a built-in
`rounded-control`. Use the component's props (`shape`, `size`, `variant`)
instead. If no prop exists for what you need, add one.

## Rules

- Use semantic classes only. Never write `bg-white`, `text-gray-500`, or any
  palette colour in app code. If a value is missing, add a token.
- Don't use green or red for decoration, links, or primary buttons. Primary
  means accent: black in light mode, white in dark mode.
- Show hierarchy with weight, size, and the `fg` / `fg-muted` / `fg-subtle`
  scale, not with colour.

## Reusing in another project

1. Copy `src/design-system/` into the new project.
2. Register the preset in `tailwind.config.ts`:
   ```ts
   import type { Config } from "tailwindcss";
   import designSystem from "./src/design-system/tailwind-preset";

   export default { presets: [designSystem], content: ["./index.html", "./src/**/*.{ts,tsx}"] } satisfies Config;
   ```
3. Make the main stylesheet the Tailwind directives. The preset adds the
   token variables and body styles to the base layer:
   ```css
   @tailwind base;
   @tailwind components;
   @tailwind utilities;
   ```
4. Wrap the app in `<ThemeProvider>` and add the theme script above.

To re-brand, edit only the `light` and `dark` maps in `tailwind-preset.ts`.
Every component picks up the change.

## Why custom components instead of a library

The app needs about a dozen primitives: buttons, inputs, a search box, avatars,
presence dots, unread counters, receipt ticks, bubbles, one modal, and a theme
switch. These libraries were considered:

| Option | Verdict |
| --- | --- |
| **Chat UI kits** such as `@chatscope/chat-ui-kit-react` | Built for chat, but it ships its own SCSS theme and FontAwesome icons. A strict monochrome token theme would mean overriding its styles everywhere. Development has slowed: the last release is v2.1.1 from May 2025. |
| **Vendor SDK UIs** (Stream, Sendbird, CometChat) | Polished, but tied to the vendor's hosted backend. This app has its own relay and wire protocol. |
| **AI-chat kits** (assistant-ui, NLUX, Deep Chat) | Designed for LLM threads and token streaming, not person-to-person messaging with presence and attachments. |
| **General kits** (MUI, Mantine, Chakra) | Each brings its own styling engine, which would sit alongside Tailwind as a second theming system and add a large bundle cost for a few components. |
| **shadcn/ui on Radix primitives** | The closest fit: Tailwind with CSS-variable tokens, and you own the source. It is still more machinery than a dozen components need. |

**Decision:** custom components, built in the shadcn style: tokens as CSS
variables, a Tailwind preset, and copy-in source the app owns. The one piece
that usually justifies a library, an accessible modal, comes from the native
`<dialog>` element. This keeps runtime dependencies to React alone and makes
the monochrome theme exact.

**When to revisit:** if the app needs menus, popovers, tooltips, comboboxes, or
toasts, add the matching **Radix UI** primitives (or shadcn/ui's generated
copies) and style them with the same semantic classes. They are unstyled and
accessible, so they fit this system without a second theme.
