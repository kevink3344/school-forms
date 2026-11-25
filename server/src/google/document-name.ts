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
  "Status",
  "Course Title",
  "Date",
  "School",
  "Submission ID",
  "Form",
  "Year",
] as const;

export type DocNameToken = (typeof DOC_NAME_TOKENS)[number];

/** Everything a template can read. Built from data the generator already holds. */
export interface NameContext {
  studentName: string;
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
}

/** `YYYY-MM-DD` in UTC — the same clock `submitted_at` is stored in. */
export function formatNameDate(d: Date | null): string {
  return d ? d.toISOString().slice(0, 10) : "";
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
    case "Status":
      return ctx.status;
    case "Course Title":
      return ctx.courseTitle;
    case "Date":
      return formatNameDate(ctx.submittedAt);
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
  const filled = template.replace(/\{([^{}]+)\}/g, (whole, raw: string) => {
    const wanted = raw.trim().toLowerCase();
    const key = DOC_NAME_TOKENS.find((t) => t.toLowerCase() === wanted);
    if (!key) {
      unknown.push(raw.trim());
      return whole;
    }
    return tokenValue(key, ctx);
  });

  // Collapse separator runs left behind by an empty token, then tidy the ends.
  const collapsed = filled
    .replace(/\s+/g, " ")
    .replace(/-{2,}/g, "-")
    .replace(/^[-\s]+|[-\s]+$/g, "");

  return { name: sanitizeFileName(collapsed), unknown };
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
