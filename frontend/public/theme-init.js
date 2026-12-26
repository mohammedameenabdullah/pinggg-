// Applies the saved or system theme before first paint (see src/design-system/theme.tsx).
// A separate file rather than an inline script, so the page's CSP can forbid inline scripts.
(function () {
  var theme = null;
  try { theme = localStorage.getItem("ds-theme"); } catch (error) {}
  if (theme !== "light" && theme !== "dark") {
    theme = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  document.documentElement.dataset.theme = theme;
})();
