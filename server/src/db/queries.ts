import { getClient, getDbKind } from "./pool.js";
import { getDialect } from "./dialect/index.js";
import { SCHOOL_FIELD_LABELS, schoolFieldPredicate, notArchived, archivedOnly } from "./dialect/shared.js";
import { planSubmissionFields, normalizeItemId, adhocRowsMatchingLabel, type IncomingAnswer } from "../webhook/field-mapping.js";
import { formatSubmissionPublicId, fieldAccessRoles, canSeeField, canUseAttachments, schoolYearForDate, messageAudienceRoles, COLLECTION_FIELD_TYPES, normalizeSchoolKey, resolveDocOptions, FIELD_CONDITION_OPS } from "./schema.js";
import type { FormVisibility, SchoolAlias, FieldCondition, FieldConditionOp } from "./schema.js";
import { findAliasedSchoolId, invalidateSchoolAliasCache } from "./school-alias-cache.js";
import { formVisibilityClause, type FormViewer } from "../access/formAccess.js";
import { listDocumentsBySubmission, recordDocumentPlacement } from "./documents.js";
import { listTestAssignments } from "./test-assignments.js";
import { TEST_ASSIGNED_ENABLED_KEY } from "../settings-roles.js";
import { listAttachmentsBySubmission, MAX_SUBMISSION_ATTACHMENTS } from "./attachments.js";
import { listLinksBySubmission } from "./links.js";
import { validateDriveFolder, resolveDocumentFolderPath, getDriveFileName } from "../google/docs.js";
import { schoolYearFor } from "../google/document-name.js";
import { documentsEnabledFor, documentCapabilitiesFor } from "../settings-roles.js";
import { env } from "../config/env.js";
import type {
  School,
  User,
  Form,
  FormField,
  FieldType,
  Submission,
  SubmissionValue,
  AdhocField,
  Role,
  RoleRow,
  Organization,
  ListDocumentRow,
  SubmissionAttachment,
  SubmissionLink,
  TestAssignment,
  SystemMessage,
  DocOption,
  FormDocumentTemplate,
} from "./schema.js";

// -----------------------------------------------------------------------------
// Generic query helper — the single seam every query in the app flows through.
//
// It is dialect-neutral by design: named `@param` placeholders in, row array
// out. driver/mssql.ts binds them through `mssql`; driver/libsql.ts binds them
// through libSQL (which also translates `dbo.` / `SYSUTCDATETIME()` and
// normalises SQLite's 0/1 back to booleans).
//
// The handful of statement shapes that genuinely differ between the two dialects
// (OUTPUT / MERGE / OFFSET-FETCH) are produced by `dialect()` below rather than
// being written inline here — see dialect/sqlserver.ts and dialect/turso.ts.
// -----------------------------------------------------------------------------
export async function execute<T = unknown>(
  query: string,
  params: Record<string, unknown> = {}
): Promise<T[]> {
  return getClient().query<T>(query, params);
}

/** The statement builders for the active dialect. */
function dialect() {
  return getDialect(getDbKind());
}

// -----------------------------------------------------------------------------
// Organizations
// -----------------------------------------------------------------------------
export async function listOrganizations(): Promise<Organization[]> {
  return execute<Organization>(
    "SELECT id, slug, name, description, doc_folder_id, active, created_at FROM dbo.organizations ORDER BY name"
  );
}

// Resolve an org by its URL slug (used for the public `/:slug` form routes).
export async function getOrganizationBySlug(slug: string): Promise<Organization | null> {
  const rows = await execute<Organization>(
    "SELECT id, slug, name, description, doc_folder_id, active, created_at FROM dbo.organizations WHERE slug = @slug",
    { slug }
  );
  return rows[0] ?? null;
}

export async function getOrganizationById(id: number): Promise<Organization | null> {
  const rows = await execute<Organization>(
    "SELECT id, slug, name, description, doc_folder_id, active, created_at FROM dbo.organizations WHERE id = @id",
    { id }
  );
  return rows[0] ?? null;
}

export async function createOrganization(
  name: string,
  slug: string,
  description: string | null,
  docFolderId: string | null,
  active: boolean
): Promise<Organization> {
  const rows = await execute<Organization>(
    dialect().insertReturning({
      table: "organizations",
      columns: ["slug", "name", "description", "doc_folder_id", "active"],
      returning: ["id", "slug", "name", "description", "doc_folder_id", "active", "created_at"],
      values: "@slug, @name, @description, @docFolderId, @active",
    }),
    { slug, name, description, docFolderId, active }
  );
  return rows[0];
}

// Partial update: only supplied fields are changed. Returns the updated org, or
// null if the id does not exist. Uses the read-first pattern (like updateUser).
export async function updateOrganization(
  id: number,
  data: {
    name?: string;
    slug?: string;
    description?: string | null;
    doc_folder_id?: string | null;
    active?: boolean;
  }
): Promise<Organization | null> {
  const existing = await getOrganizationById(id);
  if (!existing) return null;

  const name = data.name ?? existing.name;
  const slug = data.slug ?? existing.slug;
  // `description` is nullable: an explicitly-supplied null clears it, an absent
  // key leaves it unchanged. `??` would conflate null with "not provided", so
  // check presence explicitly.
  const description = Object.prototype.hasOwnProperty.call(data, "description")
    ? data.description
    : existing.description;
  // Same nullable/clear semantics as `description` for the Drive folder override.
  const docFolderId = Object.prototype.hasOwnProperty.call(data, "doc_folder_id")
    ? data.doc_folder_id
    : existing.doc_folder_id;
  const active = data.active ?? existing.active;

  const rows = await execute<Organization>(
    dialect().updateReturning({
      table: "organizations",
      set:
        "name = @name, slug = @slug, description = @description,\n" +
        "         doc_folder_id = @docFolderId, active = @active",
      where: "id = @id",
      returning: ["id", "slug", "name", "description", "doc_folder_id", "active", "created_at"],
    }),
    { id, name, slug, description, docFolderId, active }
  );
  return rows[0] ?? null;
}

// The organization that new self-registrations land in, and the default applied
// wherever an endpoint needs "the organization" without being told which one
// (e.g. the login page's stat panel and the test-account seeds).
//
// The slug comes from the DEFAULT_ORG_REGISTRATION environment variable and
// falls back to `academics` when blank or unset. Throwing when the slug does not
// resolve is intentional: a typo'd env var should fail loudly at registration
// rather than quietly file the account under the wrong organization.
export async function getDefaultOrganization(): Promise<Organization> {
  const slug = env.defaultOrgRegistration;
  const org = await getOrganizationBySlug(slug);
  if (!org) {
    throw new Error(
      `DEFAULT_ORG_REGISTRATION organization '${slug}' not found — create the organization or fix the env var`
    );
  }
  return org;
}

// -----------------------------------------------------------------------------
// Login stats (public counts for the login-page brand panel)
// -----------------------------------------------------------------------------
export interface LoginStats {
  users: number;
  schools: number;
  submissions: number;
}

// Org-wide counts for the login page's three stat boxes. Because the login page
// is pre-auth, the caller passes an organization_id so counts are scoped to that
// tenant (NOT the whole DB). Users & submissions carry `organization_id`
// directly and are scoped to the org. Schools are a GLOBAL shared directory with
// NO organization_id column (no school-org mapping table), so every school is
// counted regardless of org — that's the total directory size.
//
// Archived submissions are EXCLUDED: this box is a claim about the work the org
// is holding, and it is the first thing anyone sees — a number that only goes up
// because things were put away is a claim the data does not support. It is also
// the reason the archive feature had to touch this function at all; a stat box
// fed by a query nobody re-read is how "hidden from all views" quietly becomes
// "hidden from the views I remembered".
export async function getLoginStats(organizationId: number): Promise<LoginStats> {
  const rows = await execute<LoginStats>(
    `SELECT
       (SELECT COUNT(*) FROM dbo.users                WHERE organization_id = @orgId) AS users,
       (SELECT COUNT(*) FROM dbo.schools)                                              AS schools,
       (SELECT COUNT(*) FROM dbo.submissions          WHERE organization_id = @orgId
                                                        AND ${notArchived("dbo.submissions")}) AS submissions`,
    { orgId: organizationId }
  );
  return rows[0] ?? { users: 0, schools: 0, submissions: 0 };
}

// -----------------------------------------------------------------------------
// App settings (generic key/value store — public read, admin write)
// -----------------------------------------------------------------------------
interface SettingRow {
  key: string;
  value: string;
}

export async function getSetting(key: string): Promise<string | null> {
  const rows = await execute<SettingRow>(
    "SELECT [key], [value] FROM dbo.app_settings WHERE [key] = @key",
    { key }
  );
  return rows[0]?.value ?? null;
}

// Upsert a setting. SQL Server has no ON CONFLICT, so it uses MERGE; libSQL uses
// INSERT ... ON CONFLICT. Both shapes come from the active dialect. Returns the
// stored value (the string, normalized) so callers can echo it back.
export async function setSetting(key: string, value: string): Promise<string> {
  await execute(dialect().upsertSetting(), { key, value });
  return value;
}

// Minimal user rows for the select-mode login dropdown. Never returns a
// password hash — only the fields the dropdown label needs. Only active users in
// active organizations are listed (inactive orgs are excluded from sign-in), and
// only users an admin has opted in via "Show user on Test screen": the flag is
// OFF by default, so the test dropdown stays empty until it is deliberately
// populated rather than mirroring the real user list. That is a curation
// control, not a security boundary — `POST /api/auth/select` is passwordless and
// is intentionally left able to sign in a hidden user (docs/plans/login-mode.md).
export async function listUsersForSelect(organizationId?: number | null): Promise<
  { id: number; display_name: string; email: string; role: string }[]
> {
  const params: Record<string, unknown> = {};
  const where =
    organizationId !== undefined && organizationId !== null
      ? "WHERE u.organization_id = @organizationId AND u.active = 1 AND o.active = 1 AND u.show_on_test_screen = 1"
      : "WHERE u.active = 1 AND o.active = 1 AND u.show_on_test_screen = 1";
  if (organizationId !== undefined && organizationId !== null) params.organizationId = organizationId;
  return execute<{ id: number; display_name: string; email: string; role: string }>(
    `SELECT u.id, u.display_name, u.email, u.role
     FROM dbo.users u
     INNER JOIN dbo.organizations o ON o.id = u.organization_id
     ${where}
     ORDER BY u.display_name, u.email`,
    params
  );
}

// -----------------------------------------------------------------------------
// Schools
// -----------------------------------------------------------------------------
export async function listSchools(schoolId?: number | null): Promise<School[]> {
  if (schoolId !== undefined && schoolId !== null) {
    return execute<School>(
      "SELECT id, source_id, name, grade_level, calendar, district, created_at FROM dbo.schools WHERE id = @schoolId ORDER BY name",
      { schoolId }
    );
  }
  return execute<School>(
    "SELECT id, source_id, name, grade_level, calendar, district, created_at FROM dbo.schools ORDER BY name"
  );
}

export async function getSchool(id: number): Promise<School | null> {
  const rows = await execute<School>(
    "SELECT id, source_id, name, grade_level, calendar, district, created_at FROM dbo.schools WHERE id = @id",
    { id }
  );
  return rows[0] ?? null;
}

// Exact-name lookup, used to answer 409 before an insert/rename reaches the
// unique index on schools.name. The comparison lowercases both sides on purpose:
// SQL Server's default collation is already case-insensitive there, but libSQL's
// `=` is not, and this way both databases refuse the same duplicates. It mirrors
// the resolution site (resolveSubmissionSchoolId) rather than inventing a second
// notion of "the same school".
export async function getSchoolByName(name: string): Promise<School | null> {
  const rows = await execute<School>(
    "SELECT id, source_id, name, grade_level, calendar, district, created_at FROM dbo.schools WHERE LOWER(name) = LOWER(@name)",
    { name: name.trim() }
  );
  return rows[0] ?? null;
}

export async function createSchool(
  name: string,
  district: string | null,
  gradeLevel: string | null = null,
  calendar: string | null = null
): Promise<School> {
  const rows = await execute<School>(
    dialect().insertReturning({
      table: "schools",
      columns: ["name", "district", "grade_level", "calendar"],
      returning: ["id", "source_id", "name", "grade_level", "calendar", "district", "created_at"],
      values: "@name, @district, @gradeLevel, @calendar",
    }),
    { name, district, gradeLevel, calendar }
  );
  return rows[0];
}

// Partial update for the admin Schools drawer. Only the keys the caller actually
// supplied are written, which is what lets a rename leave the district feed's
// `district` value alone. Note `schools` has NO updated_at column — unlike
// updateReportView below, there is no timestamp to bump, so the SET list is
// exactly the supplied fields and an empty patch is a read rather than a write.
export async function updateSchool(
  id: number,
  patch: {
    name?: string;
    grade_level?: string | null;
    calendar?: string | null;
    district?: string | null;
  }
): Promise<School | null> {
  const sets: string[] = [];
  const p: Record<string, unknown> = { id };
  if (patch.name !== undefined) {
    sets.push("name = @name");
    p.name = patch.name;
  }
  if (patch.grade_level !== undefined) {
    sets.push("grade_level = @gradeLevel");
    p.gradeLevel = patch.grade_level;
  }
  if (patch.calendar !== undefined) {
    sets.push("calendar = @calendar");
    p.calendar = patch.calendar;
  }
  if (patch.district !== undefined) {
    sets.push("district = @district");
    p.district = patch.district;
  }
  if (sets.length === 0) return getSchool(id);

  const updated = await execute<School>(
    dialect().updateReturning({
      table: "schools",
      set: sets.join(", "),
      where: "id = @id",
      returning: ["id", "source_id", "name", "grade_level", "calendar", "district", "created_at"],
    }),
    p
  );
  return updated[0] ?? null;
}

// Paginated listing for the admin Schools page. Supports an optional search
// term (matched against name/district) and exact-match filters for grade level
// and calendar. The same WHERE clause is applied to both the count and the rows.
export async function listSchoolsPage(params: {
  page: number;
  pageSize: number;
  search?: string;
  gradeLevel?: string;
  calendar?: string;
}): Promise<{ rows: School[]; total: number }> {
  const { page, pageSize, search, gradeLevel, calendar } = params;
  const offset = (page - 1) * pageSize;

  const conditions: string[] = [];
  const filterParams: Record<string, unknown> = {};
  if (search) {
    conditions.push("(name LIKE @search OR district LIKE @search)");
    filterParams.search = `%${search}%`;
  }
  if (gradeLevel) {
    conditions.push("grade_level = @gradeLevel");
    filterParams.gradeLevel = gradeLevel;
  }
  if (calendar) {
    conditions.push("calendar = @calendar");
    filterParams.calendar = calendar;
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  const countRows = await execute<{ total: number }>(
    `SELECT COUNT(*) AS total FROM dbo.schools ${where}`,
    filterParams
  );
  const total = countRows[0]?.total ?? 0;
  const rows = await execute<School>(
    dialect().selectSchoolsPage({ where, orderBy: "name" }),
    { ...filterParams, offset, pageSize }
  );
  return { rows, total };
}

// Distinct grade-level and calendar values used to populate the filter dropdowns
// on the admin Schools page. Empty/null values are excluded.
export async function getSchoolFacets(): Promise<{
  gradeLevels: string[];
  calendars: string[];
}> {
  const gradeRows = await execute<{ value: string }>(
    `SELECT DISTINCT grade_level AS value FROM dbo.schools
     WHERE grade_level IS NOT NULL AND grade_level <> ''
     ORDER BY grade_level`
  );
  const calendarRows = await execute<{ value: string }>(
    `SELECT DISTINCT calendar AS value FROM dbo.schools
     WHERE calendar IS NOT NULL AND calendar <> ''
     ORDER BY calendar`
  );
  return {
    gradeLevels: gradeRows.map((r) => r.value),
    calendars: calendarRows.map((r) => r.value),
  };
}

// -----------------------------------------------------------------------------
// School name aliases (Settings → School Name Matching)
// docs/plans/school-name-reconciliation.md
//
// The app's school list is the single source of truth; a submitted spelling is
// only an input that maps TO an app school. A row in `dbo.school_name_aliases`
// is that mapping, made explicitly by an administrator. `findSchoolIdByName`
// consults it on the live intake path, so a mismatch resolved once never
// recurs. Nothing here guesses: there is no fuzzy or distance matching.
// -----------------------------------------------------------------------------

/** A submitted spelling that resolves to no school and has no alias/ignore yet. */
export interface UnmatchedSchoolName {
  /** The NORMALISED key (LOWER(TRIM(...))) — what `POST /aliases` sends back. */
  submitted_name: string;
  /** The spelling as first seen, for the panel to display. */
  display_name: string;
  /** How many active submissions carry this spelling. */
  count: number;
  first_seen: Date | string | null;
  last_seen: Date | string | null;
}

/** An alias row joined to the school it maps to and the admin who made it. */
export interface SchoolAliasRow extends SchoolAlias {
  school_name: string | null;
  created_by_name: string | null;
}

// Every alias row, for the "Existing matches" list under the worklist. Reads the
// database directly (not the cache) so the panel is never 30 s stale.
export async function listSchoolAliases(): Promise<SchoolAliasRow[]> {
  const rows = await execute<SchoolAliasRow>(
    `SELECT a.id, a.submitted_name, a.display_name, a.school_id, a.created_by, a.created_at,
            s.name AS school_name,
            u.display_name AS created_by_name
       FROM dbo.school_name_aliases a
       LEFT JOIN dbo.schools s ON s.id = a.school_id
       LEFT JOIN dbo.users u ON u.id = a.created_by
      ORDER BY a.display_name`
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    school_id: r.school_id === null || r.school_id === undefined ? null : Number(r.school_id),
    created_by: r.created_by === null || r.created_by === undefined ? null : Number(r.created_by),
  }));
}

// Create or update one alias. Idempotent: re-matching the same spelling to the
// same school is a no-op; re-matching to a different school updates the row.
// Invalidates the cache so intake honours the change on THIS instance at once.
export async function setSchoolAlias(input: {
  submitted_name: string;
  display_name: string;
  school_id: number | null;
  createdBy: number | null;
}): Promise<SchoolAlias> {
  const key = normalizeSchoolKey(input.submitted_name);
  const display = input.display_name.trim() || input.submitted_name.trim();
  const rows = await execute<SchoolAlias>(dialect().upsertSchoolAlias(), {
    submittedName: key,
    displayName: display.slice(0, 200),
    schoolId: input.school_id,
    createdBy: input.createdBy,
  });
  invalidateSchoolAliasCache();
  const row = rows[0];
  return {
    ...row,
    id: Number(row.id),
    school_id: row.school_id === null || row.school_id === undefined ? null : Number(row.school_id),
    created_by: row.created_by === null || row.created_by === undefined ? null : Number(row.created_by),
  };
}

// Remove a mapping. Reverts FUTURE routing only — rows a previous Match already
// re-filed keep their `school_id`, because the prior value is not recorded
// (docs/plans/school-name-reconciliation.md §4.7). Returns false when there was
// no such row, so the route can answer 404.
export async function deleteSchoolAlias(id: number): Promise<boolean> {
  const rows = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "school_name_aliases",
      where: "id = @id",
      returning: ["id"],
    }),
    { id }
  );
  invalidateSchoolAliasCache();
  return rows.length > 0;
}

// The worklist: distinct school spellings that submissions DECLARED but that
// resolve to no school and have no alias/ignore row. Grouped by the normalised
// key so two spellings differing only by case are one row. Archived submissions
// are excluded, so the count matches exactly what a Match would re-file.
export async function listUnmatchedSchoolNames(): Promise<UnmatchedSchoolName[]> {
  const candidates = await execute<{
    name_key: string;
    display_name: string;
    count: number | string;
    first_seen: unknown;
    last_seen: unknown;
  }>(
    `SELECT LOWER(LTRIM(RTRIM(declared_school_name))) AS name_key,
            MIN(declared_school_name) AS display_name,
            COUNT(*) AS count,
            MIN(submitted_at) AS first_seen,
            MAX(submitted_at) AS last_seen
       FROM dbo.submissions
      WHERE declared_school_name IS NOT NULL
        AND LTRIM(RTRIM(declared_school_name)) <> ''
        AND ${notArchived("submissions")}
      GROUP BY LOWER(LTRIM(RTRIM(declared_school_name)))`
  );
  if (candidates.length === 0) return [];

  const [schoolRows, aliasRows] = await Promise.all([
    execute<{ name_key: string }>("SELECT name AS name_key FROM dbo.schools"),
    execute<{ name_key: string }>("SELECT submitted_name AS name_key FROM dbo.school_name_aliases"),
  ]);
  const known = new Set(schoolRows.map((r) => normalizeSchoolKey(String(r.name_key))));
  const aliased = new Set(aliasRows.map((r) => normalizeSchoolKey(String(r.name_key))));

  const result: UnmatchedSchoolName[] = [];
  for (const c of candidates) {
    const key = normalizeSchoolKey(String(c.name_key));
    if (!key) continue;
    if (known.has(key) || aliased.has(key)) continue;
    result.push({
      submitted_name: key,
      display_name: String(c.display_name),
      count: Number(c.count),
      first_seen: (c.first_seen as Date | string | null) ?? null,
      last_seen: (c.last_seen as Date | string | null) ?? null,
    });
  }
  result.sort((a, b) => b.count - a.count || a.display_name.localeCompare(b.display_name));
  return result;
}

// Re-file every ACTIVE submission declaring `declaredName` onto `schoolId`.
//
// This is the access half of a Match: once `school_id` is the app school, the
// school's own users see the row in their queue and `canAccessSchool` lets them
// open it. Reuses the guarded UPDATE from backfill-school-id.ts: the `<>` guard
// makes it idempotent and safe against a row changed between read and write, and
// the returned-row count is the affected figure (libSQL reports 0 affected rows
// for an UPDATE ... RETURNING). Archived rows are skipped deliberately.
//
// ★ Two shapes of row carry the spelling, and both must move:
//   1. `declared_school_name` = the spelling (rows written after the column
//      existed, and the rows the worklist counts).
//   2. `declared_school_name IS NULL` but the submission's School ANSWER is the
//      spelling — rows written before the column existed, or whose declared
//      name was never recorded (CDM2-00324, which sat on the form's fallback
//      school while its answer named a real one). Without this arm a Match
//      reported "0 re-filed" for exactly the rows an admin was trying to fix.
// The second arm also fills in the missing declared name so the row joins the
// worklist's ledger and a later re-match finds it by name.
export async function relocateSubmissionsByDeclaredName(
  declaredName: string,
  schoolId: number
): Promise<number> {
  const key = normalizeSchoolKey(declaredName);
  if (!key) return 0;
  const rows = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "submissions",
      set:
        "school_id = @schoolId, " +
        "declared_school_name = COALESCE(declared_school_name, @declaredName), " +
        "updated_at = SYSUTCDATETIME()",
      where:
        "(" +
        "LOWER(LTRIM(RTRIM(declared_school_name))) = @key " +
        "OR (declared_school_name IS NULL AND EXISTS (" +
        "SELECT 1 FROM dbo.submission_values sv " +
        "JOIN dbo.form_fields ff ON ff.id = sv.field_id " +
        "WHERE sv.submission_id = dbo.submissions.id " +
        "AND LOWER(LTRIM(RTRIM(sv.value))) = @key " +
        "AND " + schoolFieldPredicate() +
        "))" +
        ") " +
        "AND (school_id IS NULL OR school_id <> @schoolId) " +
        `AND ${notArchived("submissions")}`,
      returning: ["id"],
    }),
    { schoolId, key, declaredName: declaredName.trim() }
  );
  return rows.length;
}

