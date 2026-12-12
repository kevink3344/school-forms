// -----------------------------------------------------------------------------
// Configurable document file names (docs/plans/document-naming.md §5, §7.1).
//
// An admin composes a token template per form, e.g.
//   {Student Name}-{Status}-{Date}          ->  Amy Anderson-Met-2026-11-08
//
// ★ This module is deliberately pure: no DB, no Drive, no `env`. That is what
// lets the preview endpoint call it with sample data and get byte-identical
// output to the generator — a preview rendered by a second implementation is a
// preview that drifts from the truth.
//
// Decisions baked in (document-naming.md §9):
//   D2  NULL template = the built-in name, so an untouched form is unchanged.
//   D3  {Date} = the SUBMISSION date, not the generation date.
//   D4  duplicate suffix is `-2`, `-3`, … so it sorts next to the original.
// -----------------------------------------------------------------------------

/** The tokens a template may use. One list, read by the renderer and by the UI. */
export const DOC_NAME_TOKENS = [
  "Student Name",
  // ★ The two halves, for forms that never ask for a combined name. The Gov
  // School form has separate "First Name" / "Last Name" fields and no "Student
  // Name" at all, so `{Student Name}` rendered empty there and the file name
  // lost the person it is about. A form that DOES have a combined field still
  // works — `{First Name} {Last Name}` is simply not the only way to say it.
  "First Name",
  "Last Name",
  "Status",
  "Course Title",
  "Date",
  "Generated",
  "School",
  "Submission ID",
  "Form",
  "Year",
] as const;

export type DocNameToken = (typeof DOC_NAME_TOKENS)[number];

/** Everything a template can read. Built from data the generator already holds. */
export interface NameContext {
  studentName: string;
  /** The two halves, when the form answers them separately. Empty otherwise. */
  firstName?: string;
  lastName?: string;
  status: string;
  courseTitle: string;
  schoolName: string;
  submissionId: string;
  formTitle: string;
  schoolYear: string;
  /**
   * The SUBMISSION date (decision D3) — `submissions.submitted_at`, not "now".
   * `null` for a submission that has not been submitted yet; `{Date}` then
   * renders empty and the segment is dropped rather than printing "Invalid Date".
   */
  submittedAt: Date | null;
  /**
   * When the document is being generated. `{Generated}` renders from this; it is
   * the one token that describes the generation rather than the submission.
   * Omitted by callers that are only previewing a name — `{Generated}` then
   * renders empty, exactly like a missing `{Date}`.
   */
  generatedAt?: Date | null;
}

/** `YYYY-MM-DD` in UTC — the same clock `submitted_at` is stored in. */
export function formatNameDate(d: Date | null): string {
  return d ? d.toISOString().slice(0, 10) : "";
}

/**
 * The generation stamp: `MM.DD.YY h:MMAM`, e.g. `12.04.26 5:03PM`.
 *
 * ★ Local time, not UTC. `{Date}` is the submission date and is stored in UTC,
 * but this one answers "when was this file made" for a person reading a folder
 * listing, so it has to read as the clock on their wall. The server runs in the
 * school district's timezone.
 *
 * No space before AM/PM and no leading zero on the hour (5:03PM, not 05:03 PM),
 * which is the form the brief asked for. The space between date and time is the
 * only separator, so a template that puts this first reads as one stamp.
 */
export function formatGeneratedStamp(d: Date | null): string {
  if (!d) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours24 = d.getHours();
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  const meridiem = hours24 < 12 ? "AM" : "PM";
  return (
    `${pad(d.getMonth() + 1)}.${pad(d.getDate())}.${pad(d.getFullYear() % 100)} ` +
    `${hours12}:${pad(d.getMinutes())}${meridiem}`
  );
}

/**
 * The school year a document belongs to: `2026-2027`.
 *
 * `submissions.school_year` is stamped at submission time and is what the
 * folder is named after, so it is used when present. It is NULL on rows created
 * before that column existed, so the same Aug 1 – Jul 31 boundary the stamp uses
 * is applied to `submitted_at` as a fallback — a document filed under the wrong
 * year is worse than one filed under a computed year.
 */
export function schoolYearFor(submittedAt: Date | null, stored: string | null | undefined): string {
  const trimmed = stored?.trim();
  if (trimmed) return trimmed;
  if (!submittedAt) return "";
  const year = submittedAt.getUTCFullYear();
  const start = submittedAt.getUTCMonth() >= 7 ? year : year - 1;
  return `${start}-${start + 1}`;
}

