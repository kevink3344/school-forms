import { google, docs_v1 } from "googleapis";
import { env } from "../config/env.js";
import {
  getDocumentRowForGeneration,
  markDocumentCompleted,
  markDocumentFailed,
  markDocumentPending,
} from "../db/documents.js";
import type { Document, DocOption } from "../db/schema.js";
import { resolveDocOptions } from "../db/schema.js";
import {
  getForm,
  getSchool,
  getSubmissionById,
  listFormDocumentTemplates,
  listSubmissionValues,
} from "../db/queries.js";
import type { SubmissionValueRow } from "../db/queries.js";
import { sendSlackAlert } from "../notify/slack.js";
import { renderDocumentName, schoolYearFor, withDuplicateSuffix } from "./document-name.js";

// -----------------------------------------------------------------------------
// Google Docs generation.
// Standard OAuth2 client + refresh-token grant (NOT a service account). Every
// Drive call passes `supportsAllDrives` because the target folder lives in a
// shared drive. The template uses inline `Label:` paragraphs (e.g. "Student
// Name:"); we copy it, then fill the value that follows each `Label:`.
//
// Documents are saved into a per-school subfolder of the configured Drive
// parent (e.g. "WCPSS/Documents/Broughton High School"); the folder is created
// on first use and reused thereafter. The file name follows the convention
// `<Submission ID>-<Student Name>-<Did Student meet criteria?>`, e.g.
// `CDM2-00001-Amy Anderson-Met`.
// -----------------------------------------------------------------------------

let authClient: InstanceType<typeof google.auth.OAuth2> | null = null;

function getAuth() {
  if (!authClient) {
    authClient = new google.auth.OAuth2(
      env.google.clientId,
      env.google.clientSecret
    );
    authClient.setCredentials({ refresh_token: env.google.refreshToken });
  }
  return authClient;
}

// -----------------------------------------------------------------------------
// Google write throttling (docs/plans/google-doc.md — quota handling)
//
// Google's per-user WRITE quota is per minute ("Quota group for write
// operations per minute per user exceeded"). A bulk "Generate All" run fires
// generations back-to-back, and each one makes several write calls (folder
// create, template copy, Docs batchUpdate), so a large group blows through the
// quota and the rows land in Failed with that raw message.
//
// Two layers, both here so every write path gets them:
//   1. A minimum gap between write calls (`throttleGoogleWrite`) — spreads a
//      bulk run out so it stays under the quota in the first place.
//   2. Retry with backoff on a quota/rate answer (`withGoogleWriteRetry`) — a
//      burst from another user or a slow minute is waited out rather than
//      failing the row.
//
// The throttle is a simple promise chain (one write at a time, at least
// `writeThrottleMs` apart). It is per-process, which is enough: the quota is
// per user, and the bulk loop that causes the burst runs in one process.
// -----------------------------------------------------------------------------

let lastWriteAt = 0;
let writeChain: Promise<void> = Promise.resolve();

/** Sleep for `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait until at least `env.google.writeThrottleMs` has passed since the
 * previous write, and claim the slot. Calls are serialised through a promise
 * chain so two concurrent generations cannot both slip through the gap.
 */
export function throttleGoogleWrite(): Promise<void> {
  const gap = Math.max(0, env.google.writeThrottleMs);
  if (gap === 0) return Promise.resolve();
  const run = writeChain.then(async () => {
    const wait = lastWriteAt + gap - Date.now();
    if (wait > 0) await sleep(wait);
    lastWriteAt = Date.now();
  });
  // Keep the chain alive even if a caller's promise rejects.
  writeChain = run.catch(() => undefined);
  return run;
}

/**
 * Is this error Google saying "slow down"? Covers both the HTTP status (429,
 * or a 403 with a rateLimitExceeded reason) and the message Google returns for
 * the per-minute write quota, which arrives as a plain Error with no status.
 */
export function isGoogleQuotaError(err: unknown): boolean {
  const e = err as { code?: number | string; status?: number; message?: string; response?: { status?: number; data?: { error?: { message?: string; errors?: { reason?: string }[] } } } };
  const status = Number(e?.code ?? e?.status ?? e?.response?.status ?? 0);
  if (status === 429) return true;
  const message = String(e?.message ?? e?.response?.data?.error?.message ?? "");
  if (/quota|rate limit|too many requests|userRateLimitExceeded|rateLimitExceeded/i.test(message)) return true;
  const reasons = e?.response?.data?.error?.errors ?? [];
  return reasons.some((r) => /rateLimitExceeded|userRateLimitExceeded|quotaExceeded/i.test(String(r.reason ?? "")));
}

/**
 * Run a Google WRITE call through the throttle and retry it on a quota error.
 *
 * The retry waits exponentially (2s, 4s, 8s, 16s, capped at 30s) with jitter,
 * so a burst from another user or a slow minute is waited out instead of
 * failing the row. A non-quota error is rethrown at once — retrying a bad
 * template id or a missing permission would only delay the failure.
 */