// Re-derive `school_id` for every ACTIVE submission whose School answer now
// resolves to a school different from the one stored. This is the repair for
// rows whose `school_id` was computed at intake before the school existed or
// before an alias was recorded (CDM2-00324: answer "Herbert Akins Middle
// School", stored school 1 "Sample School", declared name NULL).
//
// It is the in-app equivalent of `npm run backfill:school-id`, with two
// differences that make it safe to run from Settings:
//   - it resolves through the SAME lookup intake uses (`findSchoolIdByName`,
//     which consults the alias cache) — never a second, weaker matcher;
//   - it only touches rows the answer actually resolves for; an answer that
//     matches nothing ("Option 23", "") is left alone.
// It also fills `declared_school_name` where that is NULL, so a repaired row
// appears in the School Name Matching ledger and a later re-match finds it by
// name.
//
// Idempotent: a second run reports 0 changes.
export async function reconcileSubmissionSchools(): Promise<{
  scanned: number;
  updated: number;
  unresolved: number;
  changes: { public_id: string; from: number | null; to: number; to_name: string; declared: string }[];
}> {
  // Every active submission that carries a School answer at all. The RAW answer
  // is read (not `submissionSchoolNameSubquery`, which returns the RESOLVED
  // name): the sweep must backfill `declared_school_name` with the parent's
  // spelling — the key the alias ledger and worklist are built on — and resolve
  // it through the same lookup intake uses. Both engines agree on which field
  // counts and how it is trimmed via the shared `schoolFieldPredicate`.
  const rows = await execute<{
    id: number;
    public_id: string;
    school_id: number | null;
    declared: string | null;
  }>(
    `SELECT t.id, t.public_id, t.school_id, t.declared
       FROM (
         SELECT s.id, s.public_id, s.school_id,
                ${dialect().submissionSchoolAnswerSubquery()} AS declared
           FROM dbo.submissions s
          WHERE ${notArchived("s")}
       ) t
      WHERE t.declared IS NOT NULL
        AND LTRIM(RTRIM(t.declared)) <> ''`
  );

  // The school names, loaded once. Lowest id wins a duplicate name — the same
  // tie-break the display subquery and the resolver apply.
  const schoolRows = await execute<{ id: number; name: string }>(
    "SELECT id, name FROM dbo.schools ORDER BY id"
  );
  const byName = new Map<string, { id: number; name: string }>();
  for (const s of schoolRows) {
    const key = normalizeSchoolKey(String(s.name ?? ""));
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, { id: Number(s.id), name: String(s.name) });
  }

  let updated = 0;
  let unresolved = 0;
  const changes: { public_id: string; from: number | null; to: number; to_name: string; declared: string }[] = [];

  for (const r of rows) {
    const declared = String(r.declared ?? "").trim();
    const key = normalizeSchoolKey(declared);
    if (!key) continue;
    // Exact name first, then the admin-confirmed alias — the same order and the
    // same source `findSchoolIdByName` uses.
    let match = byName.get(key);
    if (!match) {
      const aliasedId = await findAliasedSchoolId(declared);
      if (aliasedId !== null) {
        const hit = schoolRows.find((s) => Number(s.id) === aliasedId);
        if (hit) match = { id: Number(hit.id), name: String(hit.name) };
      }
    }
    if (!match) {
      unresolved += 1;
      continue;
    }
    const current = r.school_id === null || r.school_id === undefined ? null : Number(r.school_id);
    if (current === match.id) continue;

    await execute(
      `UPDATE dbo.submissions
          SET school_id = @schoolId,
              declared_school_name = COALESCE(declared_school_name, @declaredName),
              updated_at = SYSUTCDATETIME()
        WHERE id = @id AND (school_id IS NULL OR school_id <> @schoolId)`,
      { id: Number(r.id), schoolId: match.id, declaredName: declared }
    );
    updated += 1;
    changes.push({
      public_id: r.public_id,
      from: current,
      to: match.id,
      to_name: match.name,
      declared,
    });
  }

  return { scanned: rows.length, updated, unresolved, changes };
}

// The alias (if any) that covers a declared school spelling, for the detail
// page's "Matched with <school> by <admin>" note. Returns null when the spelling
// has NO alias — so an exact-name match, a still-unmatched spelling, and an
// Ignore all produce no note (an exact match needs none: the answer already
// names the app school).
async function getSchoolAliasMatch(declaredName: string | null): Promise<SchoolMatchNote | null> {
  if (!declaredName) return null;
  const nameKey = normalizeSchoolKey(declaredName);
  if (!nameKey) return null;
  const rows = await execute<{
    school_id: number;
    school_name: string;
    matched_by_name: string | null;
  }>(
    `SELECT a.school_id, s.name AS school_name, u.display_name AS matched_by_name
       FROM dbo.school_name_aliases a
       JOIN dbo.schools s ON s.id = a.school_id
       LEFT JOIN dbo.users u ON u.id = a.created_by
      WHERE LOWER(a.submitted_name) = @nameKey
        AND a.school_id IS NOT NULL`,
    { nameKey }
  );
  const row = rows[0];
  if (!row) return null;
  return {
    declared_name: declaredName.trim(),
    school_id: Number(row.school_id),
    school_name: row.school_name,
    matched_by_name: row.matched_by_name ?? null,
  };
}

// Upsert a school from the imported feed, keyed on the stable source_id (FID).
export async function upsertSchoolFromSource(s: {
  sourceId: number;
  name: string;
  gradeLevel: string | null;
  calendar: string | null;
  district: string | null;
}): Promise<School> {
  const rows = await execute<School>(dialect().upsertSchoolFromSource(), {
    sourceId: s.sourceId,
    name: s.name,
    gradeLevel: s.gradeLevel,
    calendar: s.calendar,
    district: s.district,
  });
  return rows[0];
}

// -----------------------------------------------------------------------------
// School import: parse helpers (pure — no DB)
// -----------------------------------------------------------------------------
export function normalizeSchoolLabel(label: string): string {
  return label.replace(/\s+/g, "").toUpperCase();
}

export function featureToSchool(
  feature: Record<string, unknown>,
  columns: string[]
): { sourceId: number; name: string; gradeLevel: string | null; calendar: string | null; district: string | null } {
  // GeoJSON Feature: { id, geometry, properties: { ... } }
  const props = (feature?.properties ?? {}) as Record<string, unknown>;
  const get = (label: string): string | null => {
    const key = normalizeSchoolLabel(label);
    const v = props[key];
    if (v === undefined || v === null || String(v).trim() === "") return null;
    return String(v).trim();
  };
  // "Name" is the primary display name; fall back to NAME_SHORT.
  const name = get("Name") || get("NameShort") || `School ${feature.id ?? ""}`;
  return {
    sourceId: Number(feature.id ?? props["FID"] ?? 0),
    name,
    gradeLevel: get("GradeLevel") ?? get("Grade"),
    calendar: get("Calendar"),
    district: get("District"),
  };
}

// -----------------------------------------------------------------------------
// Users
// -----------------------------------------------------------------------------
// `ORDER BY id` is deliberate, not cosmetic. `UX_users_email` is one of the
// indexes the live database could not create (its key column reports as
// nvarchar(max)), so duplicate emails are possible there — and with no ORDER BY
// this picked an ARBITRARY row, which is how a real duplicate becomes a 409 that
// names no account and that nobody can explain. Deterministic lowest-id is the
// behaviour every caller here already assumed.
export async function getUserByEmail(email: string): Promise<User | null> {
  const rows = await execute<User>(
    `SELECT id, email, password_hash, role, school_id, organization_id, display_name, active, show_on_test_screen, must_change_password, created_at
     FROM dbo.users WHERE email = @email
     ORDER BY id`,
    { email }
  );
  return rows[0] ?? null;
}

export async function getUserById(id: number): Promise<User | null> {
  const rows = await execute<User>(
    `SELECT id, email, password_hash, role, school_id, organization_id, display_name, active, show_on_test_screen, must_change_password, created_at
     FROM dbo.users WHERE id = @id`,
    { id }
  );
  return rows[0] ?? null;
}

export async function createUser(
  email: string,
  passwordHash: string,
  role: string,
  schoolId: number | null,
  displayName: string,
  active = true,
  organizationId: number | null = null,
  // Defaults to OFF so a new account never appears on the test screen until an
  // admin opts it in — see `listUsersForSelect`.
  showOnTestScreen = false
): Promise<User> {
  const rows = await execute<User>(
    dialect().insertReturning({
      table: "users",
      columns: [
        "email",
        "password_hash",
        "role",
        "school_id",
        "display_name",
        "active",
        "organization_id",
        "show_on_test_screen",
      ],
      returning: [
        "id",
        "email",
        "password_hash",
        "role",
        "school_id",
        "organization_id",
        "display_name",
        "active",
        "show_on_test_screen",
        "must_change_password",
        "created_at",
      ],
      values:
        "@email, @passwordHash, @role, @schoolId, @displayName, @active, @organizationId, @showOnTestScreen",
    }),
    { email, passwordHash, role, schoolId, displayName, active, organizationId, showOnTestScreen }
  );
  return rows[0];
}

// A user row enriched with their school's display name (LEFT JOIN so admins with
// no school still appear). Used by the admin Settings → Users panel.
export interface AdminUserRow extends User {
  school_name: string | null;
  organization_name: string | null;
  organization_slug: string | null;
}

// Optional org filter. When provided, only users in that org are returned.
export async function listUsers(organizationId?: number | null): Promise<AdminUserRow[]> {
  const params: Record<string, unknown> = {};
  const where = organizationId !== undefined && organizationId !== null
    ? "WHERE u.organization_id = @organizationId"
    : "";
  if (where) params.organizationId = organizationId;
  return execute<AdminUserRow>(
    `SELECT u.id, u.email, u.password_hash, u.role, u.school_id, u.organization_id,
            u.display_name, u.active, u.show_on_test_screen, u.must_change_password,
            u.created_at,
            s.name AS school_name,
            o.name AS organization_name,
            o.slug AS organization_slug
     FROM dbo.users u
     LEFT JOIN dbo.schools s ON s.id = u.school_id
     LEFT JOIN dbo.organizations o ON o.id = u.organization_id
     ${where}
     ORDER BY u.role, u.display_name, u.email`,
    params
  );
}

export async function updateUser(
  id: number,
  data: {
    display_name?: string;
    email?: string;
    active?: boolean;
    school_id?: number | null;
    role?: string;
    organization_id?: number | null;
    show_on_test_screen?: boolean;
  }
): Promise<User | null> {
  const existing = await getUserById(id);
  if (!existing) return null;

  const displayName = data.display_name ?? existing.display_name;
  const email = data.email ?? existing.email;
  const active = data.active ?? existing.active;
  const schoolId = data.school_id === undefined ? existing.school_id : data.school_id;
  const role = data.role ?? existing.role;
  const organizationId = data.organization_id === undefined ? existing.organization_id : data.organization_id;
  const showOnTestScreen = data.show_on_test_screen ?? existing.show_on_test_screen;

  const rows = await execute<User>(
    dialect().updateReturning({
      table: "users",
      set:
        "display_name = @displayName, email = @email, active = @active,\n" +
        "         school_id = @schoolId, role = @role, organization_id = @organizationId,\n" +
        "         show_on_test_screen = @showOnTestScreen",
      where: "id = @id",
      returning: [
        "id",
        "email",
        "password_hash",
        "role",
        "school_id",
        "organization_id",
        "display_name",
        "active",
        "show_on_test_screen",
        "must_change_password",
        "created_at",
      ],
    }),
    { id, displayName, email, active, schoolId, role, organizationId, showOnTestScreen }
  );
  return rows[0] ?? null;
}

// Write a new password hash, and set the "must change on next use" flag in the
// same statement so the two can never disagree.
//
// Two callers with opposite intents — which is exactly why the flag is a
// parameter rather than something each caller fixes up afterwards:
//   • POST /api/auth/change-password  → false: the user chose this password, so
//     the account is clean again.
//   • POST /api/users/{id}/reset-password → true: an administrator has just
//     handled this account a temporary password and must not keep a working
//     credential for it.
//
// Kept deliberately separate from `updateUser`, whose SET list is explicit, so
// the generic admin user-edit path can never write `password_hash` (or clear the
// flag) as a side effect. Returns the updated row, so the caller can tell "no
// such user" (null) from "changed" and can hand the caller a fresh user object
// without a second SELECT.
export async function updateUserPassword(
  id: number,
  passwordHash: string,
  mustChangePassword = false
): Promise<User | null> {
  const rows = await execute<User>(
    dialect().updateReturning({
      table: "users",
      set: "password_hash = @passwordHash, must_change_password = @mustChangePassword",
      where: "id = @id",
      returning: [
        "id",
        "email",
        "password_hash",
        "role",
        "school_id",
        "organization_id",
        "display_name",
        "active",
        "show_on_test_screen",
        "must_change_password",
        "created_at",
      ],
    }),
    { id, passwordHash, mustChangePassword }
  );
  // Note: `rows` rather than `rowsAffected` — libSQL reports 0 affected rows for
  // an UPDATE that carries RETURNING.
  return rows[0] ?? null;
}

// -----------------------------------------------------------------------------
// Roles (the admin-managed catalog behind Settings → Roles)
//
// These back both the CRUD endpoints and the capability cache. `role_key` is the
// identity: it is what `users.role` points at through FK_users_role and what the
// four JSON stores (`form_fields.roles`, `system_messages.audience`,
// `menu_items`, `documents_link`) hold. It is therefore IMMUTABLE after create —
// see the note on `updateRole`.
// -----------------------------------------------------------------------------
const ROLE_COLUMNS =
  "id, role_key, label, description, badge, can_view, can_edit, can_export, " +
  "can_report, school_scoped, is_admin, built_in, created_at, updated_at";

export async function listRoles(): Promise<RoleRow[]> {
  return execute<RoleRow>(`SELECT ${ROLE_COLUMNS} FROM dbo.roles ORDER BY id`);
}

export async function getRoleByKey(roleKey: string): Promise<RoleRow | null> {
  const rows = await execute<RoleRow>(
    `SELECT ${ROLE_COLUMNS} FROM dbo.roles WHERE role_key = @roleKey`,
    { roleKey }
  );
  return rows[0] ?? null;
}

export interface CreateRoleInput {
  role_key: string;
  label: string;
  description: string | null;
  badge: string | null;
  can_view: boolean;
  can_edit: boolean;
  can_export: boolean;
  can_report: boolean;
  school_scoped: boolean;
  is_admin: boolean;
}

// `built_in` is never a parameter: only the boot seed can create a built-in, so
// an admin cannot mint a role that is then undeletable and un-editable.
export async function createRole(input: CreateRoleInput): Promise<RoleRow> {
  const rows = await execute<RoleRow>(
    dialect().insertReturning({
      table: "roles",
      columns: [
        "role_key",
        "label",
        "description",
        "badge",
        "can_view",
        "can_edit",
        "can_export",
        "can_report",
        "school_scoped",
        "is_admin",
        "built_in",
      ],
      returning: ROLE_COLUMNS.split(", "),
      values:
        "@roleKey, @label, @description, @badge, @canView, @canEdit, @canExport, " +
        "@canReport, @schoolScoped, @isAdmin, 0",
    }),
    {
      roleKey: input.role_key,
      label: input.label,
      description: input.description,
      badge: input.badge,
      canView: input.can_view,
      canEdit: input.can_edit,
      canExport: input.can_export,
      canReport: input.can_report,
      schoolScoped: input.school_scoped,
      isAdmin: input.is_admin,
    }
  );
  return rows[0];
}

// The editable surface of a role.
//
// ⚠️ `role_key` is NOT here, and that is the whole point. Renaming a key would
// orphan every reference to it in one silent step: `users.role` would fail the
// FK, but the four JSON stores have no constraint at all, so every field-access
// list, message audience and menu entry naming the old key would simply stop
// matching — access narrows with no error. An admin who wants a different key
// creates a new role and reassigns, which is visible work.
//
// `built_in` is not here either: whether a role may be deleted is not a property
// an admin edits.
export interface UpdateRoleInput {
  label?: string;
  description?: string | null;
  badge?: string | null;
  can_view?: boolean;
  can_edit?: boolean;
  can_export?: boolean;
  can_report?: boolean;
  school_scoped?: boolean;
  is_admin?: boolean;
}

// Apply a partial update. The SET clause is built from the keys the caller
// actually supplied, so a PATCH of one checkbox cannot blank the others.
//
// The row is read first for two reasons: (a) the caller needs a discriminable
// `null` for "no such role", and (b) a caller that sends no editable field at
// all must be told so rather than issuing an empty UPDATE.
export async function updateRole(
  roleKey: string,
  data: UpdateRoleInput
): Promise<RoleRow | null> {
  const existing = await getRoleByKey(roleKey);
  if (!existing) return null;

  const set: string[] = [];
  const params: Record<string, unknown> = { roleKey: existing.role_key };
  const put = (column: string, param: string, value: unknown): void => {
    set.push(`${column} = @${param}`);
    params[param] = value;
  };

  if (data.label !== undefined) put("label", "label", data.label);
  if (data.description !== undefined) put("description", "description", data.description);
  if (data.badge !== undefined) put("badge", "badge", data.badge);
  if (data.can_view !== undefined) put("can_view", "canView", data.can_view);
  if (data.can_edit !== undefined) put("can_edit", "canEdit", data.can_edit);
  if (data.can_export !== undefined) put("can_export", "canExport", data.can_export);
  if (data.can_report !== undefined) put("can_report", "canReport", data.can_report);
  if (data.school_scoped !== undefined) put("school_scoped", "schoolScoped", data.school_scoped);
  if (data.is_admin !== undefined) put("is_admin", "isAdmin", data.is_admin);

  if (set.length === 0) return existing;

  // `updated_at` is set explicitly rather than left to a trigger: SQL Server
  // declares a DEFAULT for it, and a DEFAULT does not fire on UPDATE.
  set.push("updated_at = SYSUTCDATETIME()");

  const rows = await execute<RoleRow>(
    dialect().updateReturning({
      table: "roles",
      set: set.join(", "),
      // Matched on the STORED spelling, not the caller's — role_key is
      // COLLATE NOCASE on libSQL and case-sensitive on SQL Server, so comparing
      // the caller's casing would work on one dialect and miss on the other.
      where: "role_key = @roleKey",
      returning: ROLE_COLUMNS.split(", "),
    }),
    params
  );
  return rows[0] ?? null;
}

// Delete a role.
//
// ⚠️ TWO guards, and neither is redundant:
//   * `built_in` is refused here. The FK alone cannot cover this case: an
//     installation whose only admin has been reassigned would let `admin` be
//     deleted, and nothing could then grant it back.
//   * `built_in = 0` is written into the WHERE clause rather than checked
//     separately, so the guard cannot be lost by a caller that forgets to read
//     the row first — a delete of a built-in simply matches nothing and returns
//     null, which the route reports as "not deletable".
//
// The FK on `users.role` is what refuses a delete of an ASSIGNED role; SQL Server
// raises error 547, which the route maps to a 409. That is the only automatic
// protection — the four JSON stores are censused by `roleUsage` in the route.
export async function deleteRole(roleKey: string): Promise<RoleRow | null> {
  const rows = await execute<RoleRow>(
    dialect().deleteReturning({
      table: "roles",
      where: "role_key = @roleKey AND built_in = 0",
      returning: ROLE_COLUMNS.split(", "),
    }),
    { roleKey }
  );
  return rows[0] ?? null;
}

// Where a role is referenced. Counted, not just detected, because "in use" without
// a number is unactionable — the admin cannot tell a stale experiment from 40
// live accounts.
export interface RoleUsage {
  users: number;
  form_fields: number;
  system_messages: number;
  menu_items: number;
  documents_link: number;
  // Staff Attachments (docs/plans/staff-attachments.md). Both are JSON role
  // arrays with no foreign key, so both must be censused or deleting a role and
  // recreating it "to fix a label" would silently restore a grant an admin had
  // taken away.
  form_attachments: number;
  attachments_roles: number;
}

/** Total references, i.e. whether the role may be deleted at all. */
export function roleUsageTotal(usage: RoleUsage): number {
  return (
    usage.users +
    usage.form_fields +
    usage.system_messages +
    usage.menu_items +
    usage.documents_link +
    usage.form_attachments +
    usage.attachments_roles
  );
}

/**
 * Count every reference to a role key across all five stores.
 *
 * ★ This exists because the FK only covers ONE of the five. `users.role` is
 * constrained, but `form_fields.roles`, `system_messages.audience`, `menu_items`
 * and `documents_link` hold arbitrary JSON arrays with no constraint at all — so
 * deleting a role and recreating it "to fix a label" silently restores every
 * grant that had been taken away, because each of those stores still names the
 * key. The census is what makes that resurrection visible BEFORE the delete.
 *
 * The two JSON-heavy tables are censused in SQL with the same `%"key"%` LIKE the
 * message audience query uses (see `audienceLikePattern`), so the pattern is
 * defined in exactly one place. Both guard `IS NOT NULL`, because a NULL means
 * UNRESTRICTED rather than "names this role" — counting NULLs would refuse every
 * delete.
 *
 * The two app_settings rows are censused by raw JSON membership rather than
 * through `parseMenuItems` / `parseDocumentRoles`. That is deliberate: the
 * question is "does this stored value name the role", and a parser's
 * normalisation (which is about what the value MEANS to a reader) is the wrong
 * instrument. It also keeps this module from importing the routes layer.
 */
export async function roleUsage(roleKey: string): Promise<RoleUsage> {
  const pattern = audienceLikePattern(roleKey);
  const params = { pattern };
  const countOf = (rows: { n: unknown }[], store: string): number => {
    // ★ Throws rather than defaulting to 0. A `COUNT(*)` always returns exactly one
    // row, so a missing row means the query shape changed — and this number is the
    // gate on a DELETE. `Number(rows[0]?.n ?? 0)` would answer "nothing references
    // this role", which is the one wrong answer that permits the delete the census
    // exists to refuse. Fail loudly; the route's catch turns it into a 500.
    if (rows.length === 0) throw new Error(`role usage census returned no row for ${store}`);
    const n = Number(rows[0].n);
    if (!Number.isFinite(n)) throw new Error(`role usage census returned a non-numeric count for ${store}`);
    return n;
  };

  const userRows = await execute<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM dbo.users WHERE role = @roleKey`,
    { roleKey }
  );
  const fieldRows = await execute<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM dbo.form_fields
      WHERE roles IS NOT NULL AND roles LIKE @pattern ESCAPE '\\'`,
    params
  );
  const messageRows = await execute<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM dbo.system_messages
      WHERE audience IS NOT NULL AND audience LIKE @pattern ESCAPE '\\'`,
    params
  );

  const menuRaw = await getSetting("menu_items");
  const documentsRaw = await getSetting("documents_link");
  const attachmentsRolesRaw = await getSetting("attachments_roles");

  // Staff Attachments — the per-form role list. Same JSON-array-in-a-column
  // shape as `form_fields.roles`, so it uses the same LIKE census.
  const attachmentRows = await execute<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM dbo.forms
      WHERE attachments_roles IS NOT NULL AND attachments_roles LIKE @pattern ESCAPE '\\'`,
    params
  );

  return {
    users: countOf(userRows, "users.role"),
    form_fields: countOf(fieldRows, "form_fields.roles"),
    system_messages: countOf(messageRows, "system_messages.audience"),
    menu_items: countJsonReferences(menuRaw, roleKey, "object"),
    documents_link: countJsonReferences(documentsRaw, roleKey, "array"),
    form_attachments: countOf(attachmentRows, "forms.attachments_roles"),
    attachments_roles: countJsonReferences(attachmentsRolesRaw, roleKey, "array"),
  };
}

