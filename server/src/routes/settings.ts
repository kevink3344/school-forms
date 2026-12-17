import { Router } from "express";
import { getSetting, setSetting } from "../db/queries.js";
import { requireAuth, requireRoles } from "../auth.js";
import { getRolesCache } from "../db/roles-cache.js";
import { env } from "../config/env.js";
import { notifySlack, SLACK_ENABLED_KEY, SLACK_ENABLED_VALUES, slackNotificationsEnabled } from "../notify/slack.js";
import { DOCUMENT_CAPABILITIES, defaultDocumentsAccess } from "../settings-roles.js";

export const settingsRouter = Router();

export const DOCUMENTS_LINK_KEY = "documents_link";

// Staff Attachments — the GLOBAL default for which roles may use a form's
// Attachments card (docs/plans/staff-attachments.md §7). A JSON role array with
// the same three states as `documents_link`: `null` = unrestricted, `[]` =
// nobody, `[...]` = exactly those. A form's own `forms.attachments_roles`
// overrides it; this row is what an untouched form falls back to.
export const ATTACHMENTS_ROLES_KEY = "attachments_roles";

// Menu visibility — which sidebar items are shown, by role. Stored as a JSON
// object of `{ [menuKey]: string[] | null }`, e.g. `{"forms":["admin","staff"]}`.
// A missing key (or a null/blank setting, or an explicit null) means "visible to
// every role", so legacy rows keep working and a role created later is included
// rather than silently excluded. An explicitly empty array hides that item for
// all. Unknown keys are ignored, which is what lets a row written by an earlier
// version — still carrying the retired `documents` and `schools` keys — keep
// parsing cleanly instead of needing a migration.
export const MENU_ITEMS_KEY = "menu_items";

// Test Assigned (docs/plans/test-assigned.md §4.1) — the feature switch for the
// Test Assigned card on a submission. "true" / "false", the same contract as
// `slack_notifications_enabled`, and OFF when unset: the feature is opt-in, so
// shipping it changes nothing until an admin turns it on.
//
// The KEY itself lives in settings-roles.ts (re-exported here) so db/queries.ts
// can read it without importing this router.
export { TEST_ASSIGNED_ENABLED_KEY } from "../settings-roles.js";
import { TEST_ASSIGNED_ENABLED_KEY } from "../settings-roles.js";
import { SITE_THEME_KEY, SITE_THEMES, DEFAULT_SITE_THEME } from "../settings-roles.js";
export { SITE_THEME_KEY, SITE_THEMES, DEFAULT_SITE_THEME };
export const BOOLEAN_SETTING_VALUES = new Set(["true", "false"]);

// The menu items that can be toggled from Settings. Kept in sync with the
// client's MENU_ITEMS in lib/settings.ts.
//
// Documents is deliberately NOT here — it is governed by `documents_link` (the
// Documents Link panel), which also gates the /api/documents endpoints. Having it
// in both places meant a hidden `menu_items.documents` silently overrode a visible
// `documents_link`, so the admin's Documents Link toggles appeared to do nothing.
export const MENU_ITEM_KEYS = ["forms", "reports", "views", "available_forms", "access_requests"] as const;
export type MenuItemKey = (typeof MENU_ITEM_KEYS)[number];

// Allow-list of keys that can be read/written. Never let an arbitrary key hit
// the store. `login_mode` and `maintenance_message` back the Login Mode feature;
// `documents_link` controls whether the Documents sidebar link is visible, by
// role; `slack_notifications_enabled` is the Slack alert on/off switch, read by
// notify/slack.ts before every send.
export const ALLOWED_SETTING_KEYS = new Set([
  "login_mode",
  "maintenance_message",
  DOCUMENTS_LINK_KEY,
  ATTACHMENTS_ROLES_KEY,
  MENU_ITEMS_KEY,
  SLACK_ENABLED_KEY,
  TEST_ASSIGNED_ENABLED_KEY,
  SITE_THEME_KEY,
]);

