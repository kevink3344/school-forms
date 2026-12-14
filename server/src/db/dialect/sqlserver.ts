import { SQLSERVER_DDL_STATEMENTS } from "../schema.js";
import {
  submissionValuePredicate,
  schoolFieldPredicate,
  submissionLinkFieldPredicate,
  linkFieldIdsUnset,
} from "./shared.js";
import type { Dialect } from "./types.js";

// -----------------------------------------------------------------------------
// SQL Server dialect.
//
// The migration ladder lives in `schema.ts` (exported as
// `SQLSERVER_DDL_STATEMENTS`) and is consumed here rather than transcribed — it
// IS the SQL Server schema, and an accidental edit during a copy would be fatal
// on the live database. The Turso dialect (./turso.ts) does NOT port it: a fresh
// libSQL database gets the final shape directly (docs/plans/dual-db.md §5.3).
// (No statement count is quoted here on purpose: it changed on every migration
// and a stale figure reads as a fact.)
//
// Every builder below emits SQL that is semantically identical to the literals
// that were inline in `queries.ts` before the dialect split, so the SQL Server
// path stays byte-for-byte the same on the wire.
// -----------------------------------------------------------------------------

function outputList(returning: string[]): string {
  return returning.map((column) => `INSERTED.${column}`).join(", ");
}