/**
 * Strip characters Google Drive disallows in file names and collapse spaces.
 *
 * Lives here rather than in google/docs.ts so the preview can sanitize exactly
 * as the generator does without importing the Drive client.
 */
export function sanitizeFileName(name: string): string {
  return name
    .replace(/[/\\"<>:|?*]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenValue(token: DocNameToken, ctx: NameContext): string {
  switch (token) {
    case "Student Name":
      return ctx.studentName;
    case "First Name":
      return ctx.firstName ?? "";
    case "Last Name":
      return ctx.lastName ?? "";
    case "Status":
      return ctx.status;
    case "Course Title":
      return ctx.courseTitle;
    case "Date":
      return formatNameDate(ctx.submittedAt);
    case "Generated":
      return formatGeneratedStamp(ctx.generatedAt ?? null);
    case "School":
      return ctx.schoolName;
    case "Submission ID":
      return ctx.submissionId;
    case "Form":
      return ctx.formTitle;
    case "Year":
      return ctx.schoolYear;
  }
}

/**
 * The built-in name (decision D2): `<Submission ID>-<Student Name>-<Course
 * Title>-<Status>`, e.g. `CDM2-00001-Amy Anderson-Math I-Met`.
 *
 * Unchanged from the pre-template behaviour, so a NULL template is a true no-op.
 */
export function legacyDocumentName(ctx: NameContext): string {
  return [ctx.submissionId, ctx.studentName, ctx.courseTitle, ctx.status]
    .map((part) => sanitizeFileName(part))
    .filter(Boolean)
    .join("-");
}

/**
 * Render a template against a context.
 *
 * - Tokens are matched **case-insensitively** (`{student name}` works).
 * - Anything that is not a known token is left **literal** and reported in
 *   `unknown`, so the admin sees the mistake in the preview instead of finding
 *   `{Studnet Name}` in every file name later.
 * - An empty segment collapses: `{Student Name}-{Status}-{Date}` with no date
 *   yields `Amy Anderson-Met`, not `Amy Anderson-Met-`.
 */
export function renderDocumentName(
  template: string | null | undefined,
  ctx: NameContext
): { name: string; unknown: string[] } {
  if (!template?.trim()) return { name: legacyDocumentName(ctx), unknown: [] };

  const unknown: string[] = [];

  // Collapse separator runs left behind by an empty token, then tidy the ends.
  const collapse = (s: string) =>
    s
      .replace(/\s+/g, " ")
      .replace(/-{2,}/g, "-")
      .replace(/^[-\s]+|[-\s]+$/g, "");

  // ★ Sanitize the LITERAL text only. `sanitizeFileName` strips `:`, which is
  // right for a typed template but would turn the `{Generated}` stamp's
  // `5:03PM` into `503PM`. The colon is legal in a Drive file name, so each
  // token is swapped for an inert placeholder, the literals are cleaned exactly
  // as before, and the rendered values are put back afterwards.
  const values: string[] = [];
  const withPlaceholders = template.replace(/\{([^{}]+)\}/g, (whole, raw: string) => {
    const wanted = raw.trim().toLowerCase();
    const key = DOC_NAME_TOKENS.find((t) => t.toLowerCase() === wanted);
    if (!key) {
      unknown.push(raw.trim());
      return whole;
    }
    values.push(tokenValue(key, ctx));
    return `\u0000${values.length - 1}\u0000`;
  });
  const cleaned = sanitizeFileName(collapse(withPlaceholders));
  // Collapse AGAIN after the values are back: an empty token was a non-empty
  // placeholder during the first pass, so its separators survived it.
  //
  // The values are cleaned too, just with a narrower rule: Drive refuses `/`,
  // `\`, `"`, `<>|?*` in a name, so an answer containing one must not reach it
  // — but `:` is legal and is exactly what the `{Generated}` stamp is built
  // from, so it is the one character kept.
  const name = collapse(
    cleaned.replace(/\u0000(\d+)\u0000/g, (_whole, i: string) =>
      (values[Number(i)] ?? "").replace(/[/\\"<>|?*]/g, "")
    )
  );

  return { name, unknown };
}

/**
 * The `-2`, `-3` suffix for a name that is already taken (decision D4).
 *
 * `-2` rather than Drive's own ` (2)` because it **sorts next to the original**:
 * `…-2026-11-08`, `…-2026-11-08-2` stay adjacent in a folder listing, where
 * ` (2)` sorts after every other name.
 */
export function withDuplicateSuffix(name: string, attempt: number): string {
  return attempt <= 1 ? name : `${name}-${attempt}`;
}