// Valid login modes. Used both for the env override and to validate a PUT.
export const LOGIN_MODES = new Set(["select", "password", "maintenance"]);

// Resolve the effective login mode, honoring the LOGIN_MODE env var override.
// The override is read-only from the API's point of view — a PUT still writes to
// the DB, but reads keep returning the env value until the env var is removed.
export function resolveLoginMode(): string {
  const envOverride = process.env.LOGIN_MODE?.trim().toLowerCase();
  if (envOverride && LOGIN_MODES.has(envOverride)) return envOverride;
  return "select"; // default when no row and no override
}

function defaultValue(key: string): string {
  if (key === "maintenance_message") {
    return "We are performing scheduled maintenance. Please try again shortly.";
  }
  if (key === DOCUMENTS_LINK_KEY) {
    // The capability object: the feature ON, with the built-in roles granted what
    // the brief specifies (docs/plans/google-doc.md §17). Stored explicitly
    // rather than as a sentinel, because the grants are now per-role data an
    // admin edits, not a single "who can see it" list.
    return JSON.stringify(defaultDocumentsAccess());
  }
  if (key === MENU_ITEMS_KEY) {
    // Every menu item visible to everyone by default (null = unrestricted).
    return JSON.stringify(defaultMenuItems());
  }
  if (key === ATTACHMENTS_ROLES_KEY) {
    // NULL means UNRESTRICTED, the same sentinel `documents_link` uses. The
    // per-form "Enable Staff Attachments" toggle is the real gate; this only
    // decides who, and unrestricted is the least surprising default for a form
    // an admin has just switched on.
    return JSON.stringify(null);
  }
  if (key === SLACK_ENABLED_KEY) {
    // ON by default, so an installation created before this switch existed keeps
    // sending exactly as it did. See slackNotificationsEnabled() in notify/slack.ts.
    return "true";
  }
  if (key === TEST_ASSIGNED_ENABLED_KEY) {
    // OFF by default (docs/plans/test-assigned.md §4.1): the feature is opt-in,
    // so shipping it changes nothing until an admin turns it on.
    return "false";
  }
  if (key === SITE_THEME_KEY) {
    // The warm-neutral style (docs/plans/site-themes.md).
    return DEFAULT_SITE_THEME;
  }
  return "select"; // login_mode
}

// The default menu map. `null` per item means "visible to everyone", including
// roles created later — NOT `[...ROLES]`, which would bake in today's list.
export function defaultMenuItems(): Record<MenuItemKey, string[] | null> {
  const out = {} as Record<MenuItemKey, string[] | null>;
  for (const k of MENU_ITEM_KEYS) out[k] = null;
  return out;
}

// Parse a stored menu_items value into a full map.
//
// A missing key, a null/blank setting, or an unparsable value falls back to
// "visible to every role" for that item so legacy rows behave as before. An
// explicitly empty array is preserved (hidden for everyone).
//
// ★ Unknown roles are now PRESERVED rather than dropped. The old
// `ROLES.filter((r) => v.includes(r))` meant a stored row written before a role
// existed silently dropped that role, while a *missing* key defaulted to
// "everyone" and included it — so the same configuration behaved differently
// depending on whether anyone had ever opened the Menu Settings panel. The write
// path is validated; this normalisation was a second, weaker copy of that
// validation, and removing it removes the asymmetry.
export function parseMenuItems(
  raw: string | null | undefined
): Record<MenuItemKey, string[] | null> {
  const out = defaultMenuItems();
  if (raw === null || raw === undefined || raw.trim() === "") return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  const obj = parsed as Record<string, unknown>;
  for (const k of MENU_ITEM_KEYS) {
    const v = obj[k];
    if (v === undefined) continue; // missing → default (everyone)
    if (!Array.isArray(v)) continue;
    out[k] = v.map(String).filter(Boolean);
  }
  return out;
}

