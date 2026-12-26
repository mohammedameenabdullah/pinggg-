import { useTheme } from "../theme";
import { Button, type ButtonProps } from "./Button";
import { Icon } from "./Icon";

export function ThemeToggle({ variant = "secondary", className }: { variant?: ButtonProps["variant"]; className?: string }) {
  const { theme, toggleTheme } = useTheme();
  const label = `Switch to ${theme === "dark" ? "light" : "dark"} theme`;
  return (
    <Button variant={variant} size="icon-sm" onClick={toggleTheme} aria-label={label} title={label} className={className}>
      <Icon name={theme === "dark" ? "sun" : "moon"} className="h-4 w-4" />
    </Button>
  );
}
