import type { Config } from "tailwindcss";
import designSystem from "./src/design-system/tailwind-preset";

export default {
  presets: [designSystem],
  content: { relative: true, files: ["./index.html", "./src/**/*.{ts,tsx}"] },
} satisfies Config;