export const sqlserverDialect: Dialect = {
  kind: "sqlserver",

  ddl: SQLSERVER_DDL_STATEMENTS,

  // The ladder is cumulative, so every additive column is already covered by its
  // own `COL_LENGTH`-guarded ALTER in `SQLSERVER_DDL_STATEMENTS`.
  addColumns: [],

  insertReturning({ table, columns, returning, values }) {
    return (
      `INSERT INTO dbo.${table} (${columns.join(", ")})\n` +
      `     OUTPUT ${outputList(returning)}\n` +
      `     VALUES (${values})`
    );
  },

  updateReturning({ table, set, where, returning }) {
    return (
      `UPDATE dbo.${table}\n` +
      `     SET ${set}\n` +
      `     OUTPUT ${outputList(returning)}\n` +
      `     WHERE ${where}`
    );
  },

  deleteReturning({ table, where, returning }) {
    return `DELETE FROM dbo.${table} OUTPUT DELETED.${returning.join(", DELETED.")} WHERE ${where}`;
  },

  selectSchoolsPage({ where, orderBy }) {
    // SQL Server requires ORDER BY to use OFFSET/FETCH.
    return (
      `SELECT id, source_id, name, grade_level, calendar, district, created_at\n` +
      `     FROM dbo.schools\n` +
      `     ${where}\n` +
      `     ORDER BY ${orderBy}\n` +
      `     OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY`
    );
  },

  selectPage({ select, from, where, orderBy }) {
    // SQL Server requires ORDER BY to use OFFSET/FETCH.
    return (
      `SELECT ${select}\n` +
      `     FROM ${from}\n` +
      `     ${where}\n` +
      `     ORDER BY ${orderBy}\n` +
      `     OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY`
    );
  },

  selectFirstRow({ select, from, where, orderBy }) {
    return (
      `SELECT TOP 1 ${select}\n` +
      `     FROM ${from}\n` +
      `     ${where}\n` +
      `     ORDER BY ${orderBy}`
    );
  },

  upsertSetting() {
    return (
      `MERGE dbo.app_settings AS target\n` +
      `     USING (SELECT @key AS [key], @value AS [value]) AS source\n` +
      `     ON target.[key] = source.[key]\n` +
      `     WHEN MATCHED THEN UPDATE SET target.[value] = source.[value],\n` +
      `                                  target.updated_at = SYSUTCDATETIME()\n` +
      `     WHEN NOT MATCHED THEN INSERT ([key], [value], updated_at)\n` +
      `       VALUES (source.[key], source.[value], SYSUTCDATETIME());`
    );
  },

  upsertSchoolFromSource() {
    return (
      `MERGE dbo.schools AS tgt\n` +
      `     USING (SELECT @sourceId AS source_id) AS src\n` +
      `       ON tgt.source_id = src.source_id\n` +
      `     WHEN MATCHED THEN\n` +
      `       UPDATE SET tgt.name = @name, tgt.grade_level = @gradeLevel,\n` +
      `                  tgt.calendar = @calendar,\n` +
      `                  tgt.district = COALESCE(@district, tgt.district)\n` +
      `     WHEN NOT MATCHED THEN\n` +
      `       INSERT (source_id, name, grade_level, calendar, district)\n` +
      `       VALUES (@sourceId, @name, @gradeLevel, @calendar, @district)\n` +
      `     OUTPUT INSERTED.id, INSERTED.source_id, INSERTED.name, INSERTED.grade_level,\n` +
      `            INSERTED.calendar, INSERTED.district, INSERTED.created_at;`
    );
  },

  upsertUserFormViewColumns() {
    // Keyed on the (user_id, form_id) unique index. MERGE rather than an
    // UPDATE-then-INSERT pair so the read and the write cannot interleave with
    // another request for the same pair.
    return (
      `MERGE dbo.user_form_view_columns AS target\n` +
      `     USING (SELECT @userId AS user_id, @formId AS form_id) AS source\n` +
      `     ON target.user_id = source.user_id AND target.form_id = source.form_id\n` +
      `     WHEN MATCHED THEN UPDATE SET target.columns = @value,\n` +
      `                                  target.updated_at = SYSUTCDATETIME()\n` +
      `     WHEN NOT MATCHED THEN INSERT (user_id, form_id, columns, updated_at)\n` +
      `       VALUES (source.user_id, source.form_id, @value, SYSUTCDATETIME());`
    );
  },

  upsertSchoolAlias() {
    // Keyed on the `submitted_name` unique index, mirroring
    // upsertUserFormViewColumns: MERGE rather than an UPDATE-then-INSERT pair so
    // the read and the write cannot interleave with another request for the same
    // spelling. Params: @submittedName (the NORMALISED key), @displayName,
    // @schoolId (nullable — NULL is the "Ignore" state), @createdBy.
    return (
      `MERGE dbo.school_name_aliases AS target\n` +
      `     USING (SELECT @submittedName AS submitted_name) AS source\n` +
      `     ON target.submitted_name = source.submitted_name\n` +
      `     WHEN MATCHED THEN UPDATE SET target.display_name = @displayName,\n` +
      `                                  target.school_id = @schoolId,\n` +
      `                                  target.created_by = @createdBy\n` +
      `     WHEN NOT MATCHED THEN INSERT (submitted_name, display_name, school_id, created_by)\n` +
      `       VALUES (source.submitted_name, @displayName, @schoolId, @createdBy)\n` +
      `     OUTPUT INSERTED.id, INSERTED.submitted_name, INSERTED.display_name, INSERTED.school_id,\n` +
      `            INSERTED.created_by, INSERTED.created_at;`
    );
  },

  submissionValueSubquery(label) {
    return (
      `(SELECT TOP 1 sv.value\n` +
      `       FROM dbo.submission_values sv\n` +
      `       JOIN dbo.form_fields ff ON ff.id = sv.field_id\n` +
      `      WHERE sv.submission_id = s.id\n` +
      `        AND ${submissionValuePredicate(label)}\n` +
      `        AND sv.value IS NOT NULL\n` +
      `      ORDER BY ff.sort_order)`
    );
  },

  coalesceColumn(column, fallback) {
    return `COALESCE(${column}, ${fallback})`;
  },

  submissionLinkLabelSubquery() {
    // The SQL Server half of the grid's link text (docs/plans/submission-link-label.md).
    //
    // `OPENJSON` is what makes "the order in the JSON array" the order that is
    // read: `je.[key]` is the element's index, so the admin's selection order
    // survives into `WITHIN GROUP`. A plain `IN (…)` would compare ids without
    // their positions and the label would come back in `sort_order`.
    //
    // `STRING_AGG` returns NULL when no row matches, which is exactly the
    // "every chosen answer is blank" case — the client renders "None" for it.
    // That is also why the fallback lives in the CASE rather than in a COALESCE
    // outside it: a configured form must not silently fall back to the first
    // field just because the chosen ones are empty.
    return (
      `(CASE WHEN ${linkFieldIdsUnset()}\n` +
      `        THEN ${this.submissionValueSubquery()}\n` +
      `        ELSE (SELECT STRING_AGG(sv.value, ' ') WITHIN GROUP (ORDER BY je.[key])\n` +
      `                FROM dbo.submission_values sv\n` +
      `                JOIN dbo.form_fields ff ON ff.id = sv.field_id\n` +
      `                CROSS APPLY OPENJSON(f.link_field_ids) je\n` +
      `               WHERE sv.submission_id = s.id\n` +
      `                 AND ${submissionLinkFieldPredicate("je.value")}\n` +
      `                 AND sv.value IS NOT NULL\n` +
      `                 AND LTRIM(RTRIM(sv.value)) <> '')\n` +
      `       END)`
    );
  },

  submissionHasDocumentSubquery() {
    // The SQL Server half of the grid's "this row has a generated document"
    // marker (docs/plans/document-naming.md §15). Shared text, not a dialect
    // difference, but declared here so the two engines cannot drift.
    //
    // ★ A document counts only when it has actually been PRODUCED
    // (`document_id IS NOT NULL`). A `Pending` row is a request, not a document —
    // marking it would put a paperclip on a submission whose document does not
    // exist yet, which is the opposite of what the marker is for.
    return (
      `(CASE WHEN EXISTS (SELECT 1 FROM dbo.documents d\n` +
      `                 WHERE d.submission_id = s.id AND d.document_id IS NOT NULL)\n` +
      `        THEN 1 ELSE 0 END)`
    );
  },

  submissionSchoolNameSubquery() {
    // The answer is what `submissions.school_id` is derived FROM, so it is the    // only value that can name a school the district feed has not imported yet.
    // The LEFT JOIN turns the typed answer into the canonical school name when
    // one matches; `scs.id` breaks a tie between duplicate names the same way
    // for both dialects, and matching on LOWER() keeps that true on libSQL,
    // whose comparison operators are case-sensitive.
    //
    // The answer is TRIMMED before comparison because every other site that
    // resolves this answer trims first: `resolveSubmissionSchoolId` writes
    // `a.value.trim()` into the lookup, `schoolFieldPredicate` trims the label,
    // and the backfill script trims its lookup key. Comparing untrimmed here
    // would let an answer typed with a trailing space resolve at insert time
    // and then fail to resolve for display.
    //
    // ★ The alias joins (docs/plans/school-name-reconciliation.md §4.4.1) are the
    // SQL sibling of `findSchoolIdByName`: `COALESCE(scs.name, acs.name, sv.value)`
    // means an APP school name — exact match, else an admin-confirmed alias —
    // wins over the parent's typed text. Without `acs.name` a re-filed row would
    // store the right `school_id` but still DISPLAY the typo, which is the whole
    // point of "the app school list is the single source of truth".
    return (
      `(SELECT TOP 1 COALESCE(scs.name, acs.name, sv.value)\n` +
      `       FROM dbo.submission_values sv\n` +
      `       JOIN dbo.form_fields ff ON ff.id = sv.field_id\n` +
      `       LEFT JOIN dbo.schools scs ON LOWER(scs.name) = LOWER(LTRIM(RTRIM(sv.value)))\n` +
      `       LEFT JOIN dbo.school_name_aliases a ON LOWER(a.submitted_name) = LOWER(LTRIM(RTRIM(sv.value)))\n` +
      `       LEFT JOIN dbo.schools acs ON acs.id = a.school_id\n` +
      `      WHERE sv.submission_id = s.id\n` +
      `        AND ${schoolFieldPredicate()}\n` +
      `        AND sv.value IS NOT NULL\n` +
      `        AND LTRIM(RTRIM(sv.value)) <> ''\n` +
      `      ORDER BY ff.sort_order, scs.id)`
    );
  },

  submissionSchoolAnswerSubquery() {
    // The RAW School answer — the parent's spelling, not the resolved name.
    // See the interface note: the reconcile sweep records this as the declared
    // name and resolves it through the same lookup intake uses.
    return (
      `(SELECT TOP 1 sv.value\n` +
      `       FROM dbo.submission_values sv\n` +
      `       JOIN dbo.form_fields ff ON ff.id = sv.field_id\n` +
      `      WHERE sv.submission_id = s.id\n` +
      `        AND ${schoolFieldPredicate()}\n` +
      `        AND sv.value IS NOT NULL\n` +
      `        AND LTRIM(RTRIM(sv.value)) <> ''\n` +
      `      ORDER BY ff.sort_order)`
    );
  },

  answerOptionRows(column) {
    // The SQL Server half of the "Course Choice #1" dropdown's option list.
    //
    // `STRING_SPLIT` on the double quote turns `["A","B"]` into `[`, `A`, `,`,
    // `B` and `]` — the empty strings between adjacent quotes are dropped here,
    // and the caller drops the four punctuation leftovers by testing for an
    // empty value after the split. A single-choice answer (plain text, no
    // quotes) comes back whole, which is why this works for both shapes.
    return `CROSS APPLY STRING_SPLIT(${column}, N'"') AS o`;
  },
};