export async function withGoogleWriteRetry<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const retries = Math.max(0, env.google.writeRetries);
  for (let attempt = 0; ; attempt++) {
    await throttleGoogleWrite();
    try {
      return await fn();
    } catch (err) {
      if (!isGoogleQuotaError(err) || attempt >= retries) throw err;
      const backoff = Math.min(2000 * Math.pow(2, attempt), 30000);
      const jitter = backoff * (0.5 + Math.random() * 0.5);
      console.warn(
        `[google] ${label}: quota error (attempt ${attempt + 1}/${retries + 1}), waiting ${Math.round(jitter)}ms before retry`
      );
      await sleep(jitter);
    }
  }
}

/**
 * Find a Drive folder by name directly under `parentId`. Returns its id, or
 * null when it doesn't exist. Only matches folders (mimeType
 * `application/vnd.google-apps.folder`) that are direct children so we never
 * mistake a same-named file for a folder.
 */
async function findFolderByName(
  drive: ReturnType<typeof google.drive>,
  name: string,
  parentId: string
): Promise<string | null> {
  const res = await drive.files.list({
    q: `'${parentId}' in parents and name = '${escapeDriveQuery(
      name
    )}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: "files(id, name)",
    supportsAllDrives: env.google.isSharedDrive,
    includeItemsFromAllDrives: env.google.isSharedDrive,
    spaces: "drive",
  });
  return res.data.files?.[0]?.id ?? null;
}

/** Escape a value for use inside a Drive query-string literal. */
function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

/**
 * Resolve the Google Drive parent folder for a generated document. The form's
 * own `doc_folder_id` is the primary source; when it's blank we fall back to the
 * global `env.google.docFolderId`. Returns null only when neither is set (items
 * then save to the Drive root).
 */
async function resolveParentFolderId(formId: number): Promise<string | null> {
  const form = await getForm(formId);
  const formFolder = form?.doc_folder_id?.trim();
  return formFolder || env.google.docFolderId || null;
}

/**
 * Validate that `folderId` is an existing, non-trashed Google Drive folder the
 * app's OAuth account can access. Returns `{ valid: boolean, name?: string }`.
 * Used by the form designer to show the green checkmark next to a configured
 * Drive Folder ID. When the id is blank the call is a no-op (invalid).
 */
export async function validateDriveFolder(
  folderId: string | null | undefined
): Promise<{ valid: boolean; name?: string }> {
  const id = folderId?.trim();
  if (!id) {
    return { valid: false };
  }
  const drive = google.drive({ version: "v3", auth: getAuth() });
  try {
    const res = await drive.files.get({
      fileId: id,
      fields: "id, name, mimeType, trashed",
      supportsAllDrives: env.google.isSharedDrive,
    });
    const folder = res.data;
    const valid =
      !!folder &&
      folder.mimeType === "application/vnd.google-apps.folder" &&
      folder.trashed !== true;
    return { valid, name: folder?.name ?? undefined };
  } catch {
    // Any Drive error (not found, permission, bad id) → invalid.
    return { valid: false };
  }
}

/**
 * Resolve (create if needed) a per-school folder under the configured Drive
 * parent. The folder name is the school's display name (e.g. "Broughton High
 * School"). Returns the folder id. When `parentFolderId` is null (or no school
 * is attached to the submission), the items are saved to the Drive root.
 */
async function ensureSchoolFolder(
  drive: ReturnType<typeof google.drive>,
  schoolName: string | null,
  parentFolderId: string | null
): Promise<string | null> {
  if (!parentFolderId) return null;
  if (!schoolName) return parentFolderId;

  const folderName = schoolName.trim();
  if (!folderName) return parentFolderId;

  return ensureChildFolder(drive, folderName, parentFolderId);
}

/**
 * Resolve (create if needed) the school-year folder under the school's folder:
 * `<parent>/<school>/2026-2027`. Returns the school folder unchanged when there
 * is no year to file under (a submission with neither a stored year nor a date),
 * so a document is never orphaned in a folder called "".
 */
async function ensureSchoolYearFolder(
  drive: ReturnType<typeof google.drive>,
  schoolYear: string,
  schoolFolderId: string | null
): Promise<string | null> {
  if (!schoolFolderId) return null;
  const folderName = schoolYear.trim();
  if (!folderName) return schoolFolderId;
  return ensureChildFolder(drive, folderName, schoolFolderId);
}

/**
 * Find a folder called `name` directly under `parentId`, creating it when it is
 * not there. Drive allows two folders with the same name in one parent, so this
 * is what keeps a school (and each school year) to ONE folder rather than a new
 * one per document.
 */
async function ensureChildFolder(
  drive: ReturnType<typeof google.drive>,
  name: string,
  parentId: string
): Promise<string | null> {
  const existing = await findFolderByName(drive, name, parentId);
  if (existing) return existing;

  const res = await withGoogleWriteRetry("create folder", () =>
    drive.files.create({
      requestBody: {
        name,
        mimeType: "application/vnd.google-apps.folder",
        parents: [parentId],
      },
      supportsAllDrives: env.google.isSharedDrive,
      fields: "id, name",
    })
  );
  return res.data.id ?? null;
}

/**
 * The human path a generated document lands in:
 * `<parent folder name>/<school>/<school year>`, e.g.
 * `WCPSS/Documents/Broughton High School/2026-2027`.
 *
 * Resolved ONCE, at generation time, and stored on the row
 * (docs/plans/document-naming.md §4.1, §7.2). Reading it back later would be
 * wrong: the form's folder can be repointed, a school can be renamed, and the
 * school and year subfolders are created lazily — so a recomputed path could
 * name a folder the file is not in.
 *
 * Returns null when no parent is configured (the file goes to the Drive root),
 * in which case the UI says "not recorded" rather than printing a bare school.
 */
async function resolveFolderPath(
  drive: ReturnType<typeof google.drive>,
  parentId: string | null,
  schoolName: string | null,
  schoolYear: string | null
): Promise<string | null> {
  if (!parentId) return null;
  const res = await drive.files.get({
    fileId: parentId,
    fields: "name",
    supportsAllDrives: env.google.isSharedDrive,
  });
  const parentName = res.data.name?.trim();
  return [parentName, schoolName?.trim(), schoolYear?.trim()].filter(Boolean).join("/") || null;
}

/**
 * Where a document generated NOW would be saved:
 * `<parent folder>/<school>/<school year>` (docs/plans/document-naming.md
 * §4.2a). Used by the submission page's "Saved to:" line and by the naming
 * preview, so both describe the same place.
 *
 * Unlike `resolveFolderPath` (which records the path a file ACTUALLY landed in),
 * this is a forward-looking lookup, so it re-resolves the parent from the form.
 * Returns null when nothing is configured — the files then go to the Drive root,
 * and the UI says so rather than printing a bare school name.
 */
export async function resolveDocumentFolderPath(
  formFolderId: string | null,
  schoolId: number | null,
  schoolYear?: string | null
): Promise<string | null> {
  const parentId = formFolderId?.trim() || env.google.docFolderId || null;
  if (!parentId) return null;
  const school = schoolId ? await getSchool(schoolId) : null;
  const drive = google.drive({ version: "v3", auth: getAuth() });
  return resolveFolderPath(drive, parentId, school?.name ?? null, schoolYear ?? null);
}

/**
 * Copy the document template into the target Drive folder, naming the new file
 * `<Submission ID>-<Student Name>-<Did Student meet criteria?>`. Returns the
 * new Google Doc id.
 *
 * `parentId` is the pre-resolved per-school folder id (or the Drive root when
 * no school folder applies). File names are sanitized to strip any Drive-
 * reserved characters (`/`, `\`, `"`, etc.) and collapse whitespace.
 */
export async function copyTemplate(
  name: string,
  parentId: string | null,
  templateId: string = env.google.docTemplateId
): Promise<string> {
  const drive = google.drive({ version: "v3", auth: getAuth() });
  const res = await withGoogleWriteRetry("copy template", () =>
    drive.files.copy({
      fileId: templateId,
      requestBody: {
        name: sanitizeFileName(name),
        ...(parentId ? { parents: [parentId] } : {}),
      },
      supportsAllDrives: env.google.isSharedDrive,
    })
  );
  return res.data.id!;
}

/** Strip characters Google Drive disallows in file names and collapse spaces. */
export function sanitizeFileName(name: string): string {
  return name
    .replace(/[/\\"<>:|?*]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The OAuth client every Drive call in this app shares (OAuth2 + refresh token). */
export function driveAuth() {
  return getAuth();
}

/**
 * The Drive parent folder generated documents AND staff attachments go to for a
 * form: the form's own `doc_folder_id`, else the global `env.google.docFolderId`,
 * else null (nothing configured).
 *
 * Exported so `google/drive-upload.ts` resolves the folder EXACTLY as the
 * document generator does — attachments and generated documents for one form
 * must never land in different places.
 */
export async function resolveFormFolderId(formId: number): Promise<string | null> {
  return resolveParentFolderId(formId);
}

/**
 * How a template token maps to the field label in the submission's answers.
 * Case-insensitive.
 *
 * ★ Each entry is a LIST of acceptable answer labels, tried in order. Forms do
 * not agree on what they call the same thing: the CDM form's field is "School",
 * the Gov School form's is "School Name". A single-label map silently produced an
 * empty value on whichever form used the other spelling — a Gov letter's
 * `[SchoolName]` rendered blank while the same token worked on CDM.
 *
 * `Student Name` is likewise a list, for the same reason: a form may ask for the
 * two halves separately instead (handled in `buildLabelMappings`).
 *
 * ★ `Course Title` and `Phase 1 Result` are NOT here any more. Since the Generate
 * Document panel (docs/plans/google-doc.md §16) each document row carries its own
 * Course Title and Status, and those are what the template gets. The old
 * answer-derived values remain only as the fallback for rows created by the
 * retired staff-only checkbox — see `LEGACY_LABEL_TO_FIELD`.
 */
const LABEL_TO_FIELD: Record<string, string[]> = {
  "Student Name": ["Student Name"],
  "School Name": ["School Name", "School"],
};

/** The first of `labels` that the submission actually answers, else "". */
function firstAnswer(
  byLabel: Map<string, string | number | boolean | string[] | null>,
  labels: string[]
): string | number | boolean | string[] | null {
  for (const label of labels) {
    const value = byLabel.get(label.trim().toLowerCase());
    if (value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return null;
}

/** The pre-panel sources, used only for rows whose own inputs are NULL. */
const LEGACY_LABEL_TO_FIELD: Record<string, string> = {
  "Course Title": "Next Course in Sequence",
  "Phase 1 Result": "Did Student meet criteria?",
};

/** Coerce a stored answer value into display text for the doc. */
function toText(value: string | number | boolean | string[] | null): string {
  if (Array.isArray(value)) return value.join(", ");
  if (value === null || value === undefined) return "";
  return String(value);
}

/** Format `Date:` label as `M/D/YY h:MMAM` (e.g. `8/29/26 3:00PM`). */
function formatShortDate(d: Date): string {
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const year = String(d.getFullYear()).slice(2);
  let hours = d.getHours();
  const minutes = d.getMinutes();
  const meridiem = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return `${month}/${day}/${year} ${hours}:${String(minutes).padStart(2, "0")}${meridiem}`;
}

/**
 * Format `[Date]` as a letter's dateline: `December 11, 2026`.
 *
 * ★ Two formats on purpose. `Date:` is a stamp that sits beside other metadata
 * in the CDM templates, so it keeps the short `M/D/YY h:MMAM` form. A `[Date]`
 * token is the dateline of a letter ("December 2026" was what the Gov templates
 * hard-coded), where a timestamp would read as a machine artefact.
 */
function formatLongDate(d: Date): string {
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "America/New_York",
  }).format(d);
}

/**
 * Build the label→value mappings for `replacePlaceholders`. `Date:` is the
 * generation time (not the submission timestamp). `Student Name:` and
 * `School Name:` read the submission's answers; `Course Title:` and
 * `Phase 1 Result:` read the DOCUMENT ROW's own inputs, falling back to the
 * submission's answers only for legacy rows created before the Generate
 * Document panel existed (docs/plans/google-doc.md §16.4).
 */
export function buildLabelMappings(
  submission: { public_id: string },
  values: {
    field_id: number;
    field_label: string;
    value: string | number | boolean | string[] | null;
  }[],
  row?: { course_title: string | null; report_status: string | null },
  options: DocOption[] = resolveDocOptions(null)
): { label: string; value: string }[] {
  const byLabel = new Map(
    values.map((v) => [v.field_label.trim().toLowerCase(), v.value])
  );
  const mappings: { label: string; value: string }[] = [];

  for (const [label, fields] of Object.entries(LABEL_TO_FIELD)) {
    mappings.push({ label, value: toText(firstAnswer(byLabel, fields)) });
  }

  // The salutation (docs/plans/document-variants.md V8). The Gov letters end
  // their greeting with a bare `Dear ` and nothing after it, so without this the
  // letter is addressed to nobody. Filled from the same answer `Student Name:`
  // uses — a recipient's name is not a per-document input staff should retype.
  //
  // ★ Falls back to First Name + Last Name, because a form need not have a
  // combined "Student Name" field: the Gov School form asks for the two halves
  // separately, and reading only the combined label left its letters addressed
  // to nobody.
  const studentName = firstAnswer(byLabel, LABEL_TO_FIELD["Student Name"]);
  const firstName = byLabel.get("first name");
  const lastName = byLabel.get("last name");
  const recipient =
    toText(studentName ?? null).trim() ||
    [toText(firstName ?? null), toText(lastName ?? null)].filter((s) => s.trim()).join(" ");
  mappings.push({ label: "Dear", value: recipient });
  // `[Name]` is the bracket form of the same value — the Gov letters read
  // `Dear [Name],`, where the comma after the token has to survive.
  mappings.push({ label: "Name", value: recipient });

  // Each option fills ITS OWN template label, so a form can ask for "Discipline"
  // instead of "Course Title" (docs/plans/per-form-document-options.md D8).
  // The row's own inputs win; the submission answer is the legacy fallback for
  // rows created before the Generate Document panel existed (§16.4).
  for (const option of options) {
    const own = option.key === "course_title" ? row?.course_title : row?.report_status;
    const legacyLabel =
      option.key === "course_title"
        ? LEGACY_LABEL_TO_FIELD["Course Title"]
        : LEGACY_LABEL_TO_FIELD["Phase 1 Result"];
    const legacy = byLabel.get(legacyLabel.toLowerCase());
    mappings.push({
      label: option.doc_label,
      value: own?.trim() || toText(legacy ?? null),
    });
  }

  // `Date:` keeps the short stamp the CDM templates use beside other metadata.
  // The `[Date]` bracket form is handled separately in `replacePlaceholders`,
  // which renders it as a letter dateline (`December 11, 2026`).
  mappings.push({ label: "Date", value: formatShortDate(new Date()) });
  return mappings;
}

/** Escape a literal string for use inside a RegExp. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A space-stripped, lowercased copy of `text`, plus a map from each character of
 * that copy back to its index in the ORIGINAL string.
 *
 * Used to match `[StudentName]` against `[Student Name]` (and any casing) while
 * still replacing the exact original span. Without the index map, a token
 * written with spaces would be found but the edit would land on the wrong
 * characters.
 */
function stripSpacesWithIndex(text: string): { text: string; indexAt: number[] } {
  let out = "";
  const indexAt: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (/\s/.test(ch)) continue;
    out += ch.toLowerCase();
    indexAt.push(i);
  }
  return { text: out, indexAt };
}

/**
 * Fill a copied template's placeholders.
 *
 * TWO syntaxes are supported, and templates may mix them:
 *
 * 1. **`[Token]` — the standard.** `[Name]`, `[Date]`, and one token per
 *    configured document option (`[Course Title]`, `[Discipline]`, …). The token
 *    is replaced IN PLACE, so the text around it survives: `Dear [Name],`
 *    becomes `Dear Kevin Testing,` with its comma intact. Prefer this for every
 *    new template; the CDM forms are being migrated to it.
 *
 * 2. **`Label:` and a bare `Label ` — the legacy form.** The value goes after
 *    the colon and everything else on that line is dropped, so a label has to
 *    sit alone on its line. Kept because the CDM templates still use it and a
 *    template must not have to be edited before it keeps working.
 *
 * A paragraph containing a bracket token is handled by (1) alone — it is never
 * also label-matched, so `[Name]` cannot be picked up twice.
 */
export async function replacePlaceholders(
  docId: string,
  mappings: { label: string; value: string }[]
): Promise<void> {
  const docs = google.docs({ version: "v1", auth: getAuth() });
  const doc = await docs.documents.get({ documentId: docId });

  const edits: { start: number; end: number; value: string }[] = [];
  for (const el of doc.data.body?.content ?? []) {
    const para = el.paragraph;
    if (!para) continue;
    const text = (para.elements ?? [])
      .map((e) => e.textRun?.content ?? "")
      .join("");

    // ★ BRACKET TOKENS FIRST: `[Name]`, `[Date]`, … (the Gov letters).
    //
    // These are replaced IN PLACE — the token alone is swapped for the value,
    // so the surrounding text survives: `Dear [Name],` becomes
    // `Dear Kevin Testing,` with its comma intact. That is why they cannot use
    // the whole-paragraph rule below, which deletes everything after a label.
    //
    // A paragraph may hold more than one token, so this loop does not stop at
    // the first match (the label loop below deliberately does).
    //
    // ★ Matching ignores SPACES and case inside the brackets, so `[StudentName]`
    // and `[Student Name]` are the same token. Both spellings are in the wild —
    // the CDM template writes `[StudentName]`, the Gov letters `[Name]` — and a
    // template author should not have to guess which one the generator wants.
    // The match is done on a space-stripped copy of the paragraph, with an index
    // map back to the real characters so the edit lands in the right place.
    let bracketHit = false;
    const stripped = stripSpacesWithIndex(text);
    for (const m of mappings) {
      const token = `[${m.label}]`;
      // `[Date]` is a letter's dateline, not the short stamp `Date:` carries
      // beside other metadata in the CDM templates.
      const value = m.label.toLowerCase() === "date" ? formatLongDate(new Date()) : m.value;
      const needle = token.toLowerCase().replace(/\s+/g, "");
      let from = 0;
      for (;;) {
        const at = stripped.text.indexOf(needle, from);
        if (at === -1) break;
        // Map the stripped span back to the original character range, so a
        // token written with spaces is replaced in full.
        const startOrig = stripped.indexAt[at];
        const endOrig = stripped.indexAt[at + needle.length - 1] + 1;
        bracketHit = true;
        edits.push({
          start: el.startIndex! + startOrig,
          end: el.startIndex! + endOrig,
          value,
        });
        from = at + needle.length;
      }
    }
    if (bracketHit) continue; // this paragraph is handled; do not also label-match it

    for (const m of mappings) {
      // A placeholder is `Label:` (the CDM templates) OR a bare `Label `
      // followed by nothing. The second form is what the Gov letters use for
      // their salutation — they end with `Dear ` and no colon — and without it
      // the letter is addressed to nobody (docs/plans/document-variants.md V8).
      //
      // The bare form requires the label to be followed by a SPACE or the end of
      // the paragraph, so "Dear" inside ordinary prose cannot match.
      const lower = text.toLowerCase();
      const label = m.label.toLowerCase();
      const colonIdx = lower.indexOf(`${label}:`);
      const bareIdx = lower.search(new RegExp(`${escapeRegExp(label)}(?=\\s|$)`));
      const isColon = colonIdx !== -1;
      const idx = isColon ? colonIdx : bareIdx;
      if (idx === -1) continue;
      // A bare match only counts when nothing else on the line follows it, so a
      // sentence that happens to begin with the label is left alone.
      if (!isColon && text.slice(idx + m.label.length).trim() !== "") continue;

      // Value position is just after "Label:" (or after the bare "Label ").
      const start = el.startIndex! + idx + m.label.length + (isColon ? 1 : 0);
      // Keep the trailing paragraph newline; delete any existing content
      // between the colon and the newline (e.g. a leftover space or sample
      // value). Skip the delete when that range is empty — Google Docs
      // rejects a zero-length deleteContentRange.
      const end = el.endIndex! - 1;
      // Add a single space after the colon so labels render as
      // "Student Name: Mary Johnson" rather than "Student Name:Mary Johnson".
      // Empty values get no trailing space.
      const value = m.value === "" ? "" : ` ${m.value}`;
      edits.push({ start, end, value });
      break; // one replacement per paragraph
    }
  }

  // Sort by descending start index. The API applies batch requests in order,
  // and an insert/delete at a higher index never shifts a lower-index position,
  // so computing all indices against the original document stays valid.
  edits.sort((a, b) => b.start - a.start);
  const requests: docs_v1.Schema$Request[] = [];
  for (const e of edits) {
    if (e.end > e.start) {
      requests.push({
        deleteContentRange: { range: { startIndex: e.start, endIndex: e.end } },
      });
    }
    // ★ Skip a zero-length insert. The Docs API rejects
    // `insertText` with `text: ""` — "Insert text requests must specify text to
    // insert" — and the whole batch fails with it, so ONE label whose answer is
    // blank (a form with no "Course Title" answer, say) used to fail the entire
    // document. An empty value has already been handled by the delete above:
    // the label is left as a bare `Label:`, which is the intended rendering.
    if (e.value !== "") {
      requests.push({
        insertText: { location: { index: e.start }, text: e.value },
      });
    }
  }

  if (requests.length > 0) {
    await withGoogleWriteRetry("fill placeholders", () =>
      docs.documents.batchUpdate({
        documentId: docId,
        requestBody: { requests },
      })
    );
  }
}

/**
 * Which template a document row should copy (docs/plans/document-variants.md §4.3).
 *
 *   1. A VARIANT whose `statuses` contains the row's status (first by sort order)
 *      — Gov School's Selected / Not Selected letters.
 *   2. The form's own single template (`forms.doc_template_id`).
 *   3. The global `GOOGLE_DOC_TEMPLATE_ID`.
 *
 * Never throws and never returns "none": a misconfigured variant must not stop a
 * document being generated, so a status that matches nothing falls through to
 * the form template exactly as an unconfigured form does (V3).
 */
export async function resolveTemplateForRow(
  formId: number,
  status: string | null,
  formTemplateId: string | null
): Promise<{ templateId: string; source: "variant" | "form" | "global" }> {
  const wanted = status?.trim().toLowerCase();
  if (wanted) {
    const variants = await listFormDocumentTemplates(formId).catch(() => []);
    const match = variants.find((v) =>
      v.statuses.some((s) => s.trim().toLowerCase() === wanted)
    );
    if (match) return { templateId: match.template_id, source: "variant" };
  }
  if (formTemplateId?.trim()) return { templateId: formTemplateId.trim(), source: "form" };
  return { templateId: env.google.docTemplateId, source: "global" };
}

/**
 * The message a row fails with when no template resolves at all.
 *
 * ★ Without this, the copy is attempted with an empty file id and the row shows
 * Google's bare "Required" — which names neither the problem nor the fix. This
 * is the misconfiguration a form is most likely to have (no variant matching the
 * status, no form template, no global default).
 */
export function noTemplateMessage(formTitle: string | null | undefined, status: string | null): string {
  const form = formTitle?.trim() ? `"${formTitle.trim()}"` : "this form";
  const forStatus = status?.trim() ? ` for status "${status.trim()}"` : "";
  return (
    `No Google Doc template is configured for ${form}${forStatus}. ` +
    "Set one in the Form Designer's Document section (or the global GOOGLE_DOC_TEMPLATE_ID), then retry."
  );
}

/**
 * Run the Google-side generation for a specific document row: read the
 * submission's CURRENT values, resolve the per-school folder (under the form's
 * Drive parent), copy the template, fill the placeholders, and mark the row
 * Completed (or Failed on error). Shared by both the idempotent
 * `generateDocument` and the forced `regenerateDocument`.
 */
async function runGeneration(submissionId: number, dbId: number): Promise<void> {
  try {
    const submission = await getSubmissionById(submissionId);
    if (!submission) throw new Error("Submission not found");

    // The row's own inputs — what staff typed in the Generate Document panel.
    const row = await getDocumentRowForGeneration(dbId);
    if (!row) throw new Error("Document row not found");

    const values = await listSubmissionValues(submission.id);
    const form = await getForm(submission.form_id);
    // What this form's panel asks for — its own options, or the CDM defaults for
    // a form that has never been configured (docs/plans/per-form-document-options.md).
    const options = resolveDocOptions(form);
    const mappings = buildLabelMappings(submission, values, row, options);

    // Resolve the folder chain — `<parent>/<school>/<school year>` — and build
    // the file name. The year folder is what keeps a school's folder from
    // collecting every year's documents in one list.
    const school = submission.school_id ? await getSchool(submission.school_id) : null;
    const schoolName = school?.name ?? null;
    const schoolYear = schoolYearFor(submission.submitted_at, submission.school_year);
    const drive = google.drive({ version: "v3", auth: getAuth() });
    const formParentId = await resolveParentFolderId(submission.form_id);
    const schoolFolderId = await ensureSchoolFolder(drive, schoolName, formParentId);
    const parentId = await ensureSchoolYearFolder(drive, schoolYear, schoolFolderId);
    // Which letter this row gets (docs/plans/document-variants.md §4.3): a
    // variant matching the row's status, else the form's template, else global.
    //
    // ★ A row that has already produced a document keeps the template it used.
    // Regenerate must reproduce the same letter, not silently switch variants
    // because an admin re-pointed the mapping in the meantime (V5).
    const template =
      row.doc_template_id?.trim()
        ? { templateId: row.doc_template_id.trim(), source: "stored" as const }
        : await resolveTemplateForRow(submission.form_id, row.report_status, form?.doc_template_id ?? null);
    // Fail with something actionable rather than letting the empty id reach the
    // Drive API (see noTemplateMessage).
    if (!template.templateId.trim()) throw new Error(noTemplateMessage(form?.title, row.report_status));
    // The form's own naming template, or the built-in name when it has none
    // (docs/plans/document-naming.md §5.1, decision D2).
    const { name: baseName } = renderDocumentName(form?.doc_name_template ?? null, {
      studentName: labelValue(values, "student name"),
      // The halves, for a form that asks for them separately (the Gov School
      // form does, and has no combined field at all).
      firstName: labelValue(values, "first name"),
      lastName: labelValue(values, "last name"),
      status: row.report_status?.trim() || labelValue(values, "did student meet criteria?"),
      courseTitle: row.course_title?.trim() || labelValue(values, "next course in sequence"),
      schoolName: schoolName ?? "",
      submissionId: submission.public_id,
      formTitle: form?.title ?? "",
      schoolYear,
      submittedAt: submission.submitted_at ?? null,
      generatedAt: new Date(),
    });
    // A duplicate name would otherwise become Drive's silent `(1)`; we take the
    // `-2` suffix ourselves so the row can show the name that actually exists
    // (docs/plans/document-naming.md §9.1).
    const docName = await uniqueDocumentName(drive, baseName, parentId);

    const docId = await copyTemplate(docName, parentId, template.templateId);
    await replacePlaceholders(docId, mappings);
    // Record WHERE it landed, WHAT it is called and WHICH template made it, as
    // they are now (docs/plans/document-naming.md §4.1,
    // docs/plans/document-variants.md V4). The folder path is resolved from the
    // same parent/school the copy just used, so the stored path cannot describe a
    // folder this file is not in.
    const folderPath = await resolveFolderPath(drive, formParentId, schoolName, schoolYear);
    await markDocumentCompleted(dbId, docId, {
      folderPath,
      fileName: docName,
      // Only a variant is worth recording: it is the thing that can be re-pointed
      // later. The form/global fallbacks are the form's own configuration, so a
      // NULL here means "the default" and stays honest if that changes.
      templateId: template.source === "variant" || template.source === "stored" ? template.templateId : null,
    });

    // Admin Slack alert (not parents) — fire-and-forget. Best-effort; a Slack
    // failure never surfaces to the staff who triggered the generation.
    await sendSlackAlert(
      `📄 Document created for *${submission.public_id}*`,
      [
        { title: "Submission", value: submission.public_id, short: true },
        { title: "Form", value: form?.title ?? "—", short: true },
        { title: "School", value: schoolName ?? "—", short: true },
        { title: "File", value: docName, short: false },
      ],
      { fallback: `Document ${docName} created for ${submission.public_id}` }
    );
  } catch (err) {
    // A quota error that outlived the retries is still Google's raw text; say
    // what it means and what to do, so the row reads as "try again in a minute"
    // rather than as a mysterious failure.
    const message = isGoogleQuotaError(err)
      ? `Google rate limit reached (too many documents generated in a minute). Wait a minute, then retry. (${(err as Error).message})`
      : (err as Error).message;
    await markDocumentFailed(dbId, message);

    // Admin Slack alert on generation failure (fire-and-forget).
    const submission = await getSubmissionById(submissionId).catch(() => null);
    const form = submission ? await getForm(submission.form_id).catch(() => null) : null;
    await sendSlackAlert(
      `⚠️ Document generation failed for *${submission?.public_id ?? "?"}*`,
      [
        { title: "Submission", value: submission?.public_id ?? "?", short: true },
        { title: "Form", value: form?.title ?? "—", short: true },
        { title: "Error", value: message, short: false },
      ],
      { color: "danger", fallback: `Document generation failed (${message})` }
    );
  }
}

/**
 * Core orchestrator for ONE row: create/copy/fill the doc for that document row,
 * then record the outcome. Idempotent per row — a row that is already Completed
 * is left untouched, and a Pending/Failed row is (re)run from its own inputs.
 *
 * ★ Whether a re-run is ALLOWED is the caller's decision, not this function's:
 * the one-shot rule (staff generate once, admin may override — §16.2 R11) is
 * enforced by `canGenerateDocument` in the route. Keeping the policy out of here
 * means the admin override and the first generation run the same code.
 *
 * Errors are caught and written to the row as `Failed` rather than rethrown (the
 * HTTP response has already been sent).
 */
export async function generateDocument(dbId: number): Promise<void> {
  const row = await getDocumentRowForGeneration(dbId);
  if (!row) return;
  if (row.status === "Completed") return; // already done — nothing to do

  await markDocumentPending(dbId);
  await runGeneration(row.submission_id, dbId);
}

/**
 * Force a brand-new Google Doc from a row's current inputs, even when the row is
 * already Completed. This is the ADMIN OVERRIDE path (§16.2 R11): it copies the
 * template again and repoints the row at the new file, so the staff member sees
 * one document per row while an admin can replace a bad one.
 *
 * Returns the row, reset to Pending, so the caller can render it immediately.
 */
export async function regenerateDocument(dbId: number): Promise<Document | null> {
  const row = await getDocumentRowForGeneration(dbId);
  if (!row) return null;
  await markDocumentPending(dbId);
  // Fire-and-forget: the caller already has the Pending row to render.
  void runGeneration(row.submission_id, dbId).catch(() => undefined);
  return getDocumentRowForGeneration(dbId);
}

/** A submission answer as text, by field label (case-insensitive). */
function labelValue(values: SubmissionValueRow[], label: string): string {
  const wanted = label.toLowerCase();
  const hit = values.find((v) => v.field_label.trim().toLowerCase() === wanted);
  return hit ? toText(hit.value) : "";
}

/**
 * Make `name` unique within `parentId` by appending `-2`, `-3`, … (decision D4).
 *
 * ★ Drive does not fail on a duplicate — it silently appends ` (1)`, which is the
 * worst outcome: the file exists, the row points at the right id, and nothing
 * says the name changed. Taking the suffix ourselves means the row can store the
 * name that actually exists (docs/plans/document-naming.md §9.1).
 *
 * The existence check is a `files.list` on the exact name, so it costs one extra
 * call only when the first candidate is taken.
 */
async function uniqueDocumentName(
  drive: ReturnType<typeof google.drive>,
  name: string,
  parentId: string | null
): Promise<string> {
  if (!parentId) return name;
  for (let attempt = 1; attempt <= 50; attempt++) {
    const candidate = withDuplicateSuffix(name, attempt);
    const res = await drive.files.list({
      q: `'${parentId}' in parents and name = '${escapeDriveQuery(candidate)}' and trashed = false`,
      fields: "files(id)",
      supportsAllDrives: env.google.isSharedDrive,
      includeItemsFromAllDrives: env.google.isSharedDrive,
      spaces: "drive",
    });
    if ((res.data.files?.length ?? 0) === 0) return candidate;
  }
  // 50 collisions is not a name problem any more; let Drive disambiguate.
  return name;
}

/**
 * The real name of a Drive file, for a row generated before names were recorded
 * (docs/plans/document-naming.md §4.4).
 *
 * Cheap and safe: one `files.get` on an id we already hold, returning null on any
 * error so a Drive hiccup degrades the name to "not recorded" rather than
 * breaking the page.
 */
export async function getDriveFileName(documentId: string): Promise<string | null> {
  try {
    const drive = google.drive({ version: "v3", auth: getAuth() });
    const res = await drive.files.get({
      fileId: documentId,
      fields: "name",
      supportsAllDrives: env.google.isSharedDrive,
    });
    return res.data.name?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Export a Drive document to PDF and return the raw binary buffer. This is the
 * "snapshot" the app serves for inline preview (View PDF) and download. The
 * doc is owned by the app's OAuth account, so rendering it through the app —
 * rather than handing staff a shareable Drive link — is what lets anyone with
 * a valid account (who passed the row-level scope check in the route) view it
 * without needing a Google login or shared-drive membership.
 *
 * @param documentId The Drive file id stored in `documents.document_id`.
 * @returns The PDF bytes (Buffer, `application/pdf`).
 */
export async function getDocumentPdf(documentId: string): Promise<Buffer> {
  const drive = google.drive({ version: "v3", auth: getAuth() });
  const res = await drive.files.export({
    fileId: documentId,
    mimeType: "application/pdf",
  });
  // googleapis returns the binary body as `.data`. Depending on the installed
  // version it may be a Buffer, a Blob (with arrayBuffer()), or a Node Readable
  // stream. Handle all three so we always return a Buffer.
  const data = res.data as unknown;
  if (Buffer.isBuffer(data)) {
    return data;
  }
  // Blob (Node >=18 / browsers expose `arrayBuffer()`).
  if (data && typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function") {
    const buf = await (data as { arrayBuffer: () => Promise<ArrayBuffer> }).arrayBuffer();
    return Buffer.from(buf);
  }
  // Node / web Readable stream.
  if (data && typeof (data as { on?: unknown }).on === "function") {
    const chunks: Buffer[] = [];
    for await (const chunk of data as AsyncIterable<Buffer>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    return Buffer.concat(chunks);
  }
  if (typeof data === "string") {
    return Buffer.from(data, "binary");
  }
  throw new Error("Google Drive did not return PDF bytes");
}