// Whether a given menu item is visible to a role. `null` (unrestricted) means
// every role sees it, including a role an admin creates later.
export function menuItemVisibleFor(
  raw: string | null | undefined,
  item: MenuItemKey,
  role: string
): boolean {
  const allowed = parseMenuItems(raw)[item];
  return allowed === null || allowed.includes(role);
}

// The role-list parsers and the Documents capability model live in
// settings-roles.ts (no imports, so the data layer can use them without importing
// this router) and are re-exported here so every existing caller keeps working.
export {
  parseDocumentRoles,
  documentsEnabledFor,
  canViewDocuments,
  canGenerateDocuments,
  canOverwriteDocuments,
  documentCapabilitiesFor,
  parseDocumentsAccess,
  parseAttachmentRoles,
  attachmentsEnabledFor,
  DOCUMENT_CAPABILITIES,
  DEFAULT_DOCUMENT_ROLES,
  defaultDocumentsAccess,
  type DocumentCapability,
  type DocumentsAccess,
} from "../settings-roles.js";

// Validate a submitted array of role keys against the live catalog.
//
// ★ This asks the DATABASE, not a constant. The old check was
// `(ROLES as readonly string[]).includes(r)` — membership in the three built-in
// keys — so the moment an admin could create a role, the write path rejected it.
// A custom role existed in the catalog, could be assigned to a user, and could
// not be added to the Documents Link or Menu settings: the panel's own control
// would 400 with a message listing three keys the admin had never created one of.
//
// Unknown keys are REFUSED rather than stored. The alternative — accept anything,
// on the grounds that a dangling key fails safe (every reader treats an unknown
// key as absent, so it narrows access) — trades an immediate, actionable error for
// a silent no-op the admin discovers later as "the toggle does nothing". Deletion
// is where a dangling key becomes a real hazard (see `roleUsage`), and refusing it
// here is what keeps that census meaningful.
//
// Lookup is case-insensitive and the SUBMITTED spelling is preserved, because
// that is the spelling every other store holds; normalising here would silently
// rename an existing grant.
async function validateRoleKeys(
  values: unknown[]
): Promise<{ ok: true; keys: string[] } | { ok: false; error: string }> {
  const catalog = await getRolesCache();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.trim() === "") {
      return { ok: false, error: "roles must be an array of non-empty strings" };
    }
    const key = value.trim();
    if (!catalog.has(key.toLowerCase())) {
      const known = [...catalog.keys()].sort().join(", ");
      return { ok: false, error: `unknown role "${key}". Known roles: ${known}` };
    }
    if (!out.includes(key)) out.push(key);
  }
  return { ok: true, keys: out };
}