/**
 * Whether a stored JSON blob names a role key. Returns 0 or 1 — these are single
 * settings rows, not tables, so "how many" is either "this row names it" or not.
 *
 * `shape` is the container the key can appear under: `documents_link` is a flat
 * array of role keys; `menu_items` is an object whose VALUES are arrays. A blob
 * that does not parse, or has the wrong shape, counts as 0 — an unreadable value
 * cannot be evidence that a role is referenced, and the route reports the two
 * settings' counts separately so a 0 here is legible rather than ambiguous.
 */
function countJsonReferences(
  raw: string | null | undefined,
  roleKey: string,
  shape: "array" | "object"
): number {
  if (raw === null || raw === undefined || raw.trim() === "") return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  const mentions = (v: unknown): boolean =>
    Array.isArray(v) && v.some((r) => typeof r === "string" && r === roleKey);

  if (shape === "array") return mentions(parsed) ? 1 : 0;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return 0;
  return Object.values(parsed as Record<string, unknown>).some(mentions) ? 1 : 0;
}

// -----------------------------------------------------------------------------
// Forms
// -----------------------------------------------------------------------------
export interface FormWithFields extends Form {
  fields: FormField[];
  /** Template variants (docs/plans/document-variants.md §4.1), in designer order. */
  document_templates: FormDocumentTemplate[];
}

// Optional school + org filters. When provided, forms are narrowed to that org
// (and optionally a single school). Omit both to return all forms (admin).
export async function listForms(
  schoolId?: number | null,
  organizationId?: number | null,
  // The viewer, so the private-form rule is applied HERE — the one place every
  // picker reads from (docs/plans/public-private-forms.md §7.2). Omitted means
  // "unrestricted", which is what the admin management surfaces want.
  viewer?: FormViewer | null
): Promise<Form[]> {
  const params: Record<string, unknown> = {};
  const clauses: string[] = [];
  if (organizationId !== undefined && organizationId !== null) {
    clauses.push("f.organization_id = @organizationId");
    params.organizationId = organizationId;
  }
  if (schoolId !== undefined && schoolId !== null) {
    clauses.push("f.school_id = @schoolId");
    params.schoolId = schoolId;
  }
  // ★ AND-ed onto the org filter, never substituted for it. A grant must never be
  // able to WIDEN a query — that is the hazard that leaks another tenant's rows.
  if (viewer) {
    const vis = formVisibilityClause(viewer, "f");
    clauses.push(vis.sql);
    Object.assign(params, vis.params);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  // ⚠ `submission_count` counts EVERY submission including archived ones, and
  // that is deliberate — do not add `AND s.archived_at IS NULL` here.
  //
  // It is not a view count: the Forms list renders it beside a Delete button, and
  // the delete guard (`countSubmissionsForForm`) refuses when a form has ANY
  // submission history because `submissions.form_id` CASCADES. A form whose
  // submissions have all been archived therefore still cannot be deleted — so a
  // count that dropped them would put a Delete button in front of the user, read
  // as 0, and then fail with "This form has submissions". The two counts must
  // agree with each other, which is why they use the same rule.
  return execute<Form>(
    `SELECT f.id, f.title, f.description, f.school_id, f.designer_id, f.organization_id,
            f.status, f.pre_archive_status, f.view_columns, f.code, f.submission_seq,
            f.doc_folder_id, f.doc_name_template, f.google_form_url, f.visibility, f.link_field_ids,
            f.attachments_enabled, f.attachments_roles,
            f.doc_template_id, f.doc_options,
            f.created_at, f.updated_at,
            (SELECT COUNT(*) FROM dbo.submissions s WHERE s.form_id = f.id) AS submission_count
     FROM dbo.forms f ${where} ORDER BY f.updated_at DESC`,
    params
  ).then(parseFormRowList);
}

// Count the submissions attached to a form. Used to guard form deletion: a form
// with any submission history must NOT be deleted, because submissions.form_id
// cascades on delete and would silently destroy submission data.
//
// ARCHIVED SUBMISSIONS COUNT. Archiving is a view-level hiding, not a deletion —
// the row is still here and the FK still cascades — so excluding them would let
// the guard wave through a delete that then destroys exactly the history the user
// put away for safe keeping. Must match `listForms`'s `submission_count`, which
// feeds the same Delete button.
//
// PERMANENTLY DELETED SUBMISSIONS DO NOT COUNT, and they must not: `deleteSubmission`
// removes the row outright, so the FK that makes a form undeletable is gone with
// it. A form whose submissions have all been archived AND then permanently
// deleted therefore becomes deletable again, which is the correct reading of the
// guard ("do not destroy history that exists") rather than a loophole in it. That
// falls out of computing the count live — nothing here needed changing for it.
export async function countSubmissionsForForm(formId: number): Promise<number> {
  const rows = await execute<{ n: number }>(
    `SELECT COUNT(*) AS n FROM dbo.submissions WHERE form_id = @formId`,
    { formId }
  );
  return rows[0]?.n ?? 0;
}

// Delete a form (org-scoped). Returns true when a row was deleted, false when no
// matching form existed (or it belonged to another organization). Callers MUST
// verify the form has zero submissions first — see countSubmissionsForForm.
//
// ★ The access rows go FIRST, and explicitly. Neither table has a foreign key to
// `forms` (deliberately — see docs/plans/public-private-forms.md §5.2), so
// nothing cascades: without these two deletes a deleted form would leave orphan
// grants and a history naming a form that no longer exists. Children before the
// parent, in one transaction, so a failure leaves the form intact rather than
// half-deleted.
export async function deleteForm(id: number, organizationId?: number | null): Promise<boolean> {
  const clauses: string[] = ["id = @id"];
  const params: Record<string, unknown> = { id };
  if (organizationId !== undefined && organizationId !== null) {
    clauses.push("organization_id = @organizationId");
    params.organizationId = organizationId;
  }
  return getClient().transaction(async (tx) => {
    // Scoped to the same org as the delete, so a caller cannot remove another
    // tenant's access rows by passing a foreign form id.
    const owned = await tx.query<{ id: number }>(
      `SELECT id FROM dbo.forms WHERE ${clauses.join(" AND ")}`,
      params
    );
    if (owned.length === 0) return false;

    await tx.query(`DELETE FROM dbo.form_access_events WHERE form_id = @id`, { id });
    await tx.query(`DELETE FROM dbo.form_access WHERE form_id = @id`, { id });
    const deleted = await tx.query<{ id: number }>(
      dialect().deleteReturning({
        table: "forms",
        where: clauses.join(" AND "),
        returning: ["id"],
      }),
      params
    );
    return deleted.length > 0;
  });
}

// Fetch a form that belongs to the provided organization (used for org-scoped
// public routes and admin actions). Returns null when the form exists but does
// NOT belong to that org, preventing cross-org leakage.
export async function getForm(id: number, organizationId?: number | null): Promise<Form | null> {
  const clauses: string[] = ["id = @id"];
  const params: Record<string, unknown> = { id };
  if (organizationId !== undefined && organizationId !== null) {
    clauses.push("organization_id = @organizationId");
    params.organizationId = organizationId;
  }
  const rows = await execute<Form>(
    `SELECT id, title, description, school_id, designer_id, organization_id, status,
            pre_archive_status, view_columns, code, submission_seq, doc_folder_id,
            doc_name_template,
            google_form_url, visibility, link_field_ids,
            attachments_enabled, attachments_roles,
            doc_template_id, doc_options,
            created_at, updated_at
     FROM dbo.forms WHERE ${clauses.join(" AND ")}`,
    params
  );
  return rows[0] ? parseFormRow(rows[0]) : null;
}

// Archive a form (org-scoped): retire it without destroying anything.
//
// Archiving is the non-destructive alternative to deleting a form that has
// submission history. It records the status the form held at this moment in
// `pre_archive_status` and then flips `status` to 'archived', in ONE statement
// so the two can never disagree. `WHERE status <> 'archived'` makes the call
// idempotent: archiving an already-archived form leaves `pre_archive_status`
// pointing at the original status instead of overwriting it with 'archived'
// (which would make Restore land on 'archived' and appear to do nothing).
//
// Returns true when a row was updated, false when no such form existed in the
// org or it was already archived.
export async function archiveForm(id: number, organizationId?: number | null): Promise<boolean> {
  const clauses: string[] = ["id = @id", "status <> 'archived'"];
  const params: Record<string, unknown> = { id };
  if (organizationId !== undefined && organizationId !== null) {
    clauses.push("organization_id = @organizationId");
    params.organizationId = organizationId;
  }
  const updated = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "forms",
      set: "pre_archive_status = status, status = 'archived', updated_at = SYSUTCDATETIME()",
      where: clauses.join(" AND "),
      returning: ["id"],
    }),
    params
  );
  return updated.length > 0;
}

// Restore an archived form (org-scoped) to the status it held before archiving.
//
// `COALESCE(pre_archive_status, 'draft')` is the safety net for legacy rows that
// were archived before this column existed: they have no remembered status, so
// they come back as a draft — never accidentally published to parents. The
// marker is cleared in the same statement so a later archive records afresh.
//
// Returns true when a row was updated, false when no such form existed in the
// org or it was not archived.
export async function restoreForm(id: number, organizationId?: number | null): Promise<boolean> {
  const clauses: string[] = ["id = @id", "status = 'archived'"];
  const params: Record<string, unknown> = { id };
  if (organizationId !== undefined && organizationId !== null) {
    clauses.push("organization_id = @organizationId");
    params.organizationId = organizationId;
  }
  const updated = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "forms",
      set: "status = COALESCE(pre_archive_status, 'draft'), pre_archive_status = NULL, updated_at = SYSUTCDATETIME()",
      where: clauses.join(" AND "),
      returning: ["id"],
    }),
    params
  );
  return updated.length > 0;
}

export async function listFormFields(formId: number): Promise<FormField[]> {
  const rows = await execute<FormField>(
    `SELECT id, form_id, label, type, options, required, staff_only, sort_order, placeholder, roles, source_item_id
     FROM dbo.form_fields WHERE form_id = @formId ORDER BY sort_order`,
    { formId }
  );
  // `options` is stored as a JSON string (NVARCHAR) but the API contract exposes
  // an array. Parse it back so every consumer (admin designer, parent submit,
  // public form) receives `string[] | null` and can safely call .join()/.map().
  return rows.map((f) => ({
    ...f,
    options: parseFormFieldOptions(f.options),
    roles: parseFormFieldRoles(f.roles),
  }));
}

// Parse the stored JSON-string roles into an array. Accepts a JSON string or an
// already-array value (defensive). Returns null for empty / invalid / non-array
// payloads so callers fall back to the default (all roles) for staff-only fields.
export function parseFormFieldRoles(raw: string[] | string | null | undefined): string[] | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string") return null;
  if (raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

// Parse the stored JSON-string options into an array. Accepts a JSON string or
// an already-array value (the runtime DB returns a string, but the FormField type
// declares an array). Returns null for empty, invalid, or non-array payloads so
// callers never crash on a malformed value.
function parseFormFieldOptions(raw: string[] | string | null | undefined): string[] | null {
  if (raw == null) return null;
  // Already an array (defensive against callers that pass a typed-array value).
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

// Parse `forms.link_field_ids` — the answers that make up the submission-grid
// link text (docs/plans/submission-link-label.md).
//
// Returns `number[] | null` with the ORDER preserved: the array is the display
// order, so sorting or de-duplicating here would silently reorder an admin's
// choice. Non-numeric / non-positive entries are dropped rather than coerced,
// because a `0` or `"abc"` can never match a `form_fields.id` and would only
// reach the SQL as a pointless predicate. An empty result means "not
// configured", the same as NULL.
export function parseLinkFieldIds(raw: number[] | string | null | undefined): number[] | null {
  if (raw == null) return null;
  let list: unknown[] | null = null;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === "string") {
    if (raw.trim() === "") return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      list = Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  if (!list) return null;
  const ids: number[] = [];
  for (const value of list) {
    const id = Number(value);
    if (Number.isInteger(id) && id > 0) ids.push(id);
  }
  return ids.length > 0 ? ids : null;
}

/** Apply the `link_field_ids` parse to one form row. */
function parseFormRow<
  T extends {
    link_field_ids?: number[] | string | null;
    attachments_roles?: string[] | string | null;
    doc_options?: DocOption[] | string | null;
  }
>(row: T): T {
  return {
    ...row,
    link_field_ids: parseLinkFieldIds(row.link_field_ids),
    // Same JSON-array contract as `form_fields.roles`; `parseFormFieldRoles`
    // keeps the three states distinct (null = unrestricted, [] = nobody).
    attachments_roles: parseFormFieldRoles(row.attachments_roles),
    // NULL means "not configured" and is kept as NULL rather than expanded to
    // DEFAULT_DOC_OPTIONS: the resolver does that at the point of use, so the
    // designer can still tell "never configured" from "configured to the
    // default" (docs/plans/per-form-document-options.md D9).
    doc_options: parseDocOptions(row.doc_options),
  };
}

/**
 * Parse the stored `doc_options` JSON. A malformed value becomes NULL — which
 * resolves to the defaults — rather than throwing: a hand-edited row must not
 * stop a document being generated. The write path validates with Zod.
 */
export function parseDocOptions(raw: DocOption[] | string | null | undefined): DocOption[] | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as DocOption[]) : null;
  } catch {
    return null;
  }
}

/** Apply the `link_field_ids` parse to every form row. */
function parseFormRowList<
  T extends {
    link_field_ids?: number[] | string | null;
    attachments_roles?: string[] | string | null;
    doc_options?: DocOption[] | string | null;
  }
>(rows: T[]): T[] {
  return rows.map(parseFormRow);
}

/**
 * Serialise `link_field_ids` for storage.
 *
 * An empty selection is stored as NULL rather than `'[]'`: both mean "not
 * configured", and NULL is the value every form that predates the column has —
 * one representation keeps the SQL's "unset" test honest.
 */
function serializeLinkFieldIds(ids: number[] | null | undefined): string | null {
  if (!ids || ids.length === 0) return null;
  return JSON.stringify(ids.map(Number).filter((id) => Number.isInteger(id) && id > 0));
}

// Deserialize a stored submission value for the API. Collections (checkbox /
// google_doc / any array-valued field type) are persisted via JSON.stringify on
// write, so parse the JSON string back into an array on read; otherwise return the
// value unchanged. NULL is passed through so callers treat empty exactly as "not
// set".
//
// ★ The membership test is `COLLECTION_FIELD_TYPES` from schema.ts, NOT an inline
// literal, and the distinction is load-bearing: the field TYPE is what decides
// whether the stored string is decoded. A collection-shaped type missing from that
// set is served as raw text and rendered with its brackets — which is precisely
// what a google_doc answer looked like before it was listed there. Keeping the set
// in one place is what lets a test assert every type is either in it or
// deliberately excluded.
function parseSubmissionValue(
  value: string | number | boolean | string[] | null,
  fieldType: string
): string | number | boolean | string[] | null {
  if (value == null) return null;
  if (Array.isArray(value)) return value.map(String); // already an array
  if (!COLLECTION_FIELD_TYPES.has(fieldType) || typeof value !== "string") return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : value;
  } catch {
    // Not valid JSON (e.g. legacy data or a plain value stored for the field) —
    // return the raw string so callers still surface it rather than dropping it.
    // A google_doc short-answer question lands here: the bare Drive id is not
    // valid JSON, so it is returned as the single-id string it is.
    return value;
  }
}

export async function getFormWithFields(id: number, organizationId?: number | null): Promise<FormWithFields | null> {
  const form = await getForm(id, organizationId);
  if (!form) return null;
  const fields = await listFormFields(id);
  // The designer edits the variants alongside the form, so they travel with it
  // (docs/plans/document-variants.md §4.1).
  return { ...form, fields, document_templates: await listFormDocumentTemplates(id) };
}

// Every form that has a prefix, with the id it belongs to. Two callers need the
// same fact for different reasons: `generateFormCode` picks a collision-free
// code from it, and `PUT /api/forms/:id` uses it to reject a duplicate prefix an
// admin typed. The unique index (`UX_forms_code`, filtered to non-null) enforces
// this too, but a raw index violation surfaces as a 500 whose message names an
// index rather than the problem.
export async function listFormCodes(): Promise<{ id: number; code: string }[]> {
  return execute<{ id: number; code: string }>(
    "SELECT id, code FROM dbo.forms WHERE code IS NOT NULL"
  );
}

