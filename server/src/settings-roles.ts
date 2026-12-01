// -----------------------------------------------------------------------------
// Documents Link — the Documents feature's capability model.
//
// Replaces the old "which roles can see Documents" role list with an explicit
// on/off switch plus three per-role capabilities (docs/plans/google-doc.md §17):
//
//   View       see the Documents list, the Generate Document panel, and open a
//              generated PDF.
//   Generate   add a row and generate its document (one-shot — see §16.2 R11).
//   Overwrite  regenerate a row that has already been generated. This is the
//              admin override; it implies Generate.
//
// Stored value (the `documents_link` app setting), a JSON object:
//
//   { "enabled": true,
//     "roles": { "admin": ["view","generate","overwrite"],
//                "staff": ["view","generate"],
//                "cdm_contact": ["view"],
//                "reviewer": ["view"] } }
//
// ★ Three states, and they are NOT the same thing:
//   * a role ABSENT from `roles`  → no capabilities at all (nothing rendered)
//   * a role present with `[]`    → explicitly granted nothing
//   * `enabled: false`            → the feature is off for EVERYONE, including
//                                   an admin, regardless of what `roles` says
//
// ★ The legacy shape (a bare JSON role array, or `null` for unrestricted) is
// still parsed, so an installation that has not opened Settings since the
// upgrade keeps working: every listed role gets View + Generate, which is what
// it could do before. `null` maps to the defaults below rather than to "every
// role can do everything" — a role that was never granted Overwrite must not
// gain it from a migration.
//
// No imports: db/queries.ts and routes/documents.ts both need this, and either
// one importing the other's module would create a require cycle.
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// Test Assigned — the feature switch's key (docs/plans/test-assigned.md §4.1).
//
// Lives here, not in routes/settings.ts, because db/queries.ts needs it to
// resolve `test_assignments_enabled` and importing the ROUTER from the data layer
// creates a require cycle (the same one that broke test collection when
// documentsEnabledFor moved here). routes/settings.ts re-exports it.
// -----------------------------------------------------------------------------
export const TEST_ASSIGNED_ENABLED_KEY = "test_assigned_enabled";

// -----------------------------------------------------------------------------
// Site style (docs/plans/site-themes.md).
//
// Two selectable looks, chosen globally by an admin in Settings. The value is a
// style KEY, not a stylesheet path: the client owns the stylesheet, and a stored
// path would let a bad row point the whole site at an arbitrary URL.
//
// Lives here rather than in routes/settings.ts for the same reason as the keys
// above — db/queries.ts reads it and must not import the router.
// -----------------------------------------------------------------------------
export const SITE_THEME_KEY = "site_theme";

export const SITE_THEMES = ["default", "wcpss"] as const;
export type SiteTheme = (typeof SITE_THEMES)[number];

/** The style an installation gets when nothing has been chosen. */
export const DEFAULT_SITE_THEME: SiteTheme = "default";

/** Parse a stored site_theme value. Anything unrecognised falls back to the default. */
export function parseSiteTheme(raw: string | null | undefined): SiteTheme {
  const value = raw?.trim().toLowerCase();
  return (SITE_THEMES as readonly string[]).includes(value ?? "")
    ? (value as SiteTheme)
    : DEFAULT_SITE_THEME;
}

export const DOCUMENT_CAPABILITIES = ["view", "generate", "overwrite"] as const;export type DocumentCapability = (typeof DOCUMENT_CAPABILITIES)[number];

export type DocumentRoleCaps = Record<string, DocumentCapability[]>;

export interface DocumentsAccess {
  enabled: boolean;
  roles: DocumentRoleCaps;
}

/**
 * What each built-in role gets when the feature is switched on with no stored
 * per-role map. Matches the brief: admins all three, staff View + Generate,
 * School Contact and Reviewer View only.
 *
 * A role created later is NOT in this map — it starts with nothing and an admin
 * grants it explicitly. That is deliberate: the old `null`-means-everyone
 * sentinel was the reason a new role silently appeared in a feature nobody had
 * reviewed it for.
 */
export const DEFAULT_DOCUMENT_ROLES: DocumentRoleCaps = {
  admin: ["view", "generate", "overwrite"],
  staff: ["view", "generate"],
  cdm_contact: ["view"],
  reviewer: ["view"],
};

/** Every capability, in the order the UI offers them. */
const ALL_CAPS: DocumentCapability[] = [...DOCUMENT_CAPABILITIES];

