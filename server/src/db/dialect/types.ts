import type { DbKind } from "../client.js";

// -----------------------------------------------------------------------------
// Statements that genuinely differ between SQL Server and libSQL.
//
// Everything else in the app is dialect-neutral: `execute()` binds named
// `@param`s and the libSQL driver rewrites the two safe literal tokens (`dbo.`,
// `SYSUTCDATETIME()`). Only these shapes need a hand-written variant:
//
//   OUTPUT INSERTED / OUTPUT DELETED   ->  RETURNING
//   MERGE ... WHEN MATCHED/not MATCHED ->  INSERT ... ON CONFLICT ... DO UPDATE
//   OFFSET n ROWS FETCH NEXT m ROWS    ->  LIMIT m OFFSET n
//   SELECT TOP n ... ORDER BY x        ->  SELECT ... ORDER BY x LIMIT n
//
// See docs/plans/dual-db.md §5.1 and §8.2. `SELECT TOP n` is a *token* in the
// select list but a *clause* at the tail, so it cannot be fixed by the driver's
// token rewriter — it has to be built per dialect like the shapes above.
// -----------------------------------------------------------------------------

export interface InsertReturningOptions {
  table: string;
  columns: string[];
  returning: string[];
  /** Raw VALUES body — parameter names, literals, or a mix. */
  values: string;
}

export interface UpdateReturningOptions {
  table: string;
  /** The SET body, e.g. `name = @name, active = @active`. */
  set: string;
  /** The WHERE body without the keyword, e.g. `id = @id`. */
  where: string;
  returning: string[];
}

export interface DeleteReturningOptions {
  table: string;
  where: string;
  returning: string[];
}

/**
 * A column that a database created by an EARLIER version of `ddl` is missing.
 *
 * SQL Server declares none: its ladder is cumulative and every `ALTER TABLE ADD`
 * is `COL_LENGTH`-guarded, so the column arrives with the rest of the schema.
 * SQLite has no `ALTER TABLE ADD COLUMN IF NOT EXISTS` and its DDL is the final
 * shape rather than a ladder, so a Turso database created before the column
 * existed would never gain it. `pool.ts` applies these only when `PRAGMA
 * table_info` does not already list the column (docs/plans/dual-db.md §5.3).
 */
export interface AddColumn {
  /** The table the column belongs to, e.g. `users`. */
  table: string;
  /** The column name exactly as it appears in `ddl`. */
  column: string;
  /** Everything after the name — type, constraints, default. */
  definition: string;
}

export interface Dialect {
  readonly kind: DbKind;

  /** The schema statements run once at boot (idempotent). */
  readonly ddl: string[];

  /**
   * Additive columns for databases created before the column existed. Applied
   * by `pool.ts` after `ddl`; empty on SQL Server, whose ladder already covers
   * them. Keep each entry in step with the column's definition in `ddl`.
   */
  readonly addColumns: AddColumn[];

  insertReturning(o: InsertReturningOptions): string;
  updateReturning(o: UpdateReturningOptions): string;
  deleteReturning(o: DeleteReturningOptions): string;

  /** Paginated school search for the admin Schools page. */
  selectSchoolsPage(o: { where: string; orderBy: string }): string;

  /**
   * Generic paginated SELECT for a list that can exceed one screen.
   *
   * Exists because SQL Server expresses a row window as a *trailing clause*
   * (`ORDER BY x OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY`) while
   * libSQL uses `LIMIT @pageSize OFFSET @offset`. Neither spelling parses on the
   * other dialect, and `OFFSET @n ROWS` is one of the constructs
   * `driver/libsql.test.ts` bans from shared files, so it cannot be written
   * inline. `selectSchoolsPage` above is the same idea hardcoded to `schools`.
   *
   * Callers MUST supply `@pageSize` and `@offset` params and MUST supply an
   * `orderBy` — SQL Server rejects a windowed query without one.
   */
  selectPage(o: { select: string; from: string; where: string; orderBy: string }): string;

  /**
   * The single newest row matching `where`, ordered by `orderBy`.
   *
   * Exists for the same reason as `selectPage`: SQL Server writes the row limit
   * into the select list (`SELECT TOP 1 …`) while libSQL appends it after the
   * ordering (`… LIMIT 1`), and `TOP` is a construct `driver/libsql.test.ts`
   * bans from shared files. Callers pass the column list WITHOUT `SELECT`.
   */
  selectFirstRow(o: { select: string; from: string; where: string; orderBy: string }): string;

  /** Upsert a single `app_settings` row keyed on `key`. */
  upsertSetting(): string;

  /** Upsert a `schools` row keyed on `source_id`, merged on the imported feed. */
  upsertSchoolFromSource(): string;

  /**
   * Upsert one `user_form_view_columns` row keyed on (user_id, form_id): the
   * per-user set of grid columns for one form. Params: `@userId`, `@formId`,
   * `@value` (a JSON array of field ids, e.g. `[11,9]`).
   */
  upsertUserFormViewColumns(): string;

  /**
   * Upsert one `school_name_aliases` row keyed on the NORMALISED
   * `submitted_name`. Params: `@submittedName`, `@displayName`, `@schoolId`
   * (nullable — NULL is the "Ignore" state), `@createdBy`.
   */
  upsertSchoolAlias(): string;