// Derive a short, globally-unique form code from a title (e.g. "Child Development
// Monitor" => "CDM", "IEP" => "IEP"). This is the DEFAULT only: it runs when a
// form is created, and an admin can replace the result in the designer's Form
// Details card (an explicit prefix arrives through `updateForm`). Uppercase,
// strip non-alphanumeric, truncate to 8 chars, then append a numeric suffix on
// collision (CDM, CDM2, CDM3, ...) to preserve the global-unique invariant
// enforced by UX_forms_code.
export async function generateFormCode(title: string): Promise<string> {
  const base =
    title.trim().toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8) || "FORM";
  const taken = new Set((await listFormCodes()).map((r) => r.code.toUpperCase()));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}${n}`)) n += 1;
  return `${base}${n}`;
}

export async function createForm(
  {
    title,
    description,
    schoolId,
    designerId,
    organizationId,
    docFolderId,
    googleFormUrl,
    visibility,
    linkFieldIds,
    attachmentsEnabled,
    attachmentsRoles,
  }: {
    title: string;
    description: string | null;
    schoolId: number | null;
    designerId: number | null;
    organizationId: number;
    docFolderId: string | null;
    googleFormUrl: string | null;
    // A form may be created already private. That is allowed and grants NOBODY:
    // there is no account that "currently sees it", because it did not exist a
    // moment ago (docs/plans/public-private-forms.md §6.4).
    visibility?: FormVisibility;
    // Answers that make up the submission-grid link text, in display order.
    // Omitted -> NULL, which is the "not configured" state and keeps the legacy
    // first-non-staff-answer behaviour.
    linkFieldIds?: number[] | null;
    // Staff Attachments (docs/plans/staff-attachments.md). Omitted -> OFF and
    // unrestricted, which is what every form created before the feature has.
    attachmentsEnabled?: boolean;
    attachmentsRoles?: string[] | null;
  },
  fields: {
    label: string;
    type: string;
    options?: string[] | null;
    required?: boolean;
    staff_only?: boolean;
    sort_order?: number;
    placeholder?: string | null;
    roles?: string[] | null;
  }[]
): Promise<FormWithFields> {
  // Derive a short, globally-unique form code from the title. The code prefixes
  // submission ids (`CDM-1001`); it is intentionally not editable.
  const code = await generateFormCode(title);
  // Insert form
  const forms = await execute<Form>(
    dialect().insertReturning({
      table: "forms",
      columns: [
        "title",
        "description",
        "school_id",
        "designer_id",
        "organization_id",
        "status",
        "code",
        "submission_seq",
        "doc_folder_id",
        "google_form_url",
        "visibility",
        "link_field_ids",
        "attachments_enabled",
        "attachments_roles",
      ],
      returning: [
        "id",
        "title",
        "description",
        "school_id",
        "designer_id",
        "organization_id",
        "status",
        "code",
        "submission_seq",
        "doc_folder_id",
        "google_form_url",
        "visibility",
        "link_field_ids",
        "attachments_enabled",
        "attachments_roles",
        "created_at",
        "updated_at",
      ],
      values:
        "@title, @description, @schoolId, @designerId, @organizationId, 'draft', @code, 0, @docFolderId, @googleFormUrl, @visibility, @linkFieldIds, @attachmentsEnabled, @attachmentsRoles",
    }),
    { title, description, schoolId: schoolId ?? null, designerId: designerId ?? null, organizationId, code, docFolderId: docFolderId ?? null, googleFormUrl: googleFormUrl ?? null, visibility: visibility ?? "public", linkFieldIds: serializeLinkFieldIds(linkFieldIds), attachmentsEnabled: attachmentsEnabled ?? false, attachmentsRoles: attachmentsRoles ? JSON.stringify(attachmentsRoles) : null }
  );
  const form = forms[0];
  for (const f of fields) {
    await execute(
      `INSERT INTO dbo.form_fields (form_id, label, type, options, required, staff_only, sort_order, placeholder, roles)
       VALUES (@formId, @label, @type, @options, @required, @staffOnly, @sortOrder, @placeholder, @roles)`,
      {
        formId: form.id,
        label: f.label,
        type: f.type,
        options: f.options ? JSON.stringify(f.options) : null,
        required: f.required ?? false,
        staffOnly: f.staff_only ?? false,
        sortOrder: f.sort_order ?? 0,
        placeholder: f.placeholder ?? null,
        // An explicit [] ("no role may access") is stored as '[]' and must not
        // collapse to NULL, which would mean "unset -> all roles".
        roles: f.roles ? JSON.stringify(f.roles) : null,
      }
    );
  }
  return getFormWithFields(form.id) as Promise<FormWithFields>;
}

export async function updateForm(
  formId: number,
  data: {
    title?: string;
    description?: string | null;
    status?: string;
    code?: string;
    doc_folder_id?: string | null;
    // Configurable document file name (docs/plans/document-naming.md §6.1).
    // `null` restores the built-in name; absent leaves it unchanged.
    doc_name_template?: string | null;
    google_form_url?: string | null;
    link_field_ids?: number[] | null;
    attachments_enabled?: boolean;
    attachments_roles?: string[] | null;
    // Per-form document setup (docs/plans/per-form-document-options.md).
    // `null` clears back to the global template / default options; absent leaves
    // it unchanged.
    doc_template_id?: string | null;
    doc_options?: DocOption[] | null;
    // Whole-list replacement (docs/plans/document-variants.md). `null` clears
    // every variant; absent leaves them alone.
    document_templates?: { label: string; template_id: string; statuses: string[] }[] | null;
    fields?: {
      id?: number;
      label: string;
      type: string;
      options?: string[] | null;
      required?: boolean;
      staff_only?: boolean;
      sort_order?: number;
      placeholder?: string | null;
      roles?: string[] | null;
    }[];
  }
): Promise<FormWithFields | null> {
  const existing = await getForm(formId);
  if (!existing) return null;

  const title = data.title ?? existing.title;
  const description = data.description === undefined ? existing.description : data.description;
  const status = data.status ?? existing.status;
  // Invariant: `pre_archive_status` is only meaningful while a form is archived.
  // `updateForm` is the other writer of `status`, so an edit that moves a form
  // out of 'archived' must clear the marker — otherwise a stale value would
  // survive and a later Archive/Restore pair would restore the wrong status.
  // (The form designer never sends `status`, so in practice this preserves it.)
  const preArchiveStatus = status === "archived" ? existing.pre_archive_status : null;
  // The submission-id prefix. `??` would be wrong here for the same reason it is
  // wrong for `doc_folder_id` below — but the rule is the opposite one: an absent
  // key AND a blank value both leave the stored prefix untouched, so only a real
  // value writes. Blank arrives as `undefined` from `updateFormSchema`, which
  // sanitizes the field to A-Z/0-9 and maps "nothing left" to undefined.
  //
  // Changing this re-prefixes only FUTURE ids: `createSubmission` mints each
  // `public_id` from the form's code at the moment it allocates a sequence, so
  // ids already issued keep the prefix they were issued with. Rewriting them
  // would invalidate every link, Drive document name and Slack alert that quotes
  // one, which is why nothing here touches `submissions`.
  const code = data.code === undefined ? existing.code : data.code;
  // `doc_folder_id` is nullable: an explicitly-supplied null clears it, an absent
  // key leaves it unchanged. `??` would conflate null with "not provided", so
  // check presence explicitly.
  const docFolderId = Object.prototype.hasOwnProperty.call(data, "doc_folder_id")
    ? data.doc_folder_id
    : existing.doc_folder_id;
  // The document name template follows the same null-vs-absent rule: an explicit
  // `null` restores the built-in name (decision D2), an absent key leaves the
  // admin's template alone. A blank string is treated as null — clearing the box
  // and saving is the obvious way to say "back to the default".
  const docNameTemplate = Object.prototype.hasOwnProperty.call(data, "doc_name_template")
    ? data.doc_name_template?.trim() || null
    : existing.doc_name_template;
  // Same null-vs-absent handling for the Google Form URL.
  const googleFormUrl = Object.prototype.hasOwnProperty.call(data, "google_form_url")
    ? data.google_form_url
    : existing.google_form_url;
  // Same null-vs-absent handling: an explicit `null` (or an empty array) clears
  // the configuration and returns the form to the legacy label; an absent key
  // leaves whatever the admin chose before.
  const linkFieldIds = Object.prototype.hasOwnProperty.call(data, "link_field_ids")
    ? data.link_field_ids
    : existing.link_field_ids;
  // Staff Attachments (docs/plans/staff-attachments.md).
  //
  // The boolean follows the plain `??` rule: an absent key leaves the switch as
  // it was, and `false` is a real value that must survive (so `??` — not `||`).
  const attachmentsEnabled = data.attachments_enabled ?? existing.attachments_enabled;
  // The role list uses the null-vs-absent rule, like `doc_folder_id`: an explicit
  // `null` means UNRESTRICTED and must be written, an absent key leaves whatever
  // the admin chose. `??` would conflate the two and silently re-grant everyone.
  //
  // ★ Turning the switch OFF deliberately does NOT clear this. The two controls
  // answer different questions ("whether" and "who"), and clearing the list here
  // would make switching the feature back on grant it to every role instead of
  // restoring the admin's earlier choice.
  const attachmentsRoles = Object.prototype.hasOwnProperty.call(data, "attachments_roles")
    ? data.attachments_roles
    : existing.attachments_roles;
  // Per-form document setup. Same null-vs-absent rule as `doc_folder_id`: an
  // explicit `null` clears the column (back to the global template / default
  // options), an absent key leaves the admin's configuration alone.
  const docTemplateId = Object.prototype.hasOwnProperty.call(data, "doc_template_id")
    ? data.doc_template_id?.trim() || null
    : existing.doc_template_id;
  const docOptions = Object.prototype.hasOwnProperty.call(data, "doc_options")
    ? data.doc_options
    : existing.doc_options;

  await execute(
    `UPDATE dbo.forms SET title=@title, description=@description, status=@status,
            pre_archive_status=@preArchiveStatus, code=@code,
            doc_folder_id=@docFolderId, google_form_url=@googleFormUrl,
            doc_name_template=@docNameTemplate,
            link_field_ids=@linkFieldIds,
            attachments_enabled=@attachmentsEnabled,
            attachments_roles=@attachmentsRoles,
            doc_template_id=@docTemplateId,
            doc_options=@docOptions,
            updated_at=SYSUTCDATETIME() WHERE id=@id`,
    {
      id: formId,
      title,
      description,
      status,
      preArchiveStatus,
      code,
      docFolderId: docFolderId ?? null,
      docNameTemplate: docNameTemplate ?? null,
      googleFormUrl: googleFormUrl ?? null,
      linkFieldIds: serializeLinkFieldIds(linkFieldIds),
      attachmentsEnabled,
      // An explicit [] ("granted to nobody") is stored as '[]' and must not
      // collapse to NULL, which would mean "unrestricted".
      attachmentsRoles: attachmentsRoles ? JSON.stringify(attachmentsRoles) : null,
      docTemplateId: docTemplateId ?? null,
      // NULL means "not configured" — kept distinct from a stored default list so
      // the designer can tell the two apart (D9).
      docOptions: docOptions ? JSON.stringify(docOptions) : null,
    }
  );

  if (data.fields) {
    await reconcileFormFields(formId, data.fields);
  }
  if (Object.prototype.hasOwnProperty.call(data, "document_templates")) {
    await replaceFormDocumentTemplates(formId, data.document_templates ?? []);
  }

  return getFormWithFields(formId);
}

// -----------------------------------------------------------------------------
// Document template variants (docs/plans/document-variants.md §4.1)
// -----------------------------------------------------------------------------

/**
 * Replace a form's template variants with `rows`, in the order given.
 *
 * Replace rather than diff: the list is small (2–3), it is edited as a whole in
 * the designer, and a diff would have to invent an identity for rows the admin
 * can reorder and relabel freely. `sort_order` is the array index, so the
 * designer's order is the resolution order.
 *
 * A form with no variants keeps working: resolution falls back to the form's
 * single template, then the global one.
 */
export async function replaceFormDocumentTemplates(
  formId: number,
  rows: { label: string; template_id: string; statuses: string[] }[]
): Promise<void> {
  await execute(`DELETE FROM dbo.form_document_templates WHERE form_id = @formId`, { formId });
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    await execute(
      `INSERT INTO dbo.form_document_templates (form_id, label, template_id, statuses, sort_order)
       VALUES (@formId, @label, @templateId, @statuses, @sortOrder)`,
      {
        formId,
        label: r.label,
        templateId: r.template_id,
        statuses: JSON.stringify(r.statuses),
        sortOrder: i,
      }
    );
  }
}

/** A form's template variants, in designer order. */
export async function listFormDocumentTemplates(formId: number): Promise<FormDocumentTemplate[]> {
  const rows = await execute<FormDocumentTemplate & { statuses: string | string[] }>(
    `SELECT id, form_id, label, template_id, statuses, sort_order, created_at, updated_at
       FROM dbo.form_document_templates
      WHERE form_id = @formId
      ORDER BY sort_order, id`,
    { formId }
  );
  return rows.map((r) => ({ ...r, statuses: parseStringArray(r.statuses) }));
}

/** Parse a JSON string array; a malformed value becomes [] rather than throwing. */
function parseStringArray(raw: string[] | string | null | undefined): string[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

// Replace the form's fields in place. Existing fields (matched by id) are updated,
// new fields (no id / id=0) are inserted, and removed fields are deleted — but only
// if they have no submission values, since submission_values.field_id has an
// ON DELETE NO ACTION foreign key. This keeps edits to draft forms safe while not
// crashing on forms that already collected responses.
async function reconcileFormFields(
  formId: number,
  fields: {
    id?: number;
    label: string;
    type: string;
    options?: string[] | null;
    required?: boolean;
    staff_only?: boolean;
    sort_order?: number;
    placeholder?: string | null;
    roles?: string[] | null;
  }[]
): Promise<void> {
  const existingRows = await execute<FormField>(
    `SELECT id FROM dbo.form_fields WHERE form_id = @formId`,
    { formId }
  );
  const existingIds = new Set(existingRows.map((r) => Number(r.id)));
  const incomingIds = new Set<number>();

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const sortOrder = f.sort_order ?? i;
    const options = f.options && f.options.length ? JSON.stringify(f.options) : null;
    // Preserve [] as '[]' (explicit "no access") rather than NULL ("unset").
    const roles = f.roles ? JSON.stringify(f.roles) : null;
    // ★ `Number(f.id)`, and note that BOTH sides must be numbers. `form_fields.id`
    // arrives as TEXT (the driver returns numeric columns as strings — see
    // `routes/users.ts` for the measurement) while `f.id` reaches here already
    // coerced to a NUMBER by `fieldSchema`. `Set.has` compares with SameValueZero,
    // so a Set holding "37" can never match 37: EVERY field took the INSERT branch
    // and the delete loop below then treated every existing field as removed —
    // renumbering the whole form (which breaks the persisted `field_N` view and
    // report keys) or, where submission values blocked the delete, leaving every
    // column duplicated.
    //
    // This was unreachable while `z.number()` rejected the request before it got
    // here, so the two fixes have to land together: repairing the validation alone
    // would have traded a 400 for silent duplication. Same trap as
    // `resolveSubmissionSchoolId` — do not "simplify" it back to `has(f.id)`.
    const fieldId = Number(f.id);
    if (Number.isInteger(fieldId) && fieldId > 0 && existingIds.has(fieldId)) {
      incomingIds.add(fieldId);
      await execute(
        `UPDATE dbo.form_fields
         SET label=@label, type=@type, options=@options, required=@required,
             staff_only=@staffOnly, sort_order=@sortOrder, placeholder=@placeholder, roles=@roles
         WHERE id=@id AND form_id=@formId`,
        {
          id: fieldId,
          formId,
          label: f.label,
          type: f.type,
          options,
          required: f.required ?? false,
          staffOnly: f.staff_only ?? false,
          sortOrder,
          placeholder: f.placeholder ?? null,
          roles,
        }
      );
    } else {
      await execute(
        `INSERT INTO dbo.form_fields (form_id, label, type, options, required, staff_only, sort_order, placeholder, roles)
         VALUES (@formId, @label, @type, @options, @required, @staffOnly, @sortOrder, @placeholder, @roles)`,
        {
          formId,
          label: f.label,
          type: f.type,
          options,
          required: f.required ?? false,
          staffOnly: f.staff_only ?? false,
          sortOrder,
          placeholder: f.placeholder ?? null,
          roles,
        }
      );
    }
  }

  // Delete removed fields only when they have no submission values (FK NO ACTION).
  for (const id of existingIds) {
    if (!incomingIds.has(id)) {
      await execute(
        `DELETE FROM dbo.form_fields
         WHERE id=@id AND form_id=@formId
           AND NOT EXISTS (SELECT 1 FROM dbo.submission_values sv WHERE sv.field_id = dbo.form_fields.id)`,
        { id, formId }
      );
    }
  }
}

// -----------------------------------------------------------------------------
// Submissions
// -----------------------------------------------------------------------------
export interface SubmissionRow extends Submission {
  form_name: string;
  // The submitting school's display name (LEFT JOIN so a NULL school_id still
  // renders a row). Used in the grid first column as "Student / School".
  school_name: string | null;
  // The first non-staff-only field value (conventionally the Student Name), used
  // to render a clickable name in the staff queue. Falls back to a placeholder.
  student_name: string | null;
  // The TEXT of the grid's link to this submission
  // (docs/plans/submission-link-label.md): the form's configured answers joined
  // with a space, or — when the form has no `link_field_ids` — the same first
  // non-staff-only answer as `student_name`. NULL means "every configured answer
  // is blank", which the grid renders as "None".
  //
  // ★ Only the grid reads this. The detail page, Documents list and Slack alert
  // deliberately keep using `student_name`, which is a "who is this" label for a
  // page header rather than a row identifier.
  link_label: string | null;
  // 1 when the submission has at least one GENERATED DOCUMENT, 0 when it has
  // none (docs/plans/document-naming.md §15). The grid draws a small marker
  // beside the name for it.
  //
  // ★ Changed 2026-11-17: this used to mean "has an attachment or a link". It
  // now means "a document has been generated", and counts only rows that have
  // actually produced a file — a `Pending` row is a request, not a document.
  //
  // ★ A driver numeric, so it arrives as a NUMBER on SQL Server and may arrive as
  // a STRING on libSQL. `listSubmissions` normalises it to a real boolean before
  // returning, so every consumer compares a boolean and no caller has to remember
  // which engine it is talking to.
  has_document: boolean;
  // The school name the submission's own answers declared — the parent's
  // spelling, recorded at intake (docs/plans/school-name-reconciliation.md). NULL
  // when the form has no school question, or on a row written before the column
  // existed / was backfilled. Only selected by queries that ask for it.
  declared_school_name?: string | null;
  // Display name of the staff member who last saved the staff-only fields.
  staff_fields_updated_by_name: string | null;
  // Display name of whoever archived this submission. Only meaningful when
  // `archived_at` is set, and only present on rows returned by a query that
  // asked for it (the archived list view).
  archived_by_name?: string | null;
}

export interface SubmissionValueRow extends SubmissionValue {
  field_label: string;
  field_type: string;
  staff_only: boolean;
  options: string[] | null;
}

// The detail page's attribution note for a school answer an admin matched
// (docs/plans/school-name-reconciliation.md §17). Present ONLY when the
// submission's declared school spelling was matched to an app school through an
// admin-authored alias — an EXACT-name resolution needs no note, because the
// answer already IS the app school's name. Never sent to a parent viewer.
export interface SchoolMatchNote {
  /** The parent's spelling, as submitted. */
  declared_name: string;
  /** The app school the spelling was matched to. */
  school_id: number;
  school_name: string;
  /** Display name of the admin who made the match (NULL for a seeded row). */
  matched_by_name: string | null;
}

export interface SubmissionDetail extends SubmissionRow {
  values: SubmissionValueRow[];
  // Staff-only fields added ad-hoc to this submission (not part of the fixed form).
  adhocFields: AdhocFieldRow[];
  // The form's own staff-only field definitions — these are always shown on the
  // detail page so staff can fill them in one by one (even before a value exists).
  staffOnlyFields: FormField[];
  // The form's non-staff-only field definitions — always shown so unanswered
  // optional fields (e.g. "Course choice #3 (optional)") still render and are
  // editable, even when no submission_values row exists yet.
  parentFields: FormField[];
  // Generated Google documents for this submission (detail-card audit line).
  documents: ListDocumentRow[];
  // Test Assigned (docs/plans/test-assigned.md §6). One row per (Course Title,
  // Assigned) pair. Empty for a parent viewer, and empty when the Settings switch
  // is off — the rows are KEPT, just not shown (decision D8).
  test_assignments: TestAssignment[];
  // Whether the Test Assigned feature is switched on in Settings. The card renders
  // from this server verdict rather than re-reading the setting in the browser.
  test_assignments_enabled: boolean;
  // (`documents_link`). The Generate Document panel renders from THIS verdict
  // rather than re-deriving the rule in the client — it is the same setting the
  // /api/documents routes enforce (docs/plans/google-doc.md §16.6).
  documents_enabled: boolean;
  // Where this submission's documents are saved, for the Generate Document
  // card's "Saved to:" line (docs/plans/document-naming.md §4.2a). Resolved from
  // the FORM's folder plus this submission's school, i.e. what a newly generated
  // document will use. Null when no folder is configured or for a parent.
  document_folder_path: string | null;
  // The viewer's own capabilities (docs/plans/google-doc.md §17): which of
  // `view` / `generate` / `overwrite` the `documents_link` setting grants their
  // role. The card draws its controls from this, so a View-only role never sees a
  // button the server would refuse.
  document_capabilities: ("view" | "generate" | "overwrite")[];
  // What the Generate Document panel asks for on THIS form
  // (docs/plans/per-form-document-options.md). Always a usable list — an
  // unconfigured form resolves to DEFAULT_DOC_OPTIONS — so the card never has to
  // know about the fallback.
  document_options: DocOption[];
  // The form's template variants, in designer order (docs/plans/document-variants.md).
  // Empty for a form that uses a single template. Sent so the card can label the
  // variant a generated row used without a second request.
  document_templates: FormDocumentTemplate[];
  // Files staff attached to this submission (docs/plans/staff-attachments.md).
  // Empty for a parent viewer — the bytes live in Drive and are internal.
  attachments: SubmissionAttachment[];
  // Links staff added to this submission (docs/plans/staff-attachments.md §3.6).
  // Rendered BELOW the attachments on the same card. Empty for a parent viewer.
  links: SubmissionLink[];
  // The form's "Enable Staff Attachments" switch, sent separately from
  // `attachments_can_upload` so an admin can be shown a read-only "turned off"
  // card without the client re-deriving the rule.
  attachments_enabled: boolean;
  // Whether THIS viewer may upload right now: resolves the switch + role list +
  // the folder's reachability + the 10-file cap, server-side, so the client
  // cannot disagree with the API about who may upload.
  attachments_can_upload: boolean;
  // Whether the form's Drive folder is reachable. FALSE hides the card: a card
  // that can never upload reads as broken rather than as misconfigured.
  attachments_folder_valid: boolean;
  // "Matched with <school> by <admin>" — see SchoolMatchNote. NULL for a parent
  // viewer, and for any submission whose declared spelling had no alias.
  school_match: SchoolMatchNote | null;
}

// A submission can be filtered by org, school, form, workflow status, date
// range, and a free-text term. Shared by `listSubmissions` (the rows) and
// `submissionArchiveCounts` (how many are hidden behind the current filter), so
// the two can never disagree about which rows a filter selects — the count is
// what the UI says out loud ("N archived hidden"), which makes a divergence a
// visible lie rather than a private one.
export interface SubmissionListFilters {
  organizationId?: number | null;
  schoolId?: number | null;
  formId?: number | null;
  status?: string | null;
  from?: string | null;
  to?: string | null;
  // Free-text row filter (Reports and the Submissions grid). Matches the
  // submission's public id, the school name, or an answer value. Applied in SQL
  // so the preview grid and every export format see exactly the same rows
  // (WYSIWYG export).
  q?: string | null;
  // The form field the search is narrowed to, or null for "any field". Only
  // meaningful with `q`; it is what lets staff search "NC Math" against Course
  // choice #1 alone instead of every answer on the row.
  qFieldId?: number | null;
  // One exact answer value a row must hold in `answerFieldId` — the dashboard's
  // "Course Choice #1" dropdown. An exact match rather than a LIKE: the options
  // come from the answers themselves, so "NC Math" must not also select
  // "NC Math 2". Null / omitted means "no narrowing".
  answerValue?: string | null;
  // The field `answerValue` is matched against. Authorized by the route against
  // the caller's visible columns before it gets here, the same way `qFieldId` is.
  answerFieldId?: number | null;
  // "All forms": the same exact-answer filter, with one field id PER form, so a
  // row is matched against its OWN form's column. The field id is per form, so a
  // single `answerFieldId` under "All forms" names a column most rows do not
  // have and the filter silently matches nothing. Authorized per form by the
  // route, exactly as `answerFieldId` is.
  answerFieldIdByForm?: Record<number, number> | null;
  // The viewer, so the private-form rule narrows the rows (docs/plans/public-
  // private-forms.md §7.2). ★ It lives HERE, in the shared filter object, rather
  // than in the list handler alone: `submissionArchiveCounts` reads the same
  // object, so the "N archived hidden" badge describes the same query as the
  // rows underneath it. Adding it in one place only is the exact drift that
  // shared reader exists to prevent.
  viewer?: FormViewer | null;
  // Saved field Views (docs/plans/views-page.md §6.2): an AND-ed list of field
  // conditions. Each becomes an EXISTS / NOT EXISTS against submission_values.
  // The route authorizes each field id against the caller's visible columns
  // before it reaches the query, the same way `answerFieldId` is authorized.
  fieldConditions?: { fieldId: number; op: FieldConditionOp; value: string | null }[] | null;
}

/**
 * Build the non-archive WHERE clauses for a submission query.
 *
 * Deliberately EXCLUDES the archive predicate: the caller decides which side of
 * the archive line it wants (`listSubmissions` by its `archived` flag,
 * `submissionArchiveCounts` by running twice). Callers must join
 * `LEFT JOIN dbo.schools sch ON sch.id = s.school_id`, because the search term
 * matches the school name.
 */
export function submissionFilterClauses(params: SubmissionListFilters): {
  clauses: string[];
  p: Record<string, unknown>;
} {
  return buildSubmissionFilters(params);
}

function buildSubmissionFilters(params: SubmissionListFilters): {
  clauses: string[];
  p: Record<string, unknown>;
} {
  const p: Record<string, unknown> = {};
  const clauses: string[] = [];
  if (params.organizationId !== undefined && params.organizationId !== null) {
    clauses.push("s.organization_id = @organizationId");
    p.organizationId = params.organizationId;
  }
  if (params.schoolId !== undefined && params.schoolId !== null) {
    clauses.push("s.school_id = @schoolId");
    p.schoolId = params.schoolId;
  }
  if (params.formId !== undefined && params.formId !== null) {
    clauses.push("s.form_id = @formId");
    p.formId = params.formId;
  }
  if (params.status) {
    clauses.push("s.status = @status");
    p.status = params.status;
  }
  if (params.from) {
    clauses.push("s.submitted_at >= @from");
    p.from = params.from;
  }
  if (params.to) {
    clauses.push("s.submitted_at <= @to");
    p.to = params.to;
  }
  // ★ The private-form rule, AND-ed onto the org filter — never substituted for
  // it. `f` is already joined by every caller of this builder.
  if (params.viewer) {
    const vis = formVisibilityClause(params.viewer, "f");
    clauses.push(vis.sql);
    Object.assign(p, vis.params);
  }
  // An exact answer match, AND-ed with every other filter. A collection answer
  // (checkbox) is stored as a JSON array, so the quoted option is matched as a
  // substring of that text — `"NC Math"` cannot match `"NC Math 2"` because the
  // closing quote is part of the pattern.
  if (params.answerFieldId && params.answerValue) {
    clauses.push(
      `EXISTS (SELECT 1 FROM dbo.submission_values sva` +
        ` WHERE sva.submission_id = s.id` +
        ` AND sva.field_id = @answerFieldId` +
        ` AND (sva.value = @answerValue` +
        ` OR CAST(sva.value AS NVARCHAR(MAX)) LIKE @answerValuePattern ESCAPE '\\'))`
    );
    p.answerFieldId = params.answerFieldId;
    p.answerValue = params.answerValue;
    p.answerValuePattern = `%"${params.answerValue.replace(/[\\%_\[]/g, (m) => `\\${m}`)}"%`;
  } else if (params.answerFieldIdByForm && params.answerValue && Object.keys(params.answerFieldIdByForm).length) {
    // One field id per form: the row's own form picks the id it is matched
    // against, so a form that does not ask the question simply never matches.
    // The pairs are bound as parameters — never interpolated — and the escaping
    // matches the single-field branch above.
    const pairs = Object.entries(params.answerFieldIdByForm).map(([formId, fieldId], i) => {
      // Typed explicitly: a bare `(@p1, @p2)` VALUES row infers int for both, and
      // `s.form_id` is bigint — an implicit int→bigint comparison on the outer
      // column defeats the index seek.
      p[`answerFormId${i}`] = Number(formId);
      p[`answerFieldIdForForm${i}`] = fieldId;
      return `(CAST(@answerFormId${i} AS BIGINT), CAST(@answerFieldIdForForm${i} AS INT))`;
    });
    clauses.push(
      `EXISTS (SELECT 1 FROM dbo.submission_values sva` +
        ` JOIN (VALUES ${pairs.join(", ")}) AS answer_fields(form_id, field_id)` +
        ` ON answer_fields.field_id = sva.field_id` +
        ` WHERE sva.submission_id = s.id` +
        ` AND answer_fields.form_id = s.form_id` +
        ` AND (sva.value = @answerValue` +
        ` OR CAST(sva.value AS NVARCHAR(MAX)) LIKE @answerValuePattern ESCAPE '\\'))`
    );
    p.answerValue = params.answerValue;
    p.answerValuePattern = `%"${params.answerValue.replace(/[\\%_\[]/g, (m) => `\\${m}`)}"%`;
  }
  // Saved field Views (docs/plans/views-page.md §6.2): an AND-ed list of field
  // conditions, each an EXISTS / NOT EXISTS against submission_values. All values
  // are bound parameters — never interpolated — and the LIKE pattern escapes
  // wildcards the way `answerValuePattern` does above.
  if (params.fieldConditions && params.fieldConditions.length) {
    params.fieldConditions.forEach((cond, i) => {
      const fieldParam = `fcField${i}`;
      p[fieldParam] = cond.fieldId;
      const notBlank =
        `LTRIM(RTRIM(CAST(svc.value AS NVARCHAR(MAX)))) <> ''`;
      if (cond.op === "is_blank") {
        clauses.push(
          `NOT EXISTS (SELECT 1 FROM dbo.submission_values svc` +
            ` WHERE svc.submission_id = s.id` +
            ` AND svc.field_id = @${fieldParam}` +
            ` AND svc.value IS NOT NULL AND ${notBlank})`
        );
        return;
      }
      if (cond.op === "is_not_blank") {
        clauses.push(
          `EXISTS (SELECT 1 FROM dbo.submission_values svc` +
            ` WHERE svc.submission_id = s.id` +
            ` AND svc.field_id = @${fieldParam}` +
            ` AND svc.value IS NOT NULL AND ${notBlank})`
        );
        return;
      }
      const value = cond.value ?? "";
      const valueParam = `fcValue${i}`;
      p[valueParam] = value;
      // Exact-answer semantics match the existing `answerFieldId` filter: a
      // collection (checkbox) answer is stored as a JSON array, so the quoted
      // option is also matched as a substring — `"NC Math"` cannot match
      // `"NC Math 2"` because the closing quote is part of the pattern.
      const patternParam = `fcPattern${i}`;
      p[patternParam] = `%"${value.replace(/[\\%_\[]/g, (m) => `\\${m}`)}"%`;
      const exactMatch =
        `(svc.value = @${valueParam}` +
        ` OR CAST(svc.value AS NVARCHAR(MAX)) LIKE @${patternParam} ESCAPE '\\')`;
      if (cond.op === "equals") {
        clauses.push(
          `EXISTS (SELECT 1 FROM dbo.submission_values svc` +
            ` WHERE svc.submission_id = s.id` +
            ` AND svc.field_id = @${fieldParam}` +
            ` AND ${exactMatch})`
        );
        return;
      }
      if (cond.op === "not_equals") {
        clauses.push(
          `NOT EXISTS (SELECT 1 FROM dbo.submission_values svc` +
            ` WHERE svc.submission_id = s.id` +
            ` AND svc.field_id = @${fieldParam}` +
            ` AND ${exactMatch})`
        );
        return;
      }
      // `contains`
      const likeParam = `fcLike${i}`;
      p[likeParam] = `%${value.replace(/[\\%_\[]/g, (m) => `\\${m}`)}%`;
      clauses.push(
        `EXISTS (SELECT 1 FROM dbo.submission_values svc` +
          ` WHERE svc.submission_id = s.id` +
          ` AND svc.field_id = @${fieldParam}` +
          ` AND svc.value IS NOT NULL` +
          ` AND CAST(svc.value AS NVARCHAR(MAX)) LIKE @${likeParam} ESCAPE '\\')`
      );
    });
  }
  if (params.q && params.q.trim()) {
    // Escape LIKE wildcards so a literal `%` or `_` in the search term matches
    // itself; the paired `ESCAPE '\'` clauses tell SQL Server about the escape.
    const escaped = params.q.trim().replace(/[\\%_\[]/g, (m) => `\\${m}`);
    p.q = `%${escaped}%`;
    // `submission_values.value` is stored serialized (text/JSON), so this is a
    // textual match — checkbox arrays match their stored text representation.
    // An OPENJSON upgrade would give token-accurate array matching later.
    //
    // ★ The second disjunct exists because a google_doc answer stores the bare
    // Drive id, so a staff member who copies the URL out of their browser would
    // otherwise search for text the database does not hold. The fix normalises the
    // SEARCH TERM rather than the stored value: extract an id from the query and
    // match it against the stored value too. Normalising the stored value instead
    // would mean re-parsing every row on every search, and would make the search
    // disagree with what is actually stored.
    const docId = driveDocumentIdFromQuery(params.q);
    if (docId) {
      p.qDocId = `%${docId.replace(/[\\%_\[]/g, (m) => `\\${m}`)}%`;
    }
    // ★ A column-scoped search (Reports / Submissions "search in this column")
    // deliberately matches ONLY that column's answer. The public id and the school
    // name are not part of it: a staff member who picked "Course choice #1" and
    // typed "Broughton" means the course, not the school, and folding the school
    // in would return rows whose chosen column does not contain the term at all.
    //
    // The server has already authorized the column before this runs (the routes
    // drop a `field_N` the caller may not see), so a field id here is one the
    // caller is allowed to read.
    if (params.qFieldId !== undefined && params.qFieldId !== null) {
      clauses.push(
        `EXISTS (SELECT 1 FROM dbo.submission_values svf` +
          ` WHERE svf.submission_id = s.id` +
          ` AND svf.field_id = @qFieldId` +
          ` AND CAST(svf.value AS NVARCHAR(MAX)) LIKE @q ESCAPE '\\')`
      );
      p.qFieldId = params.qFieldId;
      return { clauses, p };
    }
    clauses.push(
      `(s.public_id LIKE @q ESCAPE '\\'` +
        ` OR sch.name LIKE @q ESCAPE '\\'` +
        ` OR EXISTS (SELECT 1 FROM dbo.submission_values svq` +
        ` WHERE svq.submission_id = s.id` +
        ` AND CAST(svq.value AS NVARCHAR(MAX)) LIKE @q ESCAPE '\\')` +
        (docId
          ? ` OR EXISTS (SELECT 1 FROM dbo.submission_values svd` +
            ` WHERE svd.submission_id = s.id` +
            ` AND CAST(svd.value AS NVARCHAR(MAX)) LIKE @qDocId ESCAPE '\\')`
          : "") +
        `)`
    );
  }
  return { clauses, p };
}