function isCapability(value: unknown): value is DocumentCapability {
  return typeof value === "string" && (DOCUMENT_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Normalise one role's capability list: drop anything unrecognised, de-duplicate,
 * and return them in the canonical order so two equal grants compare equal.
 */
function normalizeCaps(value: unknown): DocumentCapability[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<DocumentCapability>();
  for (const item of value) {
    if (isCapability(item)) seen.add(item);
  }
  return ALL_CAPS.filter((c) => seen.has(c));
}

/** The default access object — feature ON, built-in roles as the brief specifies. */
export function defaultDocumentsAccess(): DocumentsAccess {
  return { enabled: true, roles: { ...DEFAULT_DOCUMENT_ROLES } };
}

/**
 * Parse a stored `documents_link` value into `DocumentsAccess`.
 *
 * Accepts the current object shape AND the legacy role-array shape:
 *   null / "" / unparsable  → the defaults (feature on, built-in roles)
 *   ["admin","staff"]       → enabled, those roles get View + Generate
 *   { enabled, roles }      → exactly that
 */
export function parseDocumentsAccess(raw: string | null | undefined): DocumentsAccess {
  if (raw === null || raw === undefined || raw.trim() === "") return defaultDocumentsAccess();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // A corrupt blob degrades to the defaults rather than to "off": the failure a
    // reader can act on is a feature they did not expect to see, not one that
    // silently exists and is shown to no one.
    return defaultDocumentsAccess();
  }

  // Legacy: an explicit null meant "unrestricted".
  if (parsed === null) return defaultDocumentsAccess();

  // Legacy: a bare role array.
  if (Array.isArray(parsed)) {
    const roles: DocumentRoleCaps = {};
    for (const role of parsed) {
      if (typeof role === "string" && role !== "") roles[role] = ["view", "generate"];
    }
    return { enabled: true, roles };
  }

  if (typeof parsed !== "object") return defaultDocumentsAccess();
  const obj = parsed as Record<string, unknown>;

  const enabled = obj.enabled === undefined ? true : obj.enabled === true;

  // A stored object with no `roles` key is the switch alone — fall back to the
  // defaults so flipping `enabled` does not wipe the grants.
  if (obj.roles === undefined || obj.roles === null) {
    return { enabled, roles: { ...DEFAULT_DOCUMENT_ROLES } };
  }
  if (typeof obj.roles !== "object" || Array.isArray(obj.roles)) {
    return { enabled, roles: { ...DEFAULT_DOCUMENT_ROLES } };
  }

  const roles: DocumentRoleCaps = {};
  for (const [role, caps] of Object.entries(obj.roles as Record<string, unknown>)) {
    if (role === "") continue;
    // A role present with a non-array value is treated as explicitly granted
    // nothing rather than dropped, so a malformed entry cannot silently widen.
    roles[role] = normalizeCaps(caps);
  }
  return { enabled, roles };
}

/** The capabilities a role holds. Empty when the feature is off. */
export function documentCapabilitiesFor(
  raw: string | null | undefined,
  role: string
): DocumentCapability[] {
  const access = parseDocumentsAccess(raw);
  if (!access.enabled) return [];
  return access.roles[role] ?? [];
}

/** May this role see the Documents link, the list, and a generated PDF? */
export function canViewDocuments(raw: string | null | undefined, role: string): boolean {
  return documentCapabilitiesFor(raw, role).includes("view");
}

/** May this role add a row and generate its document? */
export function canGenerateDocuments(raw: string | null | undefined, role: string): boolean {
  return documentCapabilitiesFor(raw, role).includes("generate");
}

/**
 * May this role regenerate a row that has already been generated — the override?
 * Implies nothing else: a role holding only `overwrite` cannot generate a fresh
 * row, so the UI must still check `generate` for that.
 */
export function canOverwriteDocuments(raw: string | null | undefined, role: string): boolean {
  return documentCapabilitiesFor(raw, role).includes("overwrite");
}

/**
 * Whether the Documents feature is enabled for a role AT ALL — the single
 * predicate the middleware and the client gate use. Equivalent to `canView`.
 */
export function documentsEnabledFor(raw: string | null | undefined, role: string): boolean {
  return canViewDocuments(raw, role);
}

// -----------------------------------------------------------------------------
// Attachments still use the older role-list contract, so the parser lives on.
// It is NOT the same thing as DocumentsAccess and must not be merged with it.
// -----------------------------------------------------------------------------

// Parse a stored attachments_roles value (a JSON role array) into `string[] | null`.
//
// ★ `null` means UNRESTRICTED — every role, including ones that do not exist
// yet. A null, undefined or blank value returns the sentinel rather than
// `[...ROLES]`; the latter froze the default at the roles present when the value
// was written. An explicitly empty array means "hidden for everyone" and is kept
// distinct. Unknown role keys are preserved so a stored row is never silently
// rewritten.
export function parseDocumentRoles(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined || raw.trim() === "") return null;
  try {
    const parsed = JSON.parse(raw);
    // An explicit `null` in the stored JSON is the same sentinel.
    if (parsed === null) return null;
    if (Array.isArray(parsed)) {
      return parsed.filter((r): r is string => typeof r === "string" && r !== "");
    }
  } catch {
    // fall through to the default
  }
  return null;
}

// Staff Attachments — the GLOBAL default for which roles may use the card.
// The same three-state contract as the old `documents_link`, so it reuses the
// parser rather than growing a second, subtly different one.
export function parseAttachmentRoles(raw: string | null | undefined): string[] | null {
  return parseDocumentRoles(raw);
}

export function attachmentsEnabledFor(raw: string | null | undefined, role: string): boolean {
  const allowed = parseAttachmentRoles(raw);
  return allowed === null || allowed.includes(role);
}