  /**
   * Parenthesised scalar subquery yielding the first non-null value of one
   * submission field, correlated on the outer alias `s` (a `submissions` row)
   * and ordered by `form_fields.sort_order`.
   *
   * SQL Server writes the row limit into the select list (`SELECT TOP 1 …`);
   * libSQL appends it after the ordering (`… ORDER BY … LIMIT 1`). Since one is
   * a token and the other a trailing clause, there is no shared spelling.
   *
   * `label` selects a field by exact case-insensitive label; omit it to take
   * the first non-staff-only field, which is the "student name" heuristic the
   * submission list relies on.
   *
   * Returns the subquery only — the caller appends its own `AS <alias>` so this
   * builder never interpolates an identifier. Names are escaped defensively but
   * are always source constants, never user input.
   */
  submissionValueSubquery(label?: string): string;

  /**
   * `COALESCE(a, b)` written so the value survives the round trip.
   *
   * ★ This exists because a plain `COALESCE(d.course_title, <subquery>)` was
   * being mangled on its way back: a row whose `course_title` was `"Math I"`
   * came back as `["Math I","Math I"]` on EVERY read, while the same row read
   * correctly straight from the INSERT. The generated documents list and the
   * Generate Document panel both project through it, so one saved row rendered
   * as "Math IMath I" and an edit form would have opened pre-filled with
   * garbage. Building the expression per dialect keeps the two engines from
   * disagreeing about a value neither of them stores.
   *
   * Both arguments are SQL fragments the caller already owns — a column
   * reference and a subquery — never user input.
   */
  coalesceColumn(column: string, fallback: string): string;

  /**
   * Parenthesised scalar subquery yielding the TEXT of a submission's grid link
   * — the configured answers joined with a single space, or the legacy
   * first-non-staff-answer when the form has no `link_field_ids`.
   *
   * Correlated on the outer alias `s` (a `submissions` row) and on `f` (that
   * row's `forms` row, which the caller must already have joined). The caller
   * appends its own `AS <alias>`.
   *
   * ★ The fallback is INSIDE the CASE, not COALESCEd outside it. A configured
   * form whose chosen answers are all blank must yield NULL — the client renders
   * "None" for that — and an outer COALESCE would quietly substitute the first
   * field instead, which is precisely the behaviour the admin configured away.
   *
   * The two dialects differ in both halves: SQL Server uses `STRING_AGG … WITHIN
   * GROUP` and `OPENJSON`, libSQL uses `GROUP_CONCAT` over an ordered subquery
   * and `json_each`. That is why this is a dialect method rather than shared text.
   */
  submissionLinkLabelSubquery(): string;

  /**
   * Parenthesised scalar subquery yielding 1 when a submission has at least one
   * GENERATED DOCUMENT, and 0 when it has none
   * (docs/plans/document-naming.md §15).
   *
   * ★ Changed 2026-11-17: this used to answer "has an attachment or a link".
   * The grid marker now means "a document has been generated", so the question
   * moved from `submission_attachments` / `submission_links` to `documents`, and
   * it counts only rows that have actually PRODUCED a file
   * (`document_id IS NOT NULL`) — a `Pending` row is a request, not a document.
   *
   * Correlated on the outer alias `s` (a `submissions` row). The caller appends
   * its own `AS <alias>` and normalises the numeric result.
   *
   * ★ EXISTS rather than COUNT: this runs once per row of the grid, and EXISTS
   * stops at the first matching row while a COUNT reads every one of them.
   */
  submissionHasDocumentSubquery(): string;

  /**
   * Parenthesised scalar subquery yielding the SCHOOL a submission declares —
   * the value of its "School"-labelled answer, resolved against `schools` so
   * the canonical spelling wins over whatever the parent typed, and falling
   * back to the typed text when no school matches (a typo, or a school the
   * district feed has not imported yet).
   *
   * Correlated on the outer alias `s` (a `submissions` row), same shape and
   * ordering as `submissionValueSubquery`. Callers COALESCE it with the name
   * from the `school_id` join, which is the fallback for a submission that
   * declares nothing.
   */
  submissionSchoolNameSubquery(): string;

  /**
   * Parenthesised scalar subquery yielding the RAW value of a submission's
   * "School"-labelled answer — the parent's spelling, before any resolution
   * against `schools` or `school_name_aliases`.
   *
   * The sibling of `submissionSchoolNameSubquery`, which returns the RESOLVED
   * name. The reconcile sweep needs the raw spelling: it is what
   * `declared_school_name` records and what the alias ledger keys on, and the
   * sweep resolves it through the same lookup intake uses.
   *
   * Correlated on the outer alias `s` (a `submissions` row).
   */
  submissionSchoolAnswerSubquery(): string;

  /**
   * A table-valued expression that yields one row per ANSWER OPTION held in a
   * `submission_values` row, with the option text in a column named `value`.
   *
   * The dashboard's "Course Choice #1" dropdown lists the distinct answers a
   * field holds. A single-choice answer is one option; a checkbox answer is a
   * stored JSON array, and each of its elements is an option in its own right.
   * SQL Server splits the stored text with `CROSS APPLY STRING_SPLIT`, libSQL
   * with `json_each` — neither is portable, which is why this is a dialect
   * method rather than shared text.
   *
   * `column` is a SQL fragment the caller owns (a column reference), never user
   * input. The caller must filter out empty strings itself: `STRING_SPLIT`
   * returns them, and the quote characters the split leaves behind are empty
   * once the surrounding text is removed.
   */
  answerOptionRows(column: string): string;
}