/**
 * The Drive file id inside a pasted Google Drive URL, or null.
 *
 * A staff member searching for a document they have open will paste the whole URL
 * (`https://drive.google.com/file/d/<id>/view`), but the stored answer is only the
 * id. This pulls the id out of the term so the search can match it.
 *
 * ★ BOTH URL shapes are accepted, because they are both real and they differ by
 * file type: a form-uploaded attachment is a Drive FILE
 * (`drive.google.com/file/d/<id>/view`), while a Google Doc is
 * `docs.google.com/document/d/<id>/edit`. The app links the first kind, but a
 * reader may paste either — and a search that silently failed on one of them
 * would look like the row is missing.
 *
 * ★ The pattern is deliberately permissive about what FOLLOWS the id (`/view`,
 * `/edit`, `?usp=sharing`, `#heading`, or nothing) and strict about what a Drive
 * id is (`[A-Za-z0-9_-]{10,}`). A term that merely contains a slash — a date, a
 * path, a fraction — must NOT be treated as a document URL, so a `/d/` segment is
 * required and a short trailing token is rejected.
 *
 * Returns null rather than a best guess, so the caller adds no clause at all and
 * the ordinary textual search is unchanged.
 */
export function driveDocumentIdFromQuery(q: string): string | null {
  const m = q.match(/\/(?:file|document)\/d\/([A-Za-z0-9_-]{10,})/);
  return m ? m[1] : null;
}

export async function listSubmissions(
  params: SubmissionListFilters & {
    // Archive visibility. Omitted / false = the normal view (archived rows are
    // HIDDEN); true = the "Archived" view (only archived rows). There is no
    // "both" mode on purpose: a list that mixes them would need every caller to
    // re-explain which rows are which, and the two views are what the UI has.
    //
    // This is the ONE place the archive rule is written for listings, which is
    // why the admin grid, the staff queue, both export endpoints and the reports
    // preview all inherit it: they all call this function.
    archived?: boolean | null;
  }
): Promise<SubmissionRow[]> {
  const { clauses, p } = buildSubmissionFilters(params);
  // Pushed FIRST (rather than appended) so that a caller who forgets the flag
  // still hides archived rows — the failure mode has to be "a row the user
  // expected to see is missing", never "an archived row is on screen".
  clauses.unshift(params.archived ? archivedOnly("s") : notArchived("s"));
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = await execute<SubmissionRow & { has_document: unknown }>(
    `SELECT s.id, s.public_id, s.form_id, s.school_id, s.organization_id, s.status,
            s.submission_seq, s.submitted_at, s.updated_at,
            s.school_year,
            s.staff_fields_updated_by, s.staff_fields_updated_at,
            s.archived_at, s.archived_by,
            su.display_name AS staff_fields_updated_by_name,
            au.display_name AS archived_by_name,
            f.title AS form_name,
            COALESCE(${dialect().submissionSchoolNameSubquery()}, sch.name) AS school_name,
            ${dialect().submissionValueSubquery()} AS student_name,
            ${dialect().submissionLinkLabelSubquery()} AS link_label,
            ${dialect().submissionHasDocumentSubquery()} AS has_document
     FROM dbo.submissions s
     JOIN dbo.forms f ON f.id = s.form_id
     LEFT JOIN dbo.schools sch ON sch.id = s.school_id
     LEFT JOIN dbo.users su ON su.id = s.staff_fields_updated_by
     LEFT JOIN dbo.users au ON au.id = s.archived_by
     ${where}
     ORDER BY s.submitted_at DESC`,
    p
  );
  // The marker is a driver numeric (see the note on `has_document`), so it is
  // converted once, here, rather than at every render site.
  return rows.map((row) => ({ ...row, has_document: toFlag(row.has_document) }));
}

/**
 * A driver numeric (or boolean) read as a real boolean.
 *
 * `Number("1")`, `Number(1)` and `Number(true)` are all 1, so the three shapes
 * the two drivers can produce agree; anything else — NULL, a string that is not a
 * number — reads as FALSE, because "no marker" is the safe default for a badge.
 */
function toFlag(value: unknown): boolean {
  return Number(value) === 1;
}

/**
 * How many submissions the CURRENT filter selects on each side of the archive
 * line — `{ active, archived }` — so the UI can say out loud what it is hiding.
 *
 * This exists because "hidden from all views" is otherwise indistinguishable
 * from "there is nothing to see": with the Archived toggle off, a filtered grid
 * that has quietly dropped four rows looks identical to a grid that matched
 * four fewer rows, and the only way to tell is to go and look. The queue and the
 * dashboard print `{archived} archived hidden` from this, and the count is what
 * makes the toggle's badge truthful rather than decorative.
 *
 * Both counts come from `buildSubmissionFilters`, the same clause builder
 * `listSubmissions` uses, so the pair always describes the rows the grid would
 * actually show under the same filter — never a second, hand-written WHERE that
 * can drift out of step with it.
 *
 * ONE statement returning both numbers, not two COUNTs. Two statements would each
 * re-evaluate the filter, so a submission archived between them would be counted
 * on neither side (or on both) and the pair would not describe any single moment
 * — a toggle badge reading "3 hidden" over a grid of 41 rows that actually holds
 * 45. One read cannot disagree with itself.
 *
 * `COUNT(CASE … THEN 1 END)` rather than `COUNT(*) - SUM(CASE …)` because SUM
 * over zero rows is NULL, and a NULL count is exactly the value that renders as
 * blank or as 0 depending on the consumer — see the guard note in this file's
 * callers. COUNT of an expression counts the non-NULL results, so an empty side
 * reports a real 0.
 */
export async function submissionArchiveCounts(
  params: SubmissionListFilters
): Promise<{ active: number; archived: number }> {
  const { clauses, p } = buildSubmissionFilters(params);
  // The `forms` and `schools` joins are NOT used by any current filter clause,
  // but they are kept so this statement stays textually parallel to
  // `listSubmissions`: the search clause already matches `sch.name`, and a future
  // filter that reaches a form column must find the join here rather than fail
  // with "invalid column name" only on the counts endpoint.
  const rows = await execute<{ active_count: number; archived_count: number }>(
    `SELECT
            COUNT(CASE WHEN ${notArchived("s")} THEN 1 END) AS active_count,
            COUNT(CASE WHEN ${archivedOnly("s")} THEN 1 END) AS archived_count
     FROM dbo.submissions s
     JOIN dbo.forms f ON f.id = s.form_id
     LEFT JOIN dbo.schools sch ON sch.id = s.school_id
     WHERE ${clauses.length ? clauses.join(" AND ") : "1 = 1"}`,
    p
  );
  return {
    active: Number(rows[0]?.active_count ?? 0),
    archived: Number(rows[0]?.archived_count ?? 0),
  };
}

/**
 * The distinct answers a form field holds across the submissions the CURRENT
 * filter selects — the option list for the dashboard's "Course Choice #1"
 * dropdown.
 *
 * Built from `buildSubmissionFilters` for the same reason `submissionArchiveCounts`
 * is: an option that selects nothing is a dead end in the UI, so the list has to
 * describe the rows the grid is actually showing. The caller passes the filter
 * WITHOUT `answerFieldId`, so the dropdown keeps every option while one of them
 * is chosen.
 *
 * Both sides of the archive line are read, deliberately: the dropdown is a
 * chooser, not a view. Narrowing it to the active list would make an archived
 * submission's course unselectable while the Archive view is open — the one view
 * where those rows are meant to be found.
 *
 * A collection answer (checkbox) is stored as a JSON array, so each of its
 * elements is an option in its own right. The array is split by the dialect
 * (`answerOptionRows`) rather than in JS, so the database does the distinct-ing
 * and the result is already ordered and deduplicated.
 *
 * The split leaves the surrounding punctuation behind — `[`, `,` and `]` from a
 * JSON array, and empty strings between adjacent quotes — and those are dropped
 * by the `o.value <> ''` test. A plain single-choice answer is not JSON and
 * comes back whole.
 */
export async function listSubmissionAnswerValues(
  params: SubmissionListFilters & { fieldId: number }
): Promise<string[]> {
  const { clauses, p } = buildSubmissionFilters(params);
  // The field id travels in the SQL as a bound parameter, like every other value
  // the filter carries — never interpolated.
  clauses.push("sva.field_id = @answerValueFieldId");
  p.answerValueFieldId = params.fieldId;
  const rows = await execute<{ answer_option: string }>(
    `SELECT DISTINCT o.value AS answer_option
     FROM dbo.submission_values sva
     JOIN dbo.submissions s ON s.id = sva.submission_id
     JOIN dbo.forms f ON f.id = s.form_id
     LEFT JOIN dbo.schools sch ON sch.id = s.school_id
     ${dialect().answerOptionRows("sva.value")}
     WHERE ${clauses.join(" AND ")}
       AND o.value <> ''
     ORDER BY o.value`,
    p
  );
  return rows.map((r) => String(r.answer_option));
}

// Fetch a submission by its public id. When an organizationId is provided, the
// submission must belong to that org — used to keep public submission readback
// and detail views scoped to the org that owns the form.
//
// ARCHIVED ROWS ARE RETURNED DELIBERATELY (see the archive note in
// dialect/shared.ts): archiving hides a submission from every VIEW, it does not
// make its own URL 404. This function is the by-identity lookup behind the
// detail page — the page reads `archived_at` from this row and renders an
// "Archived" banner, so a bookmarked link, a Webhook Log link or a browser
// Back all land somewhere that explains itself and offers Restore.
export async function getSubmissionByPublicId(publicId: string, organizationId?: number | null): Promise<SubmissionRow | null> {
  const clauses: string[] = ["s.public_id = @publicId"];
  const params: Record<string, unknown> = { publicId };
  if (organizationId !== undefined && organizationId !== null) {
    clauses.push("s.organization_id = @organizationId");
    params.organizationId = organizationId;
  }
  const rows = await execute<SubmissionRow>(
    `SELECT s.id, s.public_id, s.form_id, s.school_id, s.organization_id, s.status,
            s.submission_seq, s.submitted_at, s.updated_at,
            s.school_year,
            s.staff_fields_updated_by, s.staff_fields_updated_at,
            s.archived_at, s.archived_by, s.declared_school_name,
            su.display_name AS staff_fields_updated_by_name,
            au.display_name AS archived_by_name,
            f.title AS form_name, f.organization_id AS form_organization_id,
            COALESCE(${dialect().submissionSchoolNameSubquery()}, sch.name) AS school_name,
            ${dialect().submissionValueSubquery()} AS student_name,
            ${dialect().submissionLinkLabelSubquery()} AS link_label
     FROM dbo.submissions s
     JOIN dbo.forms f ON f.id = s.form_id
     LEFT JOIN dbo.schools sch ON sch.id = s.school_id
     LEFT JOIN dbo.users su ON su.id = s.staff_fields_updated_by
     LEFT JOIN dbo.users au ON au.id = s.archived_by
     WHERE ${clauses.join(" AND ")}`,
    params
  );
  return rows[0] ?? null;
}

// Fetch a submission by its internal numeric id. Used internally by the Google
// document generator (which works with submission ids) to read back form_id and
// public_id without a public-id round trip.
//
// ARCHIVED ROWS ARE RETURNED DELIBERATELY: this is an identity lookup feeding the
// document generator, so archiving a submission must not make an in-flight job
// fail to find the row it was started for. (Documents are hidden from
// `listDocuments` separately — see db/documents.ts.)
export async function getSubmissionById(
  id: number
): Promise<{
  id: number;
  form_id: number;
  public_id: string;
  school_id: number | null;
  organization_id: number;
  /** Needed by the document name template's `{Date}` token (decision D3). */
  submitted_at: Date | null;
  /** Needed by the document name template's `{Year}` token. */
  school_year: string | null;
} | null> {
  const rows = await execute<{
    id: number;
    form_id: number;
    public_id: string;
    school_id: number | null;
    organization_id: number;
    submitted_at: Date | null;
    school_year: string | null;
  }>(
    `SELECT id, form_id, public_id, school_id, organization_id, submitted_at, school_year
     FROM dbo.submissions WHERE id = @id`,
    { id }
  );
  return rows[0] ?? null;
}

/**
 * The most recent submission of a form, for the document-name preview
 * (docs/plans/document-naming.md §5.4). Returns null when the form has no
 * submissions yet — the preview then uses placeholder text rather than showing
 * nothing.
 *
 * Deliberately unfiltered by archive state: a preview is a naming exercise, and
 * an archived submission is still a perfectly good sample of what the form's
 * answers look like.
 */
export async function getLatestSubmissionForForm(formId: number): Promise<{
  id: number;
  public_id: string;
  school_id: number | null;
  submitted_at: Date | null;
  school_year: string | null;
} | null> {
  const rows = await execute<{
    id: number;
    public_id: string;
    school_id: number | null;
    submitted_at: Date | null;
    school_year: string | null;
  }>(
    dialect().selectFirstRow({
      select: "id, public_id, school_id, submitted_at, school_year",
      from: "dbo.submissions",
      where: "WHERE form_id = @formId",
      orderBy: "submitted_at DESC, id DESC",
    }),
    { formId }
  );
  return rows[0] ?? null;
}

export async function listSubmissionValues(submissionId: number): Promise<SubmissionValueRow[]> {
  interface RawValueRow extends Omit<SubmissionValueRow, "options"> {
    rawOptions: string | null;
  }
  const rows = await execute<RawValueRow>(
    `SELECT sv.id, sv.submission_id, sv.field_id, sv.value,
            ff.label AS field_label, ff.type AS field_type, ff.staff_only AS staff_only,
            ff.options AS rawOptions
     FROM dbo.submission_values sv
     JOIN dbo.form_fields ff ON ff.id = sv.field_id
     WHERE sv.submission_id = @submissionId
     ORDER BY ff.sort_order`,
    { submissionId }
  );
  // Convert the stored JSON-string options (rawOptions) into a parsed array, and
  // deserialize JSON-array values (checkbox/multiselect) back into arrays so the
  // client renderer sees the correct checked state.
  return rows.map((r) => ({
    id: r.id,
    submission_id: r.submission_id,
    field_id: r.field_id,
    value: parseSubmissionValue(r.value, r.field_type),
    field_label: r.field_label,
    field_type: r.field_type,
    staff_only: r.staff_only,
    options: parseFormFieldOptions(r.rawOptions),
  }));
}

// Bulk variant of listSubmissionValues used by the export/report table builder.
// Groups values by submission id so a whole result set is fetched with a handful
// of chunked queries instead of one query per submission (avoids an N+1 storm on
// large reports). SQL Server caps a request at 2100 parameters, so chunk at 1000.
const VALUE_BATCH_SIZE = 1000;

export async function listSubmissionValuesBatch(
  submissionIds: number[]
): Promise<Map<number, { field_id: number; value: SubmissionValue["value"] }[]>> {
  const out = new Map<number, { field_id: number; value: SubmissionValue["value"] }[]>();
  if (submissionIds.length === 0) return out;

  for (let i = 0; i < submissionIds.length; i += VALUE_BATCH_SIZE) {
    const chunk = submissionIds.slice(i, i + VALUE_BATCH_SIZE);
    const params: Record<string, unknown> = {};
    const placeholders = chunk.map((id, idx) => {
      params[`s${idx}`] = id;
      return `@s${idx}`;
    });
    interface BatchRow {
      submission_id: number;
      field_id: number;
      value: string | number | boolean | null;
      field_type: string;
    }
    const rows = await execute<BatchRow>(
      `SELECT sv.submission_id, sv.field_id, sv.value, ff.type AS field_type
       FROM dbo.submission_values sv
       JOIN dbo.form_fields ff ON ff.id = sv.field_id
       WHERE sv.submission_id IN (${placeholders.join(", ")})`,
      params
    );
    for (const r of rows) {
      const list = out.get(r.submission_id) ?? [];
      list.push({ field_id: r.field_id, value: parseSubmissionValue(r.value, r.field_type) });
      out.set(r.submission_id, list);
    }
  }
  return out;
}

export async function getSubmissionDetail(
  publicId: string,
  organizationId?: number | null,
  viewer: string = "admin"
): Promise<SubmissionDetail | null> {
  const submission = await getSubmissionByPublicId(publicId, organizationId);
  if (!submission) return null;
  const values = await listSubmissionValues(submission.id);
  const adhocFields = await listAdhocFields(submission.id);
  // The form's field definitions, so the detail page can render every field
  // (including ones not yet answered) for one-by-one filling. Internal fields
  // are partitioned by the viewer's access: staff/admin see the internal fields
  // their role is allowed to; parents never see internal fields.
  const formFields = await listFormFields(submission.form_id);
  const visibleFields = formFields.filter((f) => canSeeField(f, viewer));
  const visibleFieldIds = new Set(visibleFields.map((f) => f.id));
  const staffOnlyFields = visibleFields.filter((f) => f.staff_only);
  const parentFields = visibleFields.filter((f) => !f.staff_only);
  // Filter values to only the fields the viewer can see so a parent (or a staff
  // member without access) never receives out-of-view answers.
  const visibleValues = values.filter((v) => visibleFieldIds.has(v.field_id));
  const documents = await listDocumentsBySubmission(submission.id);
  // Legacy rows predate the folder/name columns (docs/plans/document-naming.md
  // §4.4). Their NAME is still knowable — Drive holds the file — so fill it in
  // once, from the source of truth, rather than showing a blank. The folder is
  // NOT recovered: the form's folder may have changed since, so a recomputed
  // path could name a folder the file is not in, and a wrong path is worse than
  // none. Best-effort throughout: a Drive failure must never blank the page.
  if (viewer !== "parent") {
    for (const doc of documents) {
      if (doc.file_name || !doc.document_id) continue;
      const name = await getDriveFileName(doc.document_id).catch(() => null);
      if (!name) continue;
      await recordDocumentPlacement(doc.id, { fileName: name, folderPath: null }).catch(
        () => undefined
      );
      doc.file_name = name;
    }
  }
  // The Documents feature's Settings switch, resolved server-side so the
  // Generate Document panel renders from one verdict. A parent never sees it.
  const documentsLink = viewer === "parent" ? null : await getSetting("documents_link");
  const documentsEnabled = viewer === "parent" ? false : documentsEnabledFor(documentsLink, viewer);
  const documentCapabilities =
    viewer === "parent" ? [] : documentCapabilitiesFor(documentsLink, viewer);
  // Test Assigned (docs/plans/test-assigned.md §6). The switch is resolved here
  // so the card renders from one server verdict; the rows are only read when the
  // feature is on AND the viewer may see staff-only material. Turning the switch
  // off hides the rows without deleting them (decision D8).
  const testAssignmentsEnabled =
    viewer !== "parent" &&
    (await getSetting(TEST_ASSIGNED_ENABLED_KEY))?.trim().toLowerCase() === "true";
  const testAssignments =
    testAssignmentsEnabled && viewer !== "parent"
      ? await listTestAssignments(submission.id)
      : [];
  const form = await getForm(submission.form_id);
  // Where a document generated NOW would land (docs/plans/document-naming.md
  // §4.2a): the form's folder (or the global default), then the school, then the
  // school year. Best-effort — a Drive hiccup must not blank the submission
  // page, so the line simply does not render.
  const documentFolderPath =
    viewer === "parent" || !documentsEnabled
      ? null
      : await resolveDocumentFolderPath(
          form?.doc_folder_id ?? null,
          submission.school_id,
          schoolYearFor(submission.submitted_at, submission.school_year)
        ).catch(() => null);
  // Staff Attachments (docs/plans/staff-attachments.md). A parent never
  // receives them — the files are internal working material and the bytes live
  // in the organization's Drive.
  //
  // The three flags are resolved HERE, once, so the detail page renders from a
  // single server verdict rather than re-deriving the rule in the client. The
  // folder's reachability is a live Drive call; it is only made when the viewer
  // could actually use the card, so a parent or an ungranted role costs nothing.
  const attachments = viewer === "parent" ? [] : await listAttachmentsBySubmission(submission.id);
  // Links are the same class of staff-only material as attachments, so the same
  // viewer rule applies: a parent never receives them.
  const links = viewer === "parent" ? [] : await listLinksBySubmission(submission.id);
  const attachmentsEnabled = viewer === "parent" ? false : (form?.attachments_enabled ?? false);
  const roleAllowed = viewer === "parent" ? false : !!form && canUseAttachments(form, viewer);
  const folderValid =
    !!form?.doc_folder_id?.trim() && roleAllowed
      ? (await validateDriveFolder(form.doc_folder_id)).valid
      : false;
  const attachmentsCanUpload =
    roleAllowed &&
    folderValid &&
    attachments.length < MAX_SUBMISSION_ATTACHMENTS;
  // "Matched with <school> by <admin>": the answer itself is never rewritten —
  // it is the parent's own words — so the attribution lives here instead. Parents
  // do not receive it (it is internal routing plus a colleague's name).
  const schoolMatch =
    viewer === "parent"
      ? null
      : await getSchoolAliasMatch(submission.declared_school_name ?? null);
  return {
    ...submission,
    values: visibleValues,
    adhocFields,
    staffOnlyFields,
    parentFields,
    documents,
    documents_enabled: documentsEnabled,
    document_capabilities: documentCapabilities,
    document_folder_path: documentFolderPath,
    document_options: resolveDocOptions(form),
    document_templates: form ? await listFormDocumentTemplates(form.id) : [],
    test_assignments: testAssignments,
    test_assignments_enabled: testAssignmentsEnabled,
    attachments,
    links,
    attachments_enabled: attachmentsEnabled,
    attachments_can_upload: attachmentsCanUpload,
    attachments_folder_valid: folderValid,
    school_match: schoolMatch,
  };
}

