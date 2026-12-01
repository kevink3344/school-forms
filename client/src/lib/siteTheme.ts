// -----------------------------------------------------------------------------
// Site style (docs/plans/site-themes.md).
//
// The whole app reads CSS custom properties (451 references, 38 names), so a
// style is a token re-map in global.css and nothing else. This module's only job
// is to put the right `data-theme` on <html> before the first paint.
//
// ★ Applied BEFORE React mounts (see main.tsx). The setting lives on the server,
// so there is one round trip to make first — and doing it after mount would show
// the default style for a frame and then swap, which reads as a flicker on every
// page load. `applySiteTheme` is therefore called with the value from a cached
// copy synchronously, then corrected once the server answers.
// -----------------------------------------------------------------------------

export const SITE_THEMES = ["default", "wcpss"] as const;
export type SiteTheme = (typeof SITE_THEMES)[number];

export const DEFAULT_SITE_THEME: SiteTheme = "default";

/** Where the last known style is cached, so a reload paints correctly at once. */
const CACHE_KEY = "school_forms_site_theme";

export function parseSiteTheme(raw: string | null | undefined): SiteTheme {
  const value = raw?.trim().toLowerCase();
  return (SITE_THEMES as readonly string[]).includes(value ?? "")
    ? (value as SiteTheme)
    : DEFAULT_SITE_THEME;
}

/**
 * Put `theme` on <html>.
 *
 * The default style is the ABSENCE of `data-theme` — `:root` already carries the
 * warm-neutral tokens — so it removes the attribute rather than setting
 * `data-theme="default"`. One less selector to keep in step with the CSS.
 */
export function applySiteTheme(theme: SiteTheme): void {
  const root = document.documentElement;
  if (theme === DEFAULT_SITE_THEME) root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
  try {
    localStorage.setItem(CACHE_KEY, theme);
  } catch {
    // A blocked localStorage costs a flicker on the next load, nothing more.
  }
}

/** The cached style, if one was ever applied on this device. */
export function cachedSiteTheme(): SiteTheme | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? parseSiteTheme(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Read the style from the server and apply it.
 *
 * Uses a plain `fetch` rather than `lib/api` on purpose: this runs before React
 * and before any auth, and pulling in the API client would drag the whole request
 * stack (and its token handling) into the boot path for one public GET.
 */
export async function loadAndApplySiteTheme(): Promise<SiteTheme> {
  try {
    const base = import.meta.env.VITE_API_BASE_URL || "";
    const res = await fetch(`${base}/api/settings/site_theme`);
    if (!res.ok) throw new Error(String(res.status));
    const body = (await res.json()) as { value?: string | null };
    const theme = parseSiteTheme(body.value);
    applySiteTheme(theme);
    return theme;
  } catch {
    // Keep whatever the cache applied (or the default). A style is cosmetic; it
    // must never block or fail the boot.
    return cachedSiteTheme() ?? DEFAULT_SITE_THEME;
  }
}
