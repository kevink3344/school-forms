import { Check } from "lucide-react";
import { SITE_THEMES, type SiteTheme } from "../lib/siteTheme";

// -----------------------------------------------------------------------------
// Site style picker (docs/plans/site-themes.md §5).
//
// Two cards, each showing a LIVE mini-preview of what the style looks like — the
// preview is built from the SAME custom properties the app uses, scoped to the
// card by `data-theme`, so it cannot drift from the real thing. A screenshot
// would go stale the first time a token changed.
//
// The active card is marked "In use" and its button is disabled; the other
// offers "Apply style".
// -----------------------------------------------------------------------------

interface ThemeCard {
  key: SiteTheme;
  name: string;
  /** The small pill next to the name on the in-use card. */
  badge?: string;
  blurb: string;
  /** The four swatches under the blurb, left to right. */
  swatches: string[];
  /** The two small pills beside the name on the right-hand card. */
  chips?: string[];
}

const CARDS: ThemeCard[] = [
  {
    key: "default",
    name: "Default",
    badge: "Default",
    blurb: "The original look — warm neutrals with a deep green accent.",
    swatches: ["#2f5d50", "#c9b79a", "#efeae0", "#2b2b2b"],
  },
  {
    key: "wcpss",
    name: "Wake County Public Schools",
    blurb: "Based on wcpss.net — navy and orange with Open Sans typography.",
    swatches: ["#165788", "#df6d1c", "#ffffff", "#23303a"],
    chips: ["No background image", "2px corners"],
  },
];

interface SiteThemePickerProps {
  /** The style currently stored on the server. */
  active: SiteTheme;
  busy: boolean;
  onApply: (theme: SiteTheme) => void;
}

export function SiteThemePicker({ active, busy, onApply }: SiteThemePickerProps) {
  return (
    <div className="theme-picker">
      {CARDS.map((card) => {
        const inUse = card.key === active;
        return (
          <div
            key={card.key}
            className={`theme-card${inUse ? " theme-card--active" : ""}`}
            // ★ Always an explicit value, never "inherit from <html>". The card
            // must show ITS OWN style regardless of which one the site is
            // currently using — without this the Default card inherited
            // `wcpss` from <html> and previewed navy, which is the one thing a
            // preview must not do. `data-theme="default"` is a no-op selector in
            // the CSS, so the :root tokens apply.
            data-theme={card.key}
          >
            <div className="theme-preview">
              <div className="theme-preview-brand">Aa</div>
              <div className="theme-preview-line">The quick brown fox</div>
              <div className="theme-preview-mono">0123456789</div>
            </div>

            <div className="theme-card-head">
              <span className="theme-card-name">{card.name}</span>
              {card.badge && <span className="theme-chip theme-chip--solid">{card.badge}</span>}
              {card.chips?.map((c) => (
                <span key={c} className="theme-chip">
                  {c}
                </span>
              ))}
            </div>

            <p className="theme-card-blurb">{card.blurb}</p>

            <div className="theme-swatches" aria-hidden="true">
              {card.swatches.map((c) => (
                <span key={c} className="theme-swatch" style={{ background: c }} />
              ))}
            </div>

            <button
              type="button"
              className={inUse ? "primary-button theme-apply" : "secondary-button theme-apply"}
              disabled={inUse || busy}
              aria-pressed={inUse}
              onClick={() => onApply(card.key)}
            >
              {inUse ? (
                <>
                  <Check size={14} aria-hidden="true" />
                  In use
                </>
              ) : (
                "Apply style"
              )}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The list the settings route validates against; re-exported so the panel and
 *  the server cannot disagree about which styles exist. */
export { SITE_THEMES };