// Resolve which school a submission belongs to. District-wide forms (e.g. CDM)
// collect a parent-typed "School" answer rather than being tied to a single
// school. When the form has a "School"-labeled field and the parent's answer
// matches a school name exactly (case-insensitive), the submission is scoped to
// that school so the matching staff can see it. Falls back to form.school_id.
export async function resolveSubmissionSchoolId(
  form: Pick<Form, "id" | "school_id">,
  answers: { field_id: number; value: string | number | boolean | string[] | null }[]
): Promise<number | null> {
  const fallback = form.school_id ?? null;

  // Identify "school" answer fields by their label — the CDM Google Form uses a
  // plain-text field labeled "School" (also tolerate "School Name"). The label
  // set is shared with the SQL that displays the school, so the two cannot
  // disagree about which field answers the question.
  const fields = await listFormFields(form.id);
  // `form_fields.id` reaches this function as a STRING (the driver returns SQL
  // Server numeric columns as strings — see db/driver/client.ts) while
  // `a.field_id` has already been coerced to a NUMBER by `submissionAnswerSchema`
  // (`z.coerce.number()`). `Set.has` compares with SameValueZero, so a Set holding
  // "11" can never match the number 11: every answer was skipped, the loop fell
  // through, and the function silently returned the form's fallback school (the
  // district placeholder) for EVERY submission. Nothing threw, so the defect was
  // invisible to typecheck, tests and logs.
  //
  // The COALESCE display subquery is unaffected because it joins on
  // `ff.id = sv.field_id` inside SQL, which is how the grid came to show the
  // correct school name while the school FILTER and `canAccessSchool` — both of
  // which read the stored `submissions.school_id` — disagreed with it.
  //
  // Normalise both sides to a number. Do not "simplify" this back to a bare
  // `has(a.field_id)`; the two sides are typed the same but are not the same
  // runtime value.
  const schoolFieldIds = new Set<number>();
  for (const f of fields) {
    const id = Number(f.id);
    if (!Number.isFinite(id)) continue;
    const label = f.label.trim().toLowerCase();
    if ((SCHOOL_FIELD_LABELS as readonly string[]).includes(label)) schoolFieldIds.add(id);
  }
  if (schoolFieldIds.size === 0) return fallback;

  for (const a of answers) {
    const fieldId = Number(a.field_id);
    if (!Number.isFinite(fieldId) || !schoolFieldIds.has(fieldId)) continue;
    if (typeof a.value !== "string" || !a.value.trim()) continue;
    const resolved = await findSchoolIdByName(a.value.trim());
    if (resolved !== null) return resolved;
  }
  return fallback;
}

// The ONE case-insensitive school lookup.
//
// Match in the QUERY rather than relying on the database's default collation:
// Azure SQL's is case-insensitive but libSQL's `=` is not, so the same answer
// would resolve in production and silently fall back on a Turso workspace.
//
// Two callers need it now — `resolveSubmissionSchoolId` above, and
// `createSubmission` for the captured-title path that a form with no defined
// fields depends on (plan §5.3) — and they must never disagree about which
// school matched, so the comparison lives here once.
async function findSchoolIdByName(name: string): Promise<number | null> {
  const rows = await execute<Pick<School, "id">>(
    "SELECT id FROM dbo.schools WHERE LOWER(name) = LOWER(@name) ORDER BY id",
    { name }
  );
  // `id` arrives as a STRING from the driver even though the column is numeric
  // (same behaviour the note above describes). Convert it so the declared
  // `Promise<number | null>` is a fact rather than a claim — this value is
  // written to `submissions.school_id` and then compared with `===` by
  // `canAccessSchool`.
  const raw = rows[0]?.id;
  if (raw !== undefined && raw !== null) {
    const resolved = Number(raw);
    if (Number.isFinite(resolved)) return resolved;
  }

  // No exact school name — consult the admin-authored aliases
  // (docs/plans/school-name-reconciliation.md). The alias table is the LIVE
  // routing step the reviewed constant in backfill-school-id.ts never was, so a
  // spelling an admin matched once resolves for every later submission. This is
  // a DECISION, never a guess: no fuzzy/prefix/phonetic matching exists here.
  // Putting it inside this one lookup fixes intake, resolveSubmissionSchoolId
  // and the detail verdict together, so they cannot disagree.
  return findAliasedSchoolId(name);
}

// -----------------------------------------------------------------------------
// Learning a field's Google item id (`form_fields.source_item_id`)
// -----------------------------------------------------------------------------
// Google assigns each question an id that survives retitling (`item.getId()`),
// but this app has no way to ASK Google for it — that would need an OAuth scope
// the integrated Forms features deliberately do not request
// (docs/plans/google-form-undefined-fields.md §11), and the firewall rules out
// running a backfill from an operator's machine. So a field LEARNS its id from
// ordinary traffic instead: every submission supplies the pairing while the
// question's title still matches, and the first one to arrive persists it. After
// that the title is optional, and retitling the question no longer disconnects
// anything.
//
// Computed by `planSubmissionFields` (pure, and unit-tested without a database)
// and written here. Steady state is an EMPTY list — a bound field proposes
// nothing, so the hot path pays no write.
//
// ★ CONFINED BY THREE GUARDS, because a wrong binding here would misroute
// answers silently instead of loudly:
//   1. `form_id = @formId` — a proposal can only ever touch its own form.
//   2. `source_item_id IS NULL` — an EXISTING binding is never redirected. If a
//      title were edited to match a different question, the stored id would
//      otherwise be rewritten to point at it, turning one silent symptom into a
//      permanent one.
//   3. An item id already claimed by a sibling field is skipped. Two fields
//      holding the same Google question would make a retitle ambiguous, so first
//      claim wins.
// `reconcileFormFields` and `promoteAdhocFieldToFormField` both use explicit
// column lists and so cannot disturb what this writes; neither must ever write
// this column.
export async function bindFormFieldSourceItemIds(
  formId: number,
  bindings: { field_id: number; item_id: string }[]
): Promise<number> {
  if (bindings.length === 0) return 0;

  // One read for the whole form, so "does a sibling already own this question?"
  // is answered against committed state. It is also what makes guard 2 cheap:
  // a field that already holds ANY id is skipped without a statement.
  const rows = await execute<{ id: number; source_item_id: string | null }>(
    `SELECT id, source_item_id FROM dbo.form_fields WHERE form_id = @formId`,
    { formId }
  );
  const claimed = new Map<string, number>();
  const current = new Map<number, string | null>();
  for (const row of rows) {
    const id = Number(row.id);
    const held = normalizeItemId(row.source_item_id);
    current.set(id, held);
    if (held && !claimed.has(held)) claimed.set(held, id);
  }

  let written = 0;
  for (const binding of bindings) {
    const fieldId = Number(binding.field_id);
    const itemId = normalizeItemId(binding.item_id);
    // A binding for a field that is not on this form is a bug, not data.
    if (!itemId || !current.has(fieldId)) continue;
    // Guard 2 — already bound. This is the steady state.
    if (current.get(fieldId) !== null) continue;
    // Guard 3 — a sibling owns this question.
    const owner = claimed.get(itemId);
    if (owner !== undefined && owner !== fieldId) continue;

    // `updateReturning` + `returning: ["id"]` rather than `execute` for the same
    // reason `archiveSubmission` uses it: `db.query()` hands back a bare row
    // array with no affected-row count on either driver, so this is the only way
    // to know the row actually changed. `source_item_id IS NULL` re-states guard
    // 2 in the WHERE clause so a concurrent submission that bound the field
    // between the read above and here cannot be overwritten — the loser simply
    // reports 0 and the winner's identical value stands.
    const changed = await execute<{ id: number }>(
      dialect().updateReturning({
        table: "form_fields",
        set: "source_item_id = @itemId",
        where: "id = @fieldId AND form_id = @formId AND source_item_id IS NULL",
        returning: ["id"],
      }),
      { itemId, fieldId, formId }
    );
    if (changed.length > 0) {
      claimed.set(itemId, fieldId);
      current.set(fieldId, itemId);
      written += 1;
    }
  }
  return written;
}

export async function createSubmission(
  form: Form,
  // ★ Widened for the webhook (docs/plans/google-form-undefined-fields.md §5): an
  // answer may now identify its field by `label` ALONE, so `field_id` is
  // optional. The in-app parent path always sends one; `planSubmissionFields`
  // resolves the rest below.
  answers: IncomingAnswer[],
  // Replay only (docs/plans/webhook-log.md Q7): the school year derived from the
  // ORIGINAL webhook `received_at`. Without it a response captured in July and
  // replayed in September is filed under the NEW school year, because the
  // default is computed from `new Date()`. `submitted_at` intentionally keeps the
  // replay time — the log row holds the true arrival time.
  opts: { schoolYear?: string } = {}
): Promise<SubmissionDetail> {
  // Allocate the next incremental submission id for this form inside a transaction.
  // The single UPDATE ... RETURNING takes a row lock and returns the incremented
  // value atomically, so concurrent submissions to the same form can never
  // collide. The allocation is committed immediately — the rest of the write is
  // deliberately outside the transaction, because holding a write lock across the
  // value inserts would serialise unrelated submissions.
  const allocation = await getClient().transaction(async (tx) => {
    const allocated = await tx.query<{ submission_seq: number }>(
      dialect().updateReturning({
        table: "forms",
        set: "submission_seq = submission_seq + 1, updated_at = SYSUTCDATETIME()",
        where: "id = @formId",
        returning: ["submission_seq"],
      }),
      { formId: form.id }
    );
    const row = allocated[0];
    if (!row) {
      throw new Error(`Form ${form.id} not found while allocating submission id`);
    }
    return row.submission_seq;
  });
  const submissionSeq: number = allocation;
  const publicId = formatSubmissionPublicId(form.code, submissionSeq);

  // ★ Resolve every answer against THIS form's fields before anything is written
  // (docs/plans/google-form-undefined-fields.md §5). One call yields both halves
  // of the outcome: the answers that belong to a defined field, and the answers
  // that name a field this form does not have. That second set is what lets a
  // Google Form nobody has designed in this app land instead of 400.
  const formFields = await listFormFields(form.id);
  const plan = planSubmissionFields(formFields, answers, SCHOOL_FIELD_LABELS);

  // School routing. A CAPTURED `School` answer is the only way a form with no
  // defined fields can ever be scoped to a school, because
  // `resolveSubmissionSchoolId` inspects defined fields only (plan §5.3): it is
  // handed `plan.values`, i.e. the answers that did resolve. Falls back to the
  // form's own school inside `resolveSubmissionSchoolId`.
  const schoolId = plan.schoolName
    ? (await findSchoolIdByName(plan.schoolName)) ??
      (await resolveSubmissionSchoolId(form, plan.values))
    : await resolveSubmissionSchoolId(form, plan.values);
  const schoolYear = opts.schoolYear ?? schoolYearForDate(new Date());
  const subs = await execute<Submission>(
    dialect().insertReturning({
      table: "submissions",
      columns: [
        "public_id",
        "form_id",
        "school_id",
        "organization_id",
        "status",
        "submission_seq",
        "school_year",
        "declared_school_name",
      ],
      returning: [
        "id",
        "public_id",
        "form_id",
        "school_id",
        "organization_id",
        "status",
        "submission_seq",
        "school_year",
        "submitted_at",
        "updated_at",
      ],
      values:
        "@publicId, @formId, @schoolId, @organizationId, 'submitted', @submissionSeq, @schoolYear, @declaredSchoolName",
    }),
    { publicId, formId: form.id, schoolId, organizationId: form.organization_id, submissionSeq, schoolYear, declaredSchoolName: plan.schoolName }
  );
  const submission = subs[0];
  // Only the answers that resolved to a field THIS form defines. A captured
  // answer has no field id and must never be written here — `submission_values
  // .field_id` is a foreign key to `form_fields(id)`.
  for (const v of plan.values) {
    await execute(
      `INSERT INTO dbo.submission_values (submission_id, field_id, value)
       VALUES (@submissionId, @fieldId, @value)`,
      {
        submissionId: submission.id,
        fieldId: v.field_id,
        value: v.value === null ? null :
          typeof v.value === "string" ? v.value :
          typeof v.value === "number" ? String(v.value) :
          typeof v.value === "boolean" ? (v.value ? "1" : "0") :
          JSON.stringify(v.value),
      }
    );
  }

  // Google's item id, learned from the answers that just resolved above: while a
  // question's title still matches, every submission re-supplies the pairing, and
  // this is where the first one is kept. See `bindFormFieldSourceItemIds` for the
  // guards that stop a wrong id ever being written, and note this is a no-op in
  // steady state.
  //
  // ★ Best-effort, and deliberately NOT fatal. The submission is already
  // committed by this point, so throwing would fail an intake that actually
  // succeeded — the webhook log would say `failed` for a submission that is
  // sitting in the database, and the Apps Script's retry would duplicate it. A
  // lost binding costs nothing either: the next submission proposes the same
  // pairing again, because the title still matches. Self-healing is exactly why
  // no backfill script was needed.
  if (plan.learned.length > 0) {
    try {
      await bindFormFieldSourceItemIds(form.id, plan.learned);
    } catch (err) {
      console.warn(
        `Could not record Google item ids for form ${form.id} (will retry on the next submission):`,
        err instanceof Error ? err.message : err
      );
    }
  }

  // Captured fields: a question the Google Form asked that this form does not
  // define. Stored per-submission as `text`, so nothing is dropped. `created_by`
  // is null — which is exactly what the detail page reads to say a row came from
  // the Google Form rather than from a staff member.
  for (const c of plan.captured) {
    await createAdhocField({
      submissionId: submission.id,
      label: c.label,
      type: "text",
      options: null,
      value: c.value,
      sortOrder: c.sort_order,
      createdBy: null,
    });
  }
  const detail = await getSubmissionDetail(publicId, form.organization_id);
  if (!detail) throw new Error("Failed to read back created submission");
  return detail;
}

export async function updateSubmissionStatus(id: number, status: string): Promise<void> {
  await execute(
    `UPDATE dbo.submissions SET status = @status, updated_at = SYSUTCDATETIME() WHERE id = @id`,
    { id, status }
  );
}

// -----------------------------------------------------------------------------
// Archive / Restore (submissions)
// -----------------------------------------------------------------------------
// Same shape as archiveForm / restoreForm above, and the same idempotence rule:
// the guard predicate (`archived_at IS NULL` / `archived_at IS NOT NULL`) is part
// of the WHERE clause rather than checked in TypeScript, so two staff clicking
// Archive at once cannot both "succeed" and the second one reports "already
// archived" instead of restamping who archived it.
//
// Those two functions are also why this is the shape that works on BOTH dialects
// without a migration: `archived_at` is added to `submissions` by the DDL ladder
// (schema.ts) and by `addColumns` (dialect/turso.ts), and the statement is a
// plain UPDATE with a RETURNING-shaped clause — no T-SQL-only construct.
//
// Both return TRUE when a row was actually changed, so the route can answer 409
// for a no-op instead of pretending it did something. `db.query()` hands back a
// bare row array with no affected-row count on either driver, which is exactly
// why `updateReturning` + `returning: ["id"]` is used here rather than `execute`
// (the mistake `updateSubmissionStatus` above makes — it cannot tell you whether
// it matched anything).
//
// These are NOT scoped by organization here: the route resolves the submission
// by public id first (org-scoped) and then gates on the school, so the row is
// already known to be in scope by the time it reaches this function. Passing an
// extra org clause would be a second, silently-disagreeing copy of that check.
export async function archiveSubmission(id: number, archivedBy: number | null): Promise<boolean> {
  const updated = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "submissions",
      set: "archived_at = SYSUTCDATETIME(), archived_by = @archivedBy, updated_at = SYSUTCDATETIME()",
      where: "id = @id AND archived_at IS NULL",
      returning: ["id"],
    }),
    { id, archivedBy }
  );
  return updated.length > 0;
}

// Restore clears both columns. `archived_by` is nulled rather than kept as "who
// archived it last" so the pair can never disagree: a row is archived when
// `archived_at` is set, and a restored row holding a leftover `archived_by` would
// be a half-state that any future reader would have to know to ignore.
export async function restoreSubmission(id: number): Promise<boolean> {
  const updated = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "submissions",
      set: "archived_at = NULL, archived_by = NULL, updated_at = SYSUTCDATETIME()",
      where: "id = @id AND archived_at IS NOT NULL",
      returning: ["id"],
    }),
    { id }
  );
  return updated.length > 0;
}

// -----------------------------------------------------------------------------
// Permanent delete (submissions)
// -----------------------------------------------------------------------------
// The ONE irreversible action in this feature, and the reason `archived_at IS NOT
// NULL` is part of the DELETE's WHERE clause rather than a test made by the
// caller: "must be archived first" is a rule about the row, so it is evaluated
// where the row is removed. A caller that read the row, saw `archived_at` set,
// and then deleted would be racing a Restore — and would win the race wrongly.
// With the predicate in the statement, a restore landing in between turns the
// delete into a no-op (0 rows changed) that the route reports as 409, which is
// the same "nothing changed, and not because you are seeing a stale page" answer
// archive/restore give.
//
// ⚠ The children are deleted HERE, one statement each, rather than by relying on
// ON DELETE CASCADE — and that is a measurement, not a preference. schema.ts
// declares all three child foreign keys `ON DELETE CASCADE`, but the LIVE Azure
// SQL database was created by an earlier revision of that DDL, whose constraints
// carry different names and NO ACTION:
//
//   measured: FK_documents_submission_id / FK_submission_values_submission_id /
//             FK_submission_adhoc_fields_submission_id, all ON DELETE NO_ACTION
//   in schema.ts: FK_documents_submission / … , all ON DELETE CASCADE
//
// Every CREATE TABLE in schema.ts is guarded by `IF OBJECT_ID(…) IS NULL`, so a
// corrected declaration is a no-op once the table exists: editing the DDL does
// not change the database, and the delete answered 500 (SQL Server 547,
// "conflicted with the REFERENCE constraint") against the live row. Depending on
// the cascade would also mean the feature works on a fresh database and fails on
// this one, which is the worst of both. So the child list is explicit:
//
//   submission_values.submission_id        → the answers
//   submission_adhoc_fields.submission_id  → the per-submission extra fields
//   documents.submission_id                → the generated-document metadata rows
//
// ★ SUBMISSION_CHILD_TABLES is a hand-copy of the foreign keys that point at
// `dbo.submissions`, so it can drift. `submissions-archive.test.ts` derives the
// same set out of schema.ts and fails if the two disagree (in either direction),
// rather than trusting a comment to keep them in step.
//
// `webhook_events.submission_id` deliberately has NO foreign key and is NOT in
// that list: the intake log is evidence of what arrived, so it keeps its row (and
// its `submission_id`) after the submission is gone.
//
// ⚠ What this does NOT delete: the generated Google Doc FILE itself, and any
// files the submission's answers referenced. Nothing in this app has ever had a
// path that deletes from the org's Drive folder, and adding one is a different
// feature with a different blast radius (a shared Drive, outside this database,
// where a wrong id is unrecoverable). The `documents` row that recorded the file
// goes away with the submission, so the file becomes unreachable *from here* —
// the UI and the API descriptions both say so, because "Delete permanently" that
// leaves a file behind is a claim the reader would otherwise make for us.
//
// ⚠ One transaction, and the ORDER is load-bearing. The children go first because
// their foreign keys would refuse the parent delete; the parent's
// `archived_at IS NOT NULL` predicate stays in the parent statement, because that
// is the statement that decides whether anything is deleted at all. If it matches
// nothing — a non-archived row, or a Restore that landed between the two steps —
// the sentinel below unwinds the child deletes, so the 409 the route reports
// genuinely means "nothing was deleted". Without the rollback, that same race
// would leave a restored submission standing with its answers and document rows
// gone, which is the half-deletion this ordering exists to make impossible.
const SUBMISSION_CHILD_TABLES = ["submission_values", "submission_adhoc_fields", "documents", "submission_attachments", "submission_links", "test_assignments"] as const;

/** Internal signal: the parent delete matched nothing, so unwind the children. */
const NOT_ARCHIVED = new Error("submission is not archived");

export async function deleteSubmission(id: number): Promise<boolean> {
  try {
    await getClient().transaction(async (tx) => {
      for (const table of SUBMISSION_CHILD_TABLES) {
        await tx.query(`DELETE FROM dbo.${table} WHERE submission_id = @id`, { id });
      }
      const removed = await tx.query<{ id: number }>(
        dialect().deleteReturning({
          table: "submissions",
          where: "id = @id AND archived_at IS NOT NULL",
          returning: ["id"],
        }),
        { id }
      );
      if (removed.length === 0) throw NOT_ARCHIVED;
    });
    return true;
  } catch (err) {
    if (err === NOT_ARCHIVED) return false;
    throw err;
  }
}

