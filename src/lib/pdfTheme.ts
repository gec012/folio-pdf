export const THEME_STORAGE_KEY = "pdf-reader-theme";

export type AppTheme = "light" | "dark";

export function loadTheme(
  storage: Pick<Storage, "getItem">,
  prefersDark?: boolean,
): AppTheme {
  try {
    const saved = storage.getItem(THEME_STORAGE_KEY);
    if (saved === "dark" || saved === "light") {
      return saved;
    }
  } catch {
    // Ignore storage read errors
  }

  const systemDark =
    prefersDark ??
    (typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches);

  return systemDark ? "dark" : "light";
}

export function saveTheme(
  storage: Pick<Storage, "setItem">,
  theme: AppTheme,
): void {
  try {
    storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota errors
  }
}