// -----------------------------------------------------------------------------
// GET /api/settings/:key — public (no auth). The login page reads this to decide
// which form to render, before the user is authenticated.
// -----------------------------------------------------------------------------
settingsRouter.get("/:key", async (req, res, next) => {
  try {
    const key = req.params.key;
    if (!ALLOWED_SETTING_KEYS.has(key)) {
      res.status(400).json({ error: `Unknown setting: ${key}` });
      return;
    }

    // login_mode honors the env override when present.
    if (key === "login_mode") {
      const envOverride = process.env.LOGIN_MODE?.trim().toLowerCase();
      if (envOverride && LOGIN_MODES.has(envOverride)) {
        res.json({ key, value: envOverride });
        return;
      }
    }

    const stored = await getSetting(key);
    res.json({ key, value: stored ?? defaultValue(key) });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// PUT /api/settings/:key — admin-only upsert.
// -----------------------------------------------------------------------------
settingsRouter.put("/:key", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const key = req.params.key;
    if (!ALLOWED_SETTING_KEYS.has(key)) {
      res.status(400).json({ error: `Unknown setting: ${key}` });
      return;
    }
    const value = req.body?.value;
    if (typeof value !== "string" || value.trim() === "") {
      res.status(400).json({ error: "value must be a non-empty string" });
      return;
    }
    if (key === "login_mode" && !LOGIN_MODES.has(value.trim().toLowerCase())) {
      res.status(400).json({ error: `Invalid login mode: ${value}` });
      return;
    }
    if (key === SLACK_ENABLED_KEY && !SLACK_ENABLED_VALUES.has(value.trim().toLowerCase())) {
      res.status(400).json({ error: `Invalid value for ${key}: ${value} (expected "true" or "false")` });
      return;
    }
    if (key === TEST_ASSIGNED_ENABLED_KEY && !BOOLEAN_SETTING_VALUES.has(value.trim().toLowerCase())) {
      res.status(400).json({ error: `Invalid value for ${key}: ${value} (expected "true" or "false")` });
      return;
    }
    if (key === SITE_THEME_KEY && !(SITE_THEMES as readonly string[]).includes(value.trim().toLowerCase())) {
      res.status(400).json({
        error: `Invalid site style: ${value} (expected one of ${SITE_THEMES.join(", ")})`,
      });
      return;
    }

    let effective = value.trim();
    if (key === DOCUMENTS_LINK_KEY) {
      // The capability object (docs/plans/google-doc.md §17):
      //   { "enabled": boolean, "roles": { "<role>": ["view","generate","overwrite"] } }
      // Role keys are validated against the live catalog (same rule as the Menu
      // settings); capability names are validated against DOCUMENT_CAPABILITIES.
      // Unknown capabilities are REFUSED rather than dropped — a stored grant the
      // reader ignores is a permission the admin believes they set.
      let parsed: unknown;
      try {
        parsed = JSON.parse(effective);
      } catch {
        res.status(400).json({
          error: "value must be a JSON object: { enabled, roles: { role: [view|generate|overwrite] } }",
        });
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        res.status(400).json({
          error: "value must be a JSON object: { enabled, roles: { role: [view|generate|overwrite] } }",
        });
        return;
      }
      const obj = parsed as Record<string, unknown>;
      if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
        res.status(400).json({ error: '"enabled" must be true or false' });
        return;
      }
      if (
        obj.roles !== undefined &&
        (typeof obj.roles !== "object" || obj.roles === null || Array.isArray(obj.roles))
      ) {
        res.status(400).json({ error: '"roles" must be an object keyed by role' });
        return;
      }
      const roleMap = (obj.roles ?? {}) as Record<string, unknown>;
      const normalizedRoles: Record<string, string[]> = {};
      for (const [role, caps] of Object.entries(roleMap)) {
        if (!Array.isArray(caps)) {
          res.status(400).json({ error: `capabilities for "${role}" must be an array` });
          return;
        }
        const unknown = caps.find(
          (c) => typeof c !== "string" || !(DOCUMENT_CAPABILITIES as readonly string[]).includes(c)
        );
        if (unknown !== undefined) {
          res.status(400).json({
            error: `unknown capability "${String(unknown)}" for "${role}" (expected one of ${DOCUMENT_CAPABILITIES.join(", ")})`,
          });
          return;
        }
        const checked = await validateRoleKeys([role]);
        if (!checked.ok) {
          res.status(400).json({ error: checked.error });
          return;
        }
        // Canonical order, so two equal grants store identically.
        normalizedRoles[role] = DOCUMENT_CAPABILITIES.filter((c) => (caps as string[]).includes(c));
      }
      effective = JSON.stringify({
        enabled: obj.enabled === undefined ? true : obj.enabled,
        roles: normalizedRoles,
      });
    } else if (key === ATTACHMENTS_ROLES_KEY) {
      // Two accepted shapes:
      //   `null`            → UNRESTRICTED (every role, including future ones)
      //   ["admin","staff"] → exactly those roles
      // An empty array is a third, distinct meaning: hidden for everyone.
      let roles: unknown;
      try {
        roles = JSON.parse(effective);
      } catch {
        res.status(400).json({ error: "value must be a JSON array of roles, or null" });
        return;
      }
      if (roles === null) {
        effective = JSON.stringify(null);
      } else if (!Array.isArray(roles)) {
        res.status(400).json({ error: "value must be a JSON array of roles, or null" });
        return;
      } else {
        const checked = await validateRoleKeys(roles);
        if (!checked.ok) {
          res.status(400).json({ error: checked.error });
          return;
        }
        effective = JSON.stringify(checked.keys);
      }
    } else if (key === MENU_ITEMS_KEY) {
      // A JSON object of `{ [menuKey]: string[] | null }`. Unknown menu KEYS are
      // dropped (MENU_ITEM_KEYS is the schema); unknown ROLES are rejected with a
      // message naming the ones that exist.
      let parsed: unknown;
      try {
        parsed = JSON.parse(effective);
      } catch {
        res.status(400).json({ error: "value must be a JSON object of menu items" });
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        res.status(400).json({ error: "value must be a JSON object of menu items" });
        return;
      }
      const obj = parsed as Record<string, unknown>;
      const normalized: Record<string, string[] | null> = {};
      for (const k of MENU_ITEM_KEYS) {
        const v = obj[k];
        if (v === undefined) continue;
        // `null` is the unrestricted sentinel — stored explicitly so the intent
        // is recorded, rather than omitted and re-derived from a default.
        if (v === null) {
          normalized[k] = null;
          continue;
        }
        if (!Array.isArray(v)) {
          res.status(400).json({ error: `menu item "${k}" must be an array of roles, or null` });
          return;
        }
        const checked = await validateRoleKeys(v);
        if (!checked.ok) {
          res.status(400).json({ error: `menu item "${k}": ${checked.error}` });
          return;
        }
        normalized[k] = checked.keys;
      }
      effective = JSON.stringify(normalized);
    } else if (key === "login_mode") {
      effective = value.trim().toLowerCase();
    } else if (key === SLACK_ENABLED_KEY || key === TEST_ASSIGNED_ENABLED_KEY) {
      // Store the canonical lower-case "true"/"false" so a reader never has to
      // guess at casing (the value was validated above).
      effective = value.trim().toLowerCase();
    } else if (key === SITE_THEME_KEY) {
      // Same canonicalisation: the style key is stored lower-case so a reader
      // compares one spelling.
      effective = value.trim().toLowerCase();
    }

    const stored = await setSetting(key, effective);
    res.json({ key, value: stored });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// POST /api/settings/slack/test — send a test Slack message (admin only).
//
// Lets an admin verify the SLACK_WEBHOOK_URL and preview how a notification
// renders. Subject is sent bold; the optional body follows on a new line. Both
// support Slack mrkdwn formatting (*bold*, _italic_, `code`, >quote, links).
//
// ★ The test obeys the admin's on/off switch (Settings → Slack Notifications):
// with notifications off, nothing is sent here either. The response says so
// explicitly rather than reporting a generic send failure, because "nothing was
// sent" is then the correct, deliberate outcome.
// -----------------------------------------------------------------------------
settingsRouter.post("/slack/test", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const subject = typeof req.body?.subject === "string" ? req.body.subject.trim() : "";
    const body = typeof req.body?.body === "string" ? req.body.body.trim() : "";
    if (!subject) {
      res.status(400).json({ error: "subject is required" });
      return;
    }

    if (!env.slack.webhookUrl) {
      res.status(400).json({ ok: false, error: "Slack webhook is not configured. Set SLACK_WEBHOOK_URL and restart the server." });
      return;
    }
    if (!(await slackNotificationsEnabled())) {
      res.status(400).json({ ok: false, error: "Slack notifications are turned off. Turn them on in Settings → Slack Notifications to send a test." });
      return;
    }

    const text = `*${subject}*${body ? `\n\n${body}` : ""}`;
    const sent = await notifySlack({ text });
    if (!sent) {
      res.status(400).json({ ok: false, error: "Slack send failed. Check the webhook URL and the server logs." });
      return;
    }
    res.json({ ok: true, message: "Test message sent to Slack." });
  } catch (err) {
    next(err);
  }
});