// -----------------------------------------------------------------------------
// Submission value editing (staff/admin)
// -----------------------------------------------------------------------------
// Upsert the supplied answers against the submission. Existing rows (matched by
// submission_id + field_id) are updated; new fields are inserted; fields present
// in the DB but absent from the incoming payload are left untouched.
//
// ⚠ The upsert is spelled as UPDATE-then-INSERT-if-absent rather than any single
// "upsert" statement, because there is no one spelling that both dialects accept:
//
//   - T-SQL `IF EXISTS (…) UPDATE … ELSE INSERT …` is unparseable by libSQL
//     (SQL_PARSE_ERROR: near IF). It shipped that way and every staff-only save
//     returned 500 on Turso.
//   - `INSERT … ON CONFLICT (submission_id, field_id) DO UPDATE …` needs a UNIQUE
//     constraint on that pair, and `submission_values` has only two *non-unique*
//     indexes on both dialects (schema.ts / dialect/turso.ts). Adding one is a
//     schema migration against a live SQL Server database that this code cannot
//     verify, so it is deliberately avoided.
//   - A dialect builder (like `upsertSetting`) would need that same index.
//
// `INSERT … SELECT <params> WHERE NOT EXISTS (…)` is valid, identical SQL on both
// dialects and needs no schema change, so it is the one shape that is safe here.
// The UPDATE runs first so an existing row is written exactly once and the INSERT
// then finds it present; on a fresh field the UPDATE touches nothing and the
// INSERT creates the row. Two statements, not one, but this is a per-edit path
// with a single-answer payload, so the extra round trip is immaterial.
export async function updateSubmissionValues(
  submissionId: number,
  answers: { field_id: number; value: string | number | boolean | string[] | null }[],
  opts?: { staffOnly?: boolean; updaterId?: number }
): Promise<void> {
  for (const a of answers) {
    const serialized =
      a.value === null ? null :
      typeof a.value === "string" ? a.value :
      typeof a.value === "number" ? String(a.value) :
      typeof a.value === "boolean" ? (a.value ? "1" : "0") :
      JSON.stringify(a.value);

    const params = { submissionId, fieldId: a.field_id, value: serialized };

    await execute(
      `UPDATE dbo.submission_values SET value = @value
       WHERE submission_id = @submissionId AND field_id = @fieldId`,
      params
    );
    await execute(
      `INSERT INTO dbo.submission_values (submission_id, field_id, value)
       SELECT @submissionId, @fieldId, @value
        WHERE NOT EXISTS (
          SELECT 1 FROM dbo.submission_values
           WHERE submission_id = @submissionId AND field_id = @fieldId
        )`,
      params
    );
  }

  // Touch the submission's updated_at so the list orders reflect the change.
  await execute(
    `UPDATE dbo.submissions SET updated_at = SYSUTCDATETIME() WHERE id = @id`,
    { id: submissionId }
  );

  // Staff-only save: record which staff member saved these fields and when, so
  // the detail page can display an audit line. Only applies to explicit
  // staff-only batches (not general parent-field edits).
  if (opts?.staffOnly && opts.updaterId !== undefined) {
    await execute(
      `UPDATE dbo.submissions
       SET staff_fields_updated_by = @updaterId,
           staff_fields_updated_at = SYSUTCDATETIME(),
           updated_at = SYSUTCDATETIME()
       WHERE id = @id`,
      { id: submissionId, updaterId: opts.updaterId }
    );
  }
}

// -----------------------------------------------------------------------------
// Submission ad-hoc staff-only fields
// -----------------------------------------------------------------------------
export interface AdhocFieldRow {
  id: number;
  submission_id: number;
  label: string;
  type: string;
  options: string[] | null;
  value: string | number | boolean | string[] | null;
  sort_order: number;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
}

interface RawAdhocRow {
  id: number;
  submission_id: number;
  label: string;
  type: string;
  options: string | null;
  value: string | null;
  sort_order: number;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
}

// Parse stored JSON-string options (same rule as form_fields.options).
function parseAdhocOptions(raw: string | null): string[] | null {
  if (raw == null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

// Serialize a scalar/array value into the storage format (same as submission values).
function serializeValue(value: string | number | boolean | string[] | null): string | null {
  if (value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "1" : "0";
  return JSON.stringify(value);
}

export async function listAdhocFields(submissionId: number): Promise<AdhocFieldRow[]> {
  const rows = await execute<RawAdhocRow>(`
    SELECT id, submission_id, label, type, options, value, sort_order, created_by, created_at, updated_at
    FROM dbo.submission_adhoc_fields
    WHERE submission_id = @submissionId
    ORDER BY sort_order, id`, { submissionId });

  return rows.map((r) => ({ ...r, options: parseAdhocOptions(r.options) }));
}

export async function getAdhocField(id: number): Promise<AdhocFieldRow | null> {
  const rows = await execute<RawAdhocRow>(`
    SELECT id, submission_id, label, type, options, value, sort_order, created_by, created_at, updated_at
    FROM dbo.submission_adhoc_fields
    WHERE id = @id`, { id });
  return rows[0] ? { ...rows[0], options: parseAdhocOptions(rows[0].options) } : null;
}

export async function createAdhocField(input: {
  submissionId: number;
  label: string;
  type: string;
  options: string[] | null;
  value: string | number | boolean | string[] | null;
  sortOrder: number;
  createdBy: number | null;
}): Promise<AdhocFieldRow> {
  const rows = await execute<RawAdhocRow>(
    dialect().insertReturning({
      table: "submission_adhoc_fields",
      columns: ["submission_id", "label", "type", "options", "value", "sort_order", "created_by"],
      returning: [
        "id",
        "submission_id",
        "label",
        "type",
        "options",
        "value",
        "sort_order",
        "created_by",
        "created_at",
        "updated_at",
      ],
      values: "@submissionId, @label, @type, @options, @value, @sortOrder, @createdBy",
    }),
    {
      submissionId: input.submissionId,
      label: input.label,
      type: input.type,
      options: input.options && input.options.length ? JSON.stringify(input.options) : null,
      value: serializeValue(input.value),
      sortOrder: input.sortOrder,
      createdBy: input.createdBy,
    });
  const created = rows[0];
  const detailed = await getAdhocField(created.id);
  if (!detailed) throw new Error("Failed to read back created ad-hoc field");
  return detailed;
}

// -----------------------------------------------------------------------------
// Promote a captured field to a real form field
// (docs/plans/google-form-undefined-fields.md §11 — the escalation path)
// -----------------------------------------------------------------------------
// A Google Form question that matched no designer field is captured as a
// per-submission ad-hoc row so the answer is not lost. Once the same question
// keeps arriving, an admin wants it to BE a field. This does that in one move:
//
//   1. create the `form_fields` row — which is all that is needed for every
//      FUTURE response to be matched to it, because the capture path matches
//      normalised question titles against field labels;
//   2. move the captured answer(s) into `submission_values`: THIS submission, and
//      every other submission of the same form carrying the same question title.
//      That backfill is the whole point — it makes "define the field after the
//      fact" as good as defining it upfront;
//   3. delete the ad-hoc rows it migrated, so the answer is not shown twice.
//
// Matching goes through `adhocRowsMatchingLabel`, so promotion selects exactly
// the rows capture would have matched against a field with this label.
//
// ★ Ordering: values are inserted BEFORE the ad-hoc rows are deleted. A failure
// between the two leaves the answer in both places — visible, and fixable by
// hand. The reverse order would lose it, with nothing to recover from.
//
// ★ Deliberately not wrapped in a transaction. No other multi-statement write in
// this module is (see `createSubmission`), and every residual state described
// above is benign and self-evident, whereas a half-applied transaction would
// need a recovery path of its own.
export async function promoteAdhocFieldToFormField(params: {
  submissionId: number;
  formId: number;
  adhocFieldId: number;
  type?: FieldType;
  options?: string[] | null;
  required?: boolean;
  staffOnly?: boolean;
  backfill?: boolean;
}): Promise<{ field: FormField; migrated: number }> {
  const captured = await getAdhocField(params.adhocFieldId);
  if (!captured || Number(captured.submission_id) !== Number(params.submissionId)) {
    throw new Error("Ad-hoc field not found on this submission");
  }

  // Append after everything the designer already has, so promoting never
  // reorders the fields a parent has got used to.
  const maxRows = await execute<{ max_sort: number | string | null }>(
    `SELECT MAX(sort_order) AS max_sort FROM dbo.form_fields WHERE form_id = @formId`,
    { formId: params.formId }
  );
  const maxSort = Number(maxRows[0]?.max_sort ?? -1);
  const nextSort = Number.isFinite(maxSort) ? maxSort + 1 : 0;

  const inserted = await execute<{ id: number }>(
    dialect().insertReturning({
      table: "form_fields",
      columns: [
        "form_id",
        "label",
        "type",
        "options",
        "required",
        "staff_only",
        "sort_order",
        "placeholder",
        "roles",
      ],
      returning: ["id"],
      values: "@formId, @label, @type, @options, @required, @staffOnly, @sortOrder, NULL, NULL",
    }),
    {
      formId: params.formId,
      // The captured label already fits NVARCHAR(200) — capture truncated it on
      // the way in — but slice defensively so a hand-edited row cannot turn a
      // promotion into a 500.
      label: captured.label.slice(0, 200),
      type: params.type ?? captured.type,
      options: params.options && params.options.length ? JSON.stringify(params.options) : null,
      required: params.required ?? false,
      staffOnly: params.staffOnly ?? false,
      sortOrder: nextSort,
    }
  );
  const newFieldId = Number(inserted[0]?.id);
  if (!Number.isFinite(newFieldId)) {
    throw new Error("Failed to create the form field while promoting");
  }

  // Read the row back through the normal reader, so `options`/`roles` come out in
  // the shape every API contract promises (`string[] | null`) instead of as the
  // raw JSON strings the INSERT wrote.
  const created = (await listFormFields(params.formId)).find((f) => Number(f.id) === newFieldId);
  if (!created) throw new Error("Failed to read back the promoted form field");

  // Every ad-hoc row on this form, so the backfill set can be decided by label
  // rather than by a second, drifting case-folding rule in SQL.
  const rows = await execute<{
    id: number;
    submission_id: number;
    label: string;
    value: string | null;
  }>(
    `SELECT af.id, af.submission_id, af.label, af.value
       FROM dbo.submission_adhoc_fields af
       JOIN dbo.submissions s ON s.id = af.submission_id
      WHERE s.form_id = @formId`,
    { formId: params.formId }
  );

  const candidates =
    params.backfill === false
      ? rows.filter((r) => Number(r.submission_id) === Number(params.submissionId))
      : rows;
  const matches = adhocRowsMatchingLabel(candidates, captured.label);

  for (const r of matches) {
    await execute(
      `INSERT INTO dbo.submission_values (submission_id, field_id, value)
       VALUES (@submissionId, @fieldId, @value)`,
      { submissionId: Number(r.submission_id), fieldId: newFieldId, value: r.value }
    );
    await deleteAdhocField(Number(r.id));
  }

  return { field: created, migrated: matches.length };
}

export async function updateAdhocField(
  id: number,
  input: {
    label: string;
    type: string;
    options: string[] | null;
    value: string | number | boolean | string[] | null;
  }
): Promise<AdhocFieldRow | null> {
  await execute(`
    UPDATE dbo.submission_adhoc_fields
    SET label = @label, type = @type, options = @options, value = @value,
        updated_at = SYSUTCDATETIME()
    WHERE id = @id`,
    {
      id,
      label: input.label,
      type: input.type,
      options: input.options && input.options.length ? JSON.stringify(input.options) : null,
      value: serializeValue(input.value),
    });
  return getAdhocField(id);
}

export async function deleteAdhocField(id: number): Promise<void> {
  await execute(`DELETE FROM dbo.submission_adhoc_fields WHERE id = @id`, { id });
}

// -----------------------------------------------------------------------------
// Export helpers
// -----------------------------------------------------------------------------
export interface ExportColumn {
  key: string;
  label: string;
  staff_only: boolean;
  // Roles that may access this column when it is staff-only. NULL for public.
  roles: string[] | null;
  // The field's control type and option list, carried on the column so a client
  // can render a value and pick the right editor from `/api/export/preview`
  // alone. The Submissions grid used to read these from GET /api/forms/:id,
  // which is admin-only — staff and School Contacts need the same grid now, so
  // the metadata travels with the columns instead. The CSV/XLSX/PDF writers
  // read key/label and ignore these.
  type: string;
  options: string[] | null;
}

export async function getExportColumns(formId: number): Promise<ExportColumn[]> {
  const rows = await execute<{
    id: number;
    label: string;
    type: string;
    options: string | null;
    staff_only: boolean;
    roles: string | null;
  }>(
    `SELECT id, label, type, options, staff_only, roles
       FROM dbo.form_fields WHERE form_id = @formId ORDER BY sort_order`,
    { formId }
  );
  const columns = rows.map((r) => ({
    key: `field_${r.id}`,
    label: r.label,
    staff_only: Boolean(r.staff_only),
    roles: parseFormFieldRoles(r.roles),
    type: r.type,
    options: parseFormFieldOptions(r.options),
  }));

  // Group the staff-only columns at the bottom, each group keeping the form's own
  // `sort_order` (a stable partition — filter, not sort, so equal keys can't
  // shuffle). Every column list in the app is read from here: the Reports column
  // picker and preview grid, the Submissions export drawer, the CSV/XLSX/PDF
  // writers, and the form's default view-columns. Ordering here is therefore what
  // keeps the picker, the grid, and the exported file in the same order instead of
  // staff-only columns being interleaved with the public ones.
  return [...columns.filter((c) => !c.staff_only), ...columns.filter((c) => c.staff_only)];
}

// -----------------------------------------------------------------------------
// View Columns config (Submissions grid display, per-user per-form).
// Deliberately separate from getExportColumns — the Export feature must stay
// unchanged. This config only controls which columns the on-screen grid shows.
//
// Stored per (user, form) in dbo.user_form_view_columns, not on dbo.forms. The
// grid is shown to admins, staff AND School Contacts, so a single per-form
// value would mean whichever of them saved last silently rewrote everyone
// else's columns. Per-user also matches what people expect a column picker to
// do. dbo.forms.view_columns survives only as the source of the one-time
// backfill in the migration ladder.
// -----------------------------------------------------------------------------
// Base grid columns are a client-side rendering concern: they come from
// /api/submissions, not from the export preview, so the server never enumerates
// them and has no list to validate against. It only needs to tell a standard
// column's key apart from a field's, which the `base_` prefix does. An unknown
// `base_*` key is stored and then ignored by the client — harmless, and far
// better than a duplicated allow-list here that could drift from the grid.
// (Contrast `field_N`, which the server does own and validates against the
// form's real fields.)
const BASE_COLUMN_KEY = /^base_[a-z0-9_]+$/;

export interface ViewColumnsConfig {
  columns: ExportColumn[];
  viewKeys: string[];
  // The standard grid columns this user has turned OFF, by key. Stored as the
  // *hidden* set rather than the shown set deliberately: absence then means
  // "shown", which is what makes every config written before the base columns
  // were hideable still read correctly (nothing was hidden), and what makes a
  // base column added later default to on rather than silently missing.
  hiddenBase: string[];
  // Whether this form has an explicitly saved selection. `false` means nobody
  // has ever chosen (view_columns is NULL/unreadable), which is what lets a
  // caller apply its own default — e.g. the Submissions grid defaulting to the
  // staff-only columns rather than to every column.
  configured: boolean;
}

// Read the form's field columns + the stored view_columns preference.
//
// Three distinct cases, which callers depend on being distinguishable:
//   * view_columns is NULL / absent / unparseable -> not configured. Returns
//     every column key so an unconfigured grid falls back to showing everything
//     (the original safety rule).
//   * view_columns is a stored empty array -> configured with an empty
//     selection. Returns `viewKeys: []`. The caller decides what an empty
//     selection means; it must NOT be silently widened to "all", or a user who
//     unchecks every column would find them all back on the next visit.
//   * view_columns is a non-empty array -> the normalized keys. Configured keys
//     that no longer match an existing field (deleted fields) are dropped so the
//     config never references ghosts; if every entry was a ghost the selection
//     would silently become empty, so it falls back to all columns instead.
//
// There are also two readable *shapes*, told apart at parse time below:
//   * a bare array of field ids — everything written before the standard columns
//     became hideable, and the compact form field ids were always stored in.
//     Nothing was hidden, so `hiddenBase` is empty and the grid shows them all.
//   * an object { fields, hidden } — the current shape, carrying the hidden
//     standard columns alongside the same field ids.
// Both are accepted and neither is rewritten on read, so no migration is needed:
// a row keeps whatever shape it was written as until its owner next saves.
export async function getViewColumnsConfig(
  formId: number,
  userId: number
): Promise<ViewColumnsConfig> {
  const columns = await getExportColumns(formId);
  const allKeys = columns.map((c) => c.key);
  const rows = await execute<{ columns: string | null }>(
    `SELECT columns FROM dbo.user_form_view_columns
      WHERE form_id = @formId AND user_id = @userId`,
    { formId, userId }
  );
  const raw = rows[0]?.columns ?? null;
  if (!raw) {
    return { columns, viewKeys: allKeys, hiddenBase: [], configured: false };
  }
  let stored: unknown[] = [];
  let base: unknown[] = [];
  let parsedOk = false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      stored = parsed;
      parsedOk = true;
    } else if (parsed && typeof parsed === "object") {
      const obj = parsed as { fields?: unknown; hidden?: unknown };
      stored = Array.isArray(obj.fields) ? obj.fields : [];
      base = Array.isArray(obj.hidden) ? obj.hidden : [];
      parsedOk = true;
    }
  } catch {
    parsedOk = false;
  }
  if (!parsedOk) {
    return { columns, viewKeys: allKeys, hiddenBase: [], configured: false };
  }
  const hiddenBase = base.filter(
    (k): k is string => typeof k === "string" && BASE_COLUMN_KEY.test(k)
  );
  if (stored.length === 0) {
    return { columns, viewKeys: [], hiddenBase, configured: true };
  }
  // Normalize each stored entry to its `field_N` key. The stored array may
  // contain numeric ids (e.g. 10 -> field_10, as written by setViewColumns) or
  // already-normalized `field_N` strings. Unparseable/ghost entries are skipped.
  const existing = new Set(allKeys);
  const toKey = (k: unknown): string | null => {
    if (typeof k === "number" && Number.isInteger(k) && k >= 1) return `field_${k}`;
    if (typeof k === "string") {
      const m = k.match(/^field_(\d+)$/);
      if (m) return `field_${m[1]}`;
      if (/^\d+$/.test(k)) return `field_${Number(k)}`;
    }
    return null;
  };
  const viewKeys = stored
    .map(toKey)
    .filter((k): k is string => k !== null && existing.has(k));
  if (viewKeys.length === 0) {
    return { columns, viewKeys: allKeys, hiddenBase, configured: true };
  }
  return { columns, viewKeys, hiddenBase, configured: true };
}

// Persist one user's column selection for one form. viewKeys are `field_N`
// strings; stored as the JSON object { fields: [1,3,4], hidden: ["base_status"] }
// — the field ids as numbers, exactly as the array-only shape stored them, which
// is why an older row and a newer one normalize identically.
//
// `hiddenBase` holds the standard grid columns the user turned off. An empty
// array rather than an absent key, so "nothing hidden" is explicit and the
// reader never has to distinguish the two.
//
// An empty selection is stored as `{ fields: [] }`, NOT NULL. NULL means "never
// configured" and reads back as "show everything", so collapsing an empty
// selection to NULL would resurrect every column the user just turned off. The
// JSON string is truthy, so it survives the `if (!raw)` check above.
//
// Scoped by (user_id, form_id), so this can only ever write the caller's own
// row — it is not possible for one user's save to overwrite another's.
//
// Note this no longer touches dbo.forms.updated_at. It used to, because the
// selection was a column on the form; that also had the side effect of moving
// the form to the top of the admin Forms list every time someone opened and
// closed the column picker.
export async function setViewColumns(
  formId: number,
  userId: number,
  viewKeys: string[],
  hiddenBase: string[] = []
): Promise<void> {
  const ids = viewKeys
    .map((k) => k.match(/^field_(\d+)$/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .map((m) => Number(m[1]));
  await execute(dialect().upsertUserFormViewColumns(), {
    userId,
    formId,
    value: JSON.stringify({
      fields: ids,
      hidden: hiddenBase.filter((k) => BASE_COLUMN_KEY.test(k)),
    }),
  });
}

// -----------------------------------------------------------------------------
// Saved Reports views (dbo.report_views)
//
// A view belongs to exactly one user — every read and mutation is scoped by
// user_id in the WHERE clause, so a caller can never touch another user's row
// even if they guess the id.
// -----------------------------------------------------------------------------
export interface ReportViewRow {
  id: number;
  user_id: number;
  organization_id: number | null;
  name: string;
  form_id: number;
  // Parsed from the stored JSON. `filters` is an object (possibly empty);
  // `columns` is a `field_N` array or null meaning "all visible columns".
  filters: Record<string, unknown>;
  columns: string[] | null;
  format: string;
  is_default: boolean;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface RawReportViewRow {
  id: number;
  user_id: number;
  organization_id: number | null;
  name: string;
  form_id: number;
  filters: string | null;
  columns: string | null;
  format: string;
  is_default: boolean;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const REPORT_VIEW_COLUMNS = `id, user_id, organization_id, name, form_id, filters, columns,
        format, is_default, last_used_at, created_at, updated_at`;

function parseJsonRecord(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through — a corrupt blob degrades to "no filters"
  }
  return {};
}

function parseJsonKeyArray(raw: string | null): string[] | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const keys = parsed.filter((k): k is string => typeof k === "string" && /^field_\d+$/.test(k));
      return keys.length ? keys : null;
    }
  } catch {
    // fall through
  }
  return null;
}

function toReportViewRow(r: RawReportViewRow): ReportViewRow {
  return {
    ...r,
    filters: parseJsonRecord(r.filters),
    columns: parseJsonKeyArray(r.columns),
    is_default: Boolean(r.is_default),
  };
}

export async function listReportViews(userId: number): Promise<ReportViewRow[]> {
  const rows = await execute<RawReportViewRow>(
    `SELECT ${REPORT_VIEW_COLUMNS} FROM dbo.report_views
     WHERE user_id = @userId
     ORDER BY is_default DESC, COALESCE(last_used_at, updated_at) DESC, name ASC`,
    { userId }
  );
  return rows.map(toReportViewRow);
}

export async function getReportView(id: number, userId: number): Promise<ReportViewRow | null> {
  const rows = await execute<RawReportViewRow>(
    `SELECT ${REPORT_VIEW_COLUMNS} FROM dbo.report_views
     WHERE id = @id AND user_id = @userId`,
    { id, userId }
  );
  return rows[0] ? toReportViewRow(rows[0]) : null;
}

// Look up a view by its (user-unique) name — used to return a friendly 409
// instead of letting the unique index throw a raw SQL error.
export async function findReportViewByName(
  userId: number,
  name: string
): Promise<ReportViewRow | null> {
  const rows = await execute<RawReportViewRow>(
    `SELECT ${REPORT_VIEW_COLUMNS} FROM dbo.report_views
     WHERE user_id = @userId AND name = @name`,
    { userId, name }
  );
  return rows[0] ? toReportViewRow(rows[0]) : null;
}

async function clearDefaultReportView(userId: number): Promise<void> {
  await execute(
    `UPDATE dbo.report_views SET is_default = 0, updated_at = SYSUTCDATETIME()
     WHERE user_id = @userId AND is_default = 1`,
    { userId }
  );
}

export async function createReportView(input: {
  userId: number;
  organizationId: number | null;
  name: string;
  formId: number;
  filters: Record<string, unknown>;
  columns: string[] | null;
  format: string;
  isDefault: boolean;
}): Promise<ReportViewRow> {
  if (input.isDefault) await clearDefaultReportView(input.userId);
  const rows = await execute<{ id: number }>(
    dialect().insertReturning({
      table: "report_views",
      columns: [
        "user_id",
        "organization_id",
        "name",
        "form_id",
        "filters",
        "columns",
        "format",
        "is_default",
      ],
      returning: ["id"],
      values: "@userId, @organizationId, @name, @formId, @filters, @columns, @format, @isDefault",
    }),
    {
      userId: input.userId,
      organizationId: input.organizationId,
      name: input.name,
      formId: input.formId,
      filters: JSON.stringify(input.filters ?? {}),
      columns: input.columns && input.columns.length ? JSON.stringify(input.columns) : null,
      format: input.format,
      isDefault: input.isDefault,
    }
  );
  const created = await getReportView(rows[0].id, input.userId);
  if (!created) throw new Error("Failed to load the created report view");
  return created;
}

export async function updateReportView(
  id: number,
  userId: number,
  patch: {
    name?: string;
    formId?: number;
    filters?: Record<string, unknown>;
    columns?: string[] | null;
    format?: string;
    isDefault?: boolean;
  }
): Promise<ReportViewRow | null> {
  if (patch.isDefault) await clearDefaultReportView(userId);

  const sets: string[] = ["updated_at = SYSUTCDATETIME()"];
  const p: Record<string, unknown> = { id, userId };
  if (patch.name !== undefined) {
    sets.push("name = @name");
    p.name = patch.name;
  }
  if (patch.formId !== undefined) {
    sets.push("form_id = @formId");
    p.formId = patch.formId;
  }
  if (patch.filters !== undefined) {
    sets.push("filters = @filters");
    p.filters = JSON.stringify(patch.filters ?? {});
  }
  if (patch.columns !== undefined) {
    sets.push("columns = @columns");
    p.columns = patch.columns && patch.columns.length ? JSON.stringify(patch.columns) : null;
  }
  if (patch.format !== undefined) {
    sets.push("format = @format");
    p.format = patch.format;
  }
  if (patch.isDefault !== undefined) {
    sets.push("is_default = @isDefault");
    p.isDefault = patch.isDefault;
  }

  const updated = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "report_views",
      set: sets.join(", "),
      where: "id = @id AND user_id = @userId",
      returning: ["id"],
    }),
    p
  );
  if (!updated[0]) return null;
  return getReportView(id, userId);
}

export async function deleteReportView(id: number, userId: number): Promise<boolean> {
  const rows = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "report_views",
      where: "id = @id AND user_id = @userId",
      returning: ["id"],
    }),
    { id, userId }
  );
  return rows.length > 0;
}

export async function setDefaultReportView(id: number, userId: number): Promise<ReportViewRow | null> {
  const existing = await getReportView(id, userId);
  if (!existing) return null;
  await execute(
    `UPDATE dbo.report_views
     SET is_default = CASE WHEN id = @id THEN 1 ELSE 0 END, updated_at = SYSUTCDATETIME()
     WHERE user_id = @userId`,
    { id, userId }
  );
  return getReportView(id, userId);
}

// Stamp "last used" so the Reports page can auto-apply the most recent view.
export async function touchReportView(id: number, userId: number): Promise<void> {
  await execute(
    `UPDATE dbo.report_views SET last_used_at = SYSUTCDATETIME() WHERE id = @id AND user_id = @userId`,
    { id, userId }
  );
}

// -----------------------------------------------------------------------------
// Saved field Views (dbo.field_views) — docs/plans/views-page.md
//
// A View is SHARED by the organization (every admin in the org sees and can open
// every View), so every read and write is scoped by `organization_id`, not by
// `user_id`. `public_id` is the stable handle in the View's link
// (`/admin/views/:publicId`); `created_by` records who made it (display only).
// -----------------------------------------------------------------------------
export interface FieldViewRow {
  id: number;
  public_id: string;
  organization_id: number;
  name: string;
  form_id: number;
  // Parsed from the stored JSON array; [] when the blob is empty/corrupt.
  conditions: FieldCondition[];
  created_by: number | null;
  is_default: boolean;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface RawFieldViewRow {
  id: number;
  public_id: string;
  organization_id: number;
  name: string;
  form_id: number;
  conditions: string | null;
  created_by: number | null;
  is_default: boolean;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const FIELD_VIEW_COLUMNS = `id, public_id, organization_id, name, form_id, conditions,
        created_by, is_default, last_used_at, created_at, updated_at`;

function parseFieldConditions(raw: string | null): FieldCondition[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: FieldCondition[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const c = item as Record<string, unknown>;
      const fieldId = Number(c.field_id);
      const op = String(c.op ?? "");
      if (!Number.isInteger(fieldId) || fieldId <= 0) continue;
      if (!(FIELD_CONDITION_OPS as readonly string[]).includes(op)) continue;
      const value = c.value === null || c.value === undefined ? null : String(c.value);
      out.push({ field_id: fieldId, op: op as FieldConditionOp, value });
    }
    return out;
  } catch {
    return [];
  }
}

function toFieldViewRow(r: RawFieldViewRow): FieldViewRow {
  return {
    ...r,
    organization_id: Number(r.organization_id),
    form_id: Number(r.form_id),
    created_by: r.created_by === null || r.created_by === undefined ? null : Number(r.created_by),
    conditions: parseFieldConditions(r.conditions),
    is_default: Boolean(r.is_default),
  };
}

// An opaque, URL-safe handle for the View's link. Not the numeric id (guessable)
// and not the name (a rename would break a shared link). 8 base-32 characters.
export function generateFieldViewPublicId(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 chars, no 0/O/1/I
  let out = "";
  for (let i = 0; i < 8; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return `VW-${out}`;
}

export async function listFieldViews(organizationId: number): Promise<FieldViewRow[]> {
  const rows = await execute<RawFieldViewRow>(
    `SELECT ${FIELD_VIEW_COLUMNS} FROM dbo.field_views
     WHERE organization_id = @organizationId
     ORDER BY is_default DESC, COALESCE(last_used_at, updated_at) DESC, name ASC`,
    { organizationId }
  );
  return rows.map(toFieldViewRow);
}

export async function getFieldViewByPublicId(
  publicId: string,
  organizationId: number
): Promise<FieldViewRow | null> {
  const rows = await execute<RawFieldViewRow>(
    `SELECT ${FIELD_VIEW_COLUMNS} FROM dbo.field_views
     WHERE public_id = @publicId AND organization_id = @organizationId`,
    { publicId, organizationId }
  );
  return rows[0] ? toFieldViewRow(rows[0]) : null;
}

export async function findFieldViewByName(
  organizationId: number,
  name: string
): Promise<FieldViewRow | null> {
  const rows = await execute<RawFieldViewRow>(
    `SELECT ${FIELD_VIEW_COLUMNS} FROM dbo.field_views
     WHERE organization_id = @organizationId AND name = @name`,
    { organizationId, name }
  );
  return rows[0] ? toFieldViewRow(rows[0]) : null;
}

async function clearDefaultFieldView(organizationId: number): Promise<void> {
  await execute(
    `UPDATE dbo.field_views SET is_default = 0, updated_at = SYSUTCDATETIME()
     WHERE organization_id = @organizationId AND is_default = 1`,
    { organizationId }
  );
}

export async function createFieldView(input: {
  organizationId: number;
  name: string;
  formId: number;
  conditions: FieldCondition[];
  createdBy: number | null;
  isDefault: boolean;
}): Promise<FieldViewRow> {
  if (input.isDefault) await clearDefaultFieldView(input.organizationId);
  const publicId = generateFieldViewPublicId();
  const rows = await execute<{ id: number }>(
    dialect().insertReturning({
      table: "field_views",
      columns: [
        "public_id",
        "organization_id",
        "name",
        "form_id",
        "conditions",
        "created_by",
        "is_default",
      ],
      returning: ["id"],
      values: "@publicId, @organizationId, @name, @formId, @conditions, @createdBy, @isDefault",
    }),
    {
      publicId,
      organizationId: input.organizationId,
      name: input.name,
      formId: input.formId,
      conditions: JSON.stringify(input.conditions ?? []),
      createdBy: input.createdBy,
      isDefault: input.isDefault,
    }
  );
  const created = await getFieldViewByPublicId(publicId, input.organizationId);
  if (!created) throw new Error("Failed to load the created view");
  return created;
}

export async function updateFieldView(
  publicId: string,
  organizationId: number,
  patch: {
    name?: string;
    formId?: number;
    conditions?: FieldCondition[];
    isDefault?: boolean;
  }
): Promise<FieldViewRow | null> {
  if (patch.isDefault) await clearDefaultFieldView(organizationId);

  const sets: string[] = ["updated_at = SYSUTCDATETIME()"];
  const p: Record<string, unknown> = { publicId, organizationId };
  if (patch.name !== undefined) {
    sets.push("name = @name");
    p.name = patch.name;
  }
  if (patch.formId !== undefined) {
    sets.push("form_id = @formId");
    p.formId = patch.formId;
  }
  if (patch.conditions !== undefined) {
    sets.push("conditions = @conditions");
    p.conditions = JSON.stringify(patch.conditions ?? []);
  }
  if (patch.isDefault !== undefined) {
    sets.push("is_default = @isDefault");
    p.isDefault = patch.isDefault;
  }

  const updated = await execute<{ id: number }>(
    dialect().updateReturning({
      table: "field_views",
      set: sets.join(", "),
      where: "public_id = @publicId AND organization_id = @organizationId",
      returning: ["id"],
    }),
    p
  );
  if (!updated[0]) return null;
  return getFieldViewByPublicId(publicId, organizationId);
}

export async function deleteFieldView(publicId: string, organizationId: number): Promise<boolean> {
  const rows = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "field_views",
      where: "public_id = @publicId AND organization_id = @organizationId",
      returning: ["id"],
    }),
    { publicId, organizationId }
  );
  return rows.length > 0;
}

export async function setDefaultFieldView(
  publicId: string,
  organizationId: number
): Promise<FieldViewRow | null> {
  const existing = await getFieldViewByPublicId(publicId, organizationId);
  if (!existing) return null;
  await execute(
    `UPDATE dbo.field_views
     SET is_default = CASE WHEN public_id = @publicId THEN 1 ELSE 0 END, updated_at = SYSUTCDATETIME()
     WHERE organization_id = @organizationId`,
    { publicId, organizationId }
  );
  return getFieldViewByPublicId(publicId, organizationId);
}

export async function touchFieldView(publicId: string, organizationId: number): Promise<void> {
  await execute(
    `UPDATE dbo.field_views SET last_used_at = SYSUTCDATETIME()
     WHERE public_id = @publicId AND organization_id = @organizationId`,
    { publicId, organizationId }
  );
}

// -----------------------------------------------------------------------------
// System Messages
//
// Admin-authored notices shown to everyone in one organization until each person
// closes them out. See docs/plans/system-messages.md.
//
// Two rules apply to every read below and are not repeated in each comment:
//
//   1. Every `system_messages` read is scoped by `organization_id`. A message is
//      one organization's prose; the two tenants share the `schools` table, so a
//      typo'd WHERE here would show Academics' notice to Technology Services.
//   2. Every `system_message_dismissals` read or write is scoped by `user_id`.
//      "Closed" is per person, never per organization — a dismissal written
//      against the wrong user silently hides a notice somebody has not read.
//
// `system_message_dismissals` deliberately has NO foreign key to
// `system_messages`, so nothing here can rely on a cascade; the rows for a
// deleted message are removed explicitly in `deleteSystemMessage`.
// -----------------------------------------------------------------------------

/** The projected columns for every read. Kept in one place so a new column cannot
 *  be added to the table and missed by one of the four readers. */
const SYSTEM_MESSAGE_COLUMNS =
  "id, organization_id, title, body, active, audience, created_by, created_at, updated_at";

/** The same list qualified with the `m` alias, for the joined/aliased reads. */
const SYSTEM_MESSAGE_COLUMNS_M =
  "m.id, m.organization_id, m.title, m.body, m.active, m.audience, m.created_by, m.created_at, m.updated_at";

/** A row as the DATABASE hands it back: `audience` is a JSON string, not an array. */
interface RawSystemMessage extends Omit<SystemMessage, "audience"> {
  audience: string | null;
}

/** Turn a raw row into the API shape. The ONLY place `audience` is parsed, so no
 *  caller can forget to and no caller can parse it a second, different way. */
function toSystemMessage(row: RawSystemMessage): SystemMessage {
  return { ...row, audience: messageAudienceRoles(row.audience) };
}

/**
 * The LIKE pattern that matches one role inside a stored JSON array.
 *
 * The stored form is `["admin","staff"]`, so the quoted token `"staff"` cannot
 * be confused with a role whose name merely CONTAINS it — the closing quote has
 * to follow immediately. The three LIKE metacharacters are still escaped rather
 * than left to luck, because `cdm_contact` contains an underscore, which in LIKE
 * matches any single character. `role` always comes from the `ROLES` enum (it is
 * validated by Zod before it ever reaches here), so this is belt-and-braces, not
 * the actual safety mechanism — the enum is.
 *
 * `ESCAPE '\'` is written in the SQL as a single backslash; in this template
 * literal it has to be doubled, which is a JavaScript detail, not a SQL one.
 *
 * Exported so `system-messages.test.ts` can assert the escaping rather than
 * describe it. The claim it carries — that `cdm_contact`'s underscore is
 * escaped, and that the surrounding quotes stop `staff` matching a role that
 * merely ends in it — is not visible from any other layer: a wrong pattern
 * returns a PLAUSIBLE row set, so nothing else in the app fails.
 */
export function audienceLikePattern(role: string): string {
  const escaped = role.replace(/[\\%_]/g, (c) => `\\${c}`);
  return `%"${escaped}"%`;
}

/**
 * Every message in one organization, newest first — the admin grid.
 *
 * Deliberately unfiltered by `active`: the admin panel has to show an inactive
 * message in order to switch it back on, and "everything that exists" is the only
 * list that can be reconciled against the table.
 */
export async function listSystemMessages(organizationId: number): Promise<SystemMessage[]> {
  const rows = await execute<RawSystemMessage>(
    `SELECT ${SYSTEM_MESSAGE_COLUMNS}
       FROM dbo.system_messages
      WHERE organization_id = @organizationId
      ORDER BY created_at DESC, id DESC`,
    { organizationId }
  );
  return rows.map(toSystemMessage);
}

/**
 * The messages one user has NOT closed out yet, newest first, capped at three.
 *
 * The cap is applied HERE, in the query, and not in the client. Slicing in the
 * client (`rows.slice(0, 3)`) is a correctness bug rather than a layout choice:
 * the API would answer "here are all your messages" and the caller would quietly
 * deny the existence of the ones past the third, which is the same shape as
 * `list.slice(0, N).filter(pred)` filtering a capped list.
 *
 * `SELECT TOP 3` is SQL Server-only and `driver/libsql.test.ts` bans `TOP n` from
 * shared files, so the row window goes through the `selectPage` dialect builder
 * — the one place that already knows the two spellings
 * (`OFFSET/FETCH` vs `LIMIT/OFFSET`).
 *
 * `created_at DESC, id DESC` is a TOTAL order: an admin can add two messages
 * inside the same millisecond, and without the tie-breaker the database is free
 * to return them in a different sequence for the page than for the count.
 *
 * `NOT EXISTS` rather than `NOT IN`: `NOT IN (SELECT user_id ...)` over a column
 * that could ever hold NULL evaluates to UNKNOWN and returns no rows at all.
 *
 * The audience filter is in this WHERE and NOT applied to the returned rows. The
 * cap is three, so filtering afterwards would mean a staff user is shown fewer
 * than three notices while a fourth they are entitled to see sits unreturned
 * behind the cap — the `list.slice(0, N).filter(pred)` bug, one layer down. The
 * predicate therefore has to be part of the same statement the cap applies to,
 * and the route must hand it the viewer's role.
 *
 * NULL `audience` is "everyone" (see schema.messageAudienceRoles), so the NULL
 * arm is what keeps a message created before audiences existed visible. An
 * explicit '[]' matches neither arm — correctly, because it means nobody.
 */
export async function listActiveSystemMessagesForUser(
  organizationId: number,
  userId: number,
  viewerRole: string
): Promise<SystemMessage[]> {
  const rows = await execute<RawSystemMessage>(
    dialect().selectPage({
      select: SYSTEM_MESSAGE_COLUMNS_M,
      from: "dbo.system_messages m",
      where: `WHERE m.organization_id = @organizationId
        AND m.active = 1
        AND NOT EXISTS (SELECT 1 FROM dbo.system_message_dismissals d
                         WHERE d.message_id = m.id AND d.user_id = @userId)
        AND (m.audience IS NULL OR m.audience LIKE @audiencePattern ESCAPE '\\')`,
      orderBy: "m.created_at DESC, m.id DESC",
    }),
    // pageSize is the cap. It is a constant, not a parameter, so it cannot be
    // widened by a caller and cannot drift between the two dialects.
    { organizationId, userId, pageSize: 3, offset: 0, audiencePattern: audienceLikePattern(viewerRole) }
  );
  return rows.map(toSystemMessage);
}

/**
 * One message, scoped to its organization.
 *
 * Returns `null` when the message does not exist OR belongs to another
 * organization — the two are deliberately indistinguishable, because "that id
 * exists but is not yours" is itself a disclosure.
 */
export async function getSystemMessage(
  id: number,
  organizationId: number
): Promise<SystemMessage | null> {
  const rows = await execute<RawSystemMessage>(
    `SELECT ${SYSTEM_MESSAGE_COLUMNS}
       FROM dbo.system_messages
      WHERE id = @id AND organization_id = @organizationId`,
    { id, organizationId }
  );
  return rows[0] ? toSystemMessage(rows[0]) : null;
}

/**
 * Serialize an audience for storage.
 *
 * `null` stays NULL — that is the stored meaning of "every role", and collapsing
 * it to a string would make it indistinguishable from a real selection. An empty
 * array is stored as the literal '[]' and must NOT be collapsed to NULL, because
 * '[]' means nobody; the difference is one row an admin can still act on versus
 * a notice that silently becomes public to every role.
 */
function serializeAudience(audience: string[] | null): string | null {
  return audience === null ? null : JSON.stringify(audience);
}

/**
 * Create a message in the caller's organization.
 *
 * `active` is taken as given rather than defaulted here: the DB default is 0 and
 * the schema layer supplies the default, so a caller that omits it and a caller
 * that passes `false` produce the same row.
 */
export async function createSystemMessage(input: {
  organizationId: number;
  title: string;
  body: string;
  active: boolean;
  audience: string[] | null;
  createdBy: number | null;
}): Promise<SystemMessage> {
  const rows = await execute<RawSystemMessage>(
    dialect().insertReturning({
      table: "system_messages",
      columns: ["organization_id", "title", "body", "active", "audience", "created_by"],
      values: "@organizationId, @title, @body, @active, @audience, @createdBy",
      returning: SYSTEM_MESSAGE_COLUMNS.split(", "),
    }),
    {
      organizationId: input.organizationId,
      title: input.title,
      body: input.body,
      active: input.active,
      audience: serializeAudience(input.audience),
      createdBy: input.createdBy ?? null,
    }
  );
  return toSystemMessage(rows[0]);
}

/**
 * Update a message, scoped to its organization. Returns the updated row, or
 * `null` when no such message exists in that organization.
 *
 * `title`, `body` and `active` are all non-nullable, so `??` is the right test for
 * every one of them: `??` falls back only on `null`/`undefined`, which means an
 * absent key leaves the value alone while an explicit `""` clears the body
 * (`"" ?? x` is `""`). An EARLIER revision of this function used a
 * `hasOwnProperty` presence check for `body` on the theory that `??` would mistake
 * `""` for "absent" — that theory was wrong, and it 500'd the PUT route: the route
 * (following the same idiom as `updateForm`) passes `body: parsed.data.body`, so a
 * title-only request carries the key with the value `undefined`. `hasOwnProperty`
 * answered "present" and the driver was handed `undefined` to bind. `??` handles
 * exactly that case.
 *
 * `audience` is the one field that genuinely needs value-presence rather than
 * `??`: it is nullable, so an absent key ("change only the title") and an explicit
 * `null` ("show this to everyone again") are two different instructions. Note the
 * check treats an explicit `undefined` as ABSENT, not as null: `undefined` can
 * only mean "the caller did not supply this", and letting it reach
 * `serializeAudience` would silently widen the message to every role. An empty
 * array still has to survive as '[]'.
 */
export async function updateSystemMessage(
  id: number,
  organizationId: number,
  data: { title?: string; body?: string; active?: boolean; audience?: string[] | null }
): Promise<SystemMessage | null> {
  const existing = await getSystemMessage(id, organizationId);
  if (!existing) return null;

  const title = data.title ?? existing.title;
  const body = data.body ?? existing.body;
  const active = data.active ?? existing.active;
  const audience = data.audience === undefined
    ? serializeAudience(existing.audience)
    : serializeAudience(data.audience);

  // Written inline rather than through `dialect().updateReturning` because this
  // UPDATE also stamps `updated_at = SYSUTCDATETIME()`, which that builder has no
  // way to emit (it takes a literal SET body, but the other callers all leave the
  // timestamp column alone). Dropping the stamp would make an edited notice look
  // unedited in the ORDER BY that puts the newest message at the top.
  await execute(
    `UPDATE dbo.system_messages
        SET title = @title, body = @body, active = @active, audience = @audience,
            updated_at = SYSUTCDATETIME()
      WHERE id = @id AND organization_id = @organizationId`,
    { id, organizationId, title, body, active, audience }
  );
  return getSystemMessage(id, organizationId);
}

/**
 * Delete a message and everyone's close-outs for it. Returns true when a message
 * was deleted, false when none matched (including another organization's).
 *
 * The message is deleted FIRST: if the org-scoped delete matches nothing, this
 * returns `false` without touching a single dismissal row, so a refused delete
 * cannot leave the group of tables half-changed. Removing the dismissals after is
 * housekeeping, not correctness — they are keyed by message id and nothing reads
 * a dismissal whose message is gone.
 */
export async function deleteSystemMessage(id: number, organizationId: number): Promise<boolean> {
  const deleted = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "system_messages",
      where: "id = @id AND organization_id = @organizationId",
      returning: ["id"],
    }),
    { id, organizationId }
  );
  if (deleted.length === 0) return false;

  await execute(
    "DELETE FROM dbo.system_message_dismissals WHERE message_id = @messageId",
    { messageId: id }
  );
  return true;
}

/**
 * Record that one user has closed one message. Idempotent.
 *
 * Written as one portable `INSERT ... SELECT ... WHERE` rather than a MERGE (the
 * SQL Server dialect has MERGE, but `driver/libsql.test.ts` bans the keyword from
 * shared files) or a read-then-write (which races two browsers into a duplicate
 * key error the user would see as a failure to close a message).
 *
 * The `EXISTS` clause is the organization boundary, enforced in the same
 * statement as the write so there is no window between checking and acting. The
 * `NOT EXISTS` clause is what makes a double-clicked X a no-op: the composite
 * primary key would otherwise raise a duplicate key error on the second request,
 * which is not the user's fault and not theirs to retry.
 *
 * Both clauses go through `SELECT @a, @b WHERE ...` — a SELECT with no FROM,
 * which SQL Server and SQLite both evaluate (this repo already relies on it for
 * the reference-data inserts in `dialect/turso.ts`).
 */
export async function dismissSystemMessage(
  messageId: number,
  userId: number,
  organizationId: number
): Promise<void> {
  await execute(
    `INSERT INTO dbo.system_message_dismissals (message_id, user_id)
     SELECT @messageId, @userId
      WHERE EXISTS (SELECT 1 FROM dbo.system_messages m
                     WHERE m.id = @messageId AND m.organization_id = @organizationId)
        AND NOT EXISTS (SELECT 1 FROM dbo.system_message_dismissals d
                         WHERE d.message_id = @messageId AND d.user_id = @userId)`,
    { messageId, userId, organizationId }
  );
}
