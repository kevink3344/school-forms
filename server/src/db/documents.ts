import { execute } from "./queries.js";
import { getDbKind } from "./pool.js";
import { getDialect } from "./dialect/index.js";
import { notArchived } from "./dialect/shared.js";
import { formVisibilityExists, type FormViewer } from "../access/formAccess.js";
import type { Document, ListDocumentRow, DocumentEvent, DocumentEventKind } from "./schema.js";

/** Statement builders for the active dialect (see db/dialect/). */
function dialect() {
  return getDialect(getDbKind());
}

// -----------------------------------------------------------------------------
// Generated Google Documents data layer.
// One row is one PENDING DOCUMENT (docs/plans/google-doc.md §16): staff create it
// from the Generate Document panel with their own Course Title + Status, then
// press Generate on that row. The Google service then updates it to Completed
// (with document_id) or Failed (with error). This module is pure DB persistence —
// no Google calls.
// -----------------------------------------------------------------------------

/**
 * Form-designer field labels the document list and detail views project as
 * columns. Stored as constants because the same three labels appear in two
 * projections, and the dialect builder matches them case-insensitively.
 */
const STUDENT_NAME_LABEL = "student name";
const COURSE_TITLE_LABEL = "next course in sequence";
const PHASE1_RESULT_LABEL = "did student meet criteria?";

/**
 * The columns every document read returns, in one place so the two projections
 * (list and by-id) cannot drift apart now that the row carries its own inputs.
 */
const DOCUMENT_COLUMNS = `id, submission_id, course_title, report_status, document_id,
            folder_path, file_name, status, doc_template_id, created_by, created_at, updated_at, error`;

/**
 * The newest documents row for a submission, if any. Legacy helper used by the
 * per-submission idempotency check of the retired checkbox trigger; the panel
 * operates on explicit row ids instead.
 */
export async function getDocumentBySubmission(
  submissionId: number
): Promise<Document | null> {
  const rows = await execute<Document>(
    `SELECT ${DOCUMENT_COLUMNS}
     FROM dbo.documents
     WHERE submission_id = @submissionId
     ORDER BY id DESC`,
    { submissionId }
  );
  return rows[0] ?? null;
}

/**
 * Insert a Pending document row for a submission. Returns the new row so the
 * caller can hand its id to the background Google job.
 *
 * `courseTitle` / `reportStatus` are what staff typed in the Generate Document
 * panel. They are optional so the legacy callers (and any row created before
 * this feature) still work — such a row reads its title and status from the
 * submission's own answers instead.
 */
export async function createDocument(
  submissionId: number,
  createdBy: number,
  courseTitle: string | null = null,
  reportStatus: string | null = null
): Promise<Document> {
  const rows = await execute<Document>(
    dialect().insertReturning({
      table: "documents",
      columns: ["submission_id", "status", "created_by", "course_title", "report_status"],
      returning: [
        "id",
        "submission_id",
        "course_title",
        "report_status",
        "document_id",
        "status",
        "created_by",
        "created_at",
        "updated_at",
        "error",
      ],
      values: "@submissionId, 'Pending', @createdBy, @courseTitle, @reportStatus",
    }),
    { submissionId, createdBy, courseTitle, reportStatus }
  );
  return rows[0];
}

/**
 * Edit a row that has NOT been generated yet — the panel's Save on a draft that
 * already exists. The `status = 'Pending' AND document_id IS NULL` condition is
 * part of the statement, not a read-then-write in the caller, so a row that is
 * being generated concurrently cannot have its inputs rewritten underneath the
 * Google job. Returns null when nothing matched (the row was already used).
 */
export async function updateDocumentInputs(
  dbId: number,
  courseTitle: string,
  reportStatus: string
): Promise<Document | null> {
  const rows = await execute<Document>(
    dialect().updateReturning({
      table: "documents",
      set: "course_title = @courseTitle, report_status = @reportStatus, updated_at = SYSUTCDATETIME()",
      where: "id = @dbId AND status = 'Pending' AND document_id IS NULL",
      returning: [
        "id",
        "submission_id",
        "course_title",
        "report_status",
        "document_id",
        "status",
        "created_by",
        "created_at",
        "updated_at",
        "error",
      ],
    }),
    { dbId, courseTitle, reportStatus }
  );
  return rows[0] ?? null;
}

/**
 * Mark a document row Completed, storing the Google Doc id.
 */
export async function markDocumentCompleted(
  dbId: number,
  documentId: string,
  placement?: { folderPath: string | null; fileName: string | null; templateId?: string | null }
): Promise<void> {
  await execute(
    `UPDATE dbo.documents
     SET document_id = @documentId, status = 'Completed', error = NULL,
         folder_path = @folderPath, file_name = @fileName,
         doc_template_id = @templateId,
         updated_at = SYSUTCDATETIME()
     WHERE id = @dbId`,
    {
      dbId,
      documentId,
      folderPath: placement?.folderPath ?? null,
      fileName: placement?.fileName ?? null,
      // Which template produced this row (docs/plans/document-variants.md V4).
      // NULL when the form/global fallback was used, so the UI can say "default".
      templateId: placement?.templateId ?? null,
    }
  );
}

/**
 * Mark a document row Failed, recording the error message for the card audit log.
 */
export async function markDocumentFailed(
  dbId: number,
  error: string
): Promise<void> {
  await execute(
    `UPDATE dbo.documents
     SET status = 'Failed', error = @error, updated_at = SYSUTCDATETIME()
     WHERE id = @dbId`,
    { dbId, error }
  );
}

/**
 * Reset a document row to Pending, clearing any prior error. Used when a retry
 * re-attempts a Failed document so the UI shows Pending while the job runs.
 */
export async function markDocumentPending(dbId: number): Promise<void> {
  await execute(
    `UPDATE dbo.documents
     SET status = 'Pending', error = NULL, updated_at = SYSUTCDATETIME()
     WHERE id = @dbId`,
    { dbId }
  );
}

/**
 * The documents list page. Enriched with the submission public id (for the
 * through-link) and the label-derived columns shown in the grid.
 *
 * `school_name` is the school the submission DECLARES (its "School" answer,
 * resolved to the canonical `schools.name` when one matches), falling back to
 * the `school_id` join. The canonical name still wins, as the original user
 * decision required — the answer is only consulted because the stored
 * `school_id` can be a stale form-level fallback, which would otherwise print
 * the district's placeholder school on every row.
 *
 * Scoping: every caller is bounded by their organization; a school-scoped role
 * (School Contact) is narrowed further to their own school. Admin and staff see
 * the whole organization. See `documentScope()` in routes/documents.ts.
 */
export async function listDocuments(params: {
  schoolId?: number | null;
  organizationId?: number | null;
  submissionId?: number | null;
  // The viewer, so a document on a private form the caller cannot read is not
  // listed (docs/plans/public-private-forms.md §7.2). Applied through the
  // submission -> form join this statement already has.
  viewer?: FormViewer | null;
}): Promise<ListDocumentRow[]> {
  // Archived submissions are hidden from every view, and the Documents list is a
  // view of them organised by their generated PDFs — so their documents go with
  // them. Done HERE rather than left to the caller: the endpoint's school/org
  // filter is optional, so a bare `GET /api/documents` (the admin Documents
  // page) would otherwise list the documents of every archived submission in
  // the database.
  const clauses: string[] = [notArchived("s")];
  const p: Record<string, unknown> = {};
  if (params.schoolId !== undefined && params.schoolId !== null) {
    clauses.push("s.school_id = @schoolId");
    p.schoolId = params.schoolId;
  }
  if (params.organizationId !== undefined && params.organizationId !== null) {
    clauses.push("s.organization_id = @organizationId");
    p.organizationId = params.organizationId;
  }
  if (params.submissionId !== undefined && params.submissionId !== null) {
    clauses.push("d.submission_id = @submissionId");
    p.submissionId = params.submissionId;
  }
  // ★ AND-ed onto the org/school filters, never substituted for them. The form
  // alias here is `fv` (created by formVisibilityExists) because `f` is not in
  // scope in `queryDocuments`.
  if (params.viewer) {
    const vis = formVisibilityExists(params.viewer, "s.form_id");
    clauses.push(vis.sql);
    Object.assign(p, vis.params);
  }
  return queryDocuments(clauses, p);
}

/**
 * The document SELECT, shared by every caller so the three projected answer
 * columns cannot drift apart. Takes the WHERE clauses already built — the
 * archive rule is the caller's decision, see `listDocumentsBySubmission`.
 *
 * The caller must supply the `s.`-qualified clauses; the joins to submissions and
 * schools are part of this statement, not optional.
 */
function queryDocuments(
  clauses: string[],
  p: Record<string, unknown>
): Promise<ListDocumentRow[]> {
  return execute<ListDocumentRow>(
    `SELECT d.id, d.submission_id, d.course_title AS own_course_title, d.report_status AS own_report_status, d.document_id,
            d.folder_path, d.file_name,
            d.status, d.doc_template_id, d.created_by, d.created_at, d.updated_at, d.error,
            s.public_id, s.school_id, s.form_id, f.title AS form_title,
            ${dialect().coalesceColumn(dialect().submissionSchoolNameSubquery(), "sc.name")} AS school_name,
            ${dialect().submissionValueSubquery(STUDENT_NAME_LABEL)} AS student_name,
            ${dialect().coalesceColumn("d.course_title", dialect().submissionValueSubquery(COURSE_TITLE_LABEL))} AS course_title,
            ${dialect().coalesceColumn("d.report_status", dialect().submissionValueSubquery(PHASE1_RESULT_LABEL))} AS phase1_result
     FROM dbo.documents d
     JOIN dbo.submissions s ON s.id = d.submission_id
     LEFT JOIN dbo.forms f ON f.id = s.form_id
     LEFT JOIN dbo.schools sc ON sc.id = s.school_id
     WHERE ${clauses.join(" AND ")}
     ORDER BY d.created_at DESC`,
    p
  );
}

/**
 * Fetch a single document row by its DB id, along with the submission public id
 * (used by the retry endpoint to scope/report). Scoped the same way as
 * listDocuments so a user cannot touch a document outside their org/school.
 *
 * Deliberately NOT filtered by archive state: this is a by-identity read, and
 * the only way to reach a document id is from a list or panel that already had
 * it. A retry on an archived submission's failed document must still work —
 * archiving hides a submission from views, it does not invalidate the work in
 * flight against it.
 */
export async function getDocumentById(
  dbId: number,
  params: { schoolId?: number | null; organizationId?: number | null; viewer?: FormViewer | null }
): Promise<(ListDocumentRow & { form_id: number }) | null> {
  const clauses: string[] = ["d.id = @dbId"];
  const p: Record<string, unknown> = { dbId };
  // Both filters are ANDed, matching listDocuments. A school implies its
  // organization, so the org clause is redundant for a school-scoped caller —
  // but ANDing means a caller that passes both can never have one silently
  // ignored, which is exactly the kind of divergence that lets a row appear in a
  // list yet 404 on open.
  if (params.schoolId !== undefined && params.schoolId !== null) {
    clauses.push("s.school_id = @schoolId");
    p.schoolId = params.schoolId;
  }
  if (params.organizationId !== undefined && params.organizationId !== null) {
    clauses.push("s.organization_id = @organizationId");
    p.organizationId = params.organizationId;
  }
  // ★ Same rule as the list, so a document that appears in the list can always
  // be opened — the invariant `documentScope` exists to protect.
  if (params.viewer) {
    const vis = formVisibilityExists(params.viewer, "s.form_id");
    clauses.push(vis.sql);
    Object.assign(p, vis.params);
  }
  const rows = await execute<ListDocumentRow & { form_id: number }>(
    `SELECT d.id, d.submission_id, d.course_title AS own_course_title, d.report_status AS own_report_status, d.document_id,
            d.folder_path, d.file_name,
            d.status, d.doc_template_id, d.created_by, d.created_at, d.updated_at, d.error,
            s.public_id, s.school_id, s.form_id, f.title AS form_title,
            ${dialect().coalesceColumn(dialect().submissionSchoolNameSubquery(), "sc.name")} AS school_name,
            ${dialect().submissionValueSubquery(STUDENT_NAME_LABEL)} AS student_name,
            ${dialect().coalesceColumn("d.course_title", dialect().submissionValueSubquery(COURSE_TITLE_LABEL))} AS course_title,
            ${dialect().coalesceColumn("d.report_status", dialect().submissionValueSubquery(PHASE1_RESULT_LABEL))} AS phase1_result
     FROM dbo.documents d
     JOIN dbo.submissions s ON s.id = d.submission_id
     LEFT JOIN dbo.forms f ON f.id = s.form_id
     LEFT JOIN dbo.schools sc ON sc.id = s.school_id
     WHERE ${clauses.join(" AND ")}`,
    p
  );
  return rows[0] ?? null;
}

/**
 * Delete a document row REGARDLESS of status — the admin "Remove" action
 * (docs/plans/document-naming.md §13).
 *
 * ★ Deliberately unlike `deleteDocumentRow` below, which refuses a generated
 * row because the row is the only thing pointing at its Drive file. This one is
 * only ever called AFTER that file has been trashed, so the invariant holds:
 * the file is gone from the user's view before the pointer to it is.
 *
 * Returns false when nothing matched, so the route can answer 404.
 */
export async function deleteDocumentRowForced(dbId: number): Promise<boolean> {
  const rows = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "documents",
      where: "id = @dbId",
      returning: ["id"],
    }),
    { dbId }
  );
  return rows.length > 0;
}

/**
 * Delete a document row that has NOT been generated yet — the edit drawer's
 * Delete, for a row staff added by mistake.
 *
 * The same `status = 'Pending' AND document_id IS NULL` guard as
 * `updateDocumentInputs`, and for the same reason: once a row has produced a
 * document it is the record of a file that exists in Drive, and deleting the row
 * would orphan that file with nothing pointing at it. Returns false when nothing
 * matched, so the route can answer 409 rather than pretending it deleted
 * something.
 */
export async function deleteDocumentRow(dbId: number): Promise<boolean> {
  const rows = await execute<{ id: number }>(
    dialect().deleteReturning({
      table: "documents",
      where: "id = @dbId AND status = 'Pending' AND document_id IS NULL",
      returning: ["id"],
    }),
    { dbId }
  );
  return rows.length > 0;
}

/**
 * Read a row for the GENERATOR, by id and with no scope filter — the route has
 * already authorized the caller against the row's submission before handing the
 * id over, and the background job has no request to scope with.
 *
 * Returns the raw row (not the enriched projection): the generator needs this
 * row's OWN `course_title` / `report_status`, and a COALESCE onto the
 * submission's answers would hide the difference between "staff typed this" and
 * "legacy row, read the answer".
 */
export async function getDocumentRowForGeneration(dbId: number): Promise<Document | null> {
  const rows = await execute<Document>(
    `SELECT ${DOCUMENT_COLUMNS} FROM dbo.documents WHERE id = @dbId`,
    { dbId }
  );
  return rows[0] ?? null;
}

/**
 * One submission's documents — the detail page's document panel, and the re-read
 * after a retry. Deliberately does NOT exclude archived submissions: the detail
 * page opens an archived submission on purpose (with a banner saying so), and a
 * panel that silently showed nothing while the documents exist would make the
 * page read as broken rather than as archived. The rule is "hidden from LISTS",
 * not "hidden from its own page" — `listDocuments` is where that is enforced.
 */
export async function listDocumentsBySubmission(
  submissionId: number
): Promise<ListDocumentRow[]> {
  return queryDocuments(["d.submission_id = @submissionId"], { submissionId });
}

/**
 * Persist the name and folder for a row that was generated BEFORE those columns
 * existed (docs/plans/document-naming.md §4.4).
 *
 * ★ The plan said "no backfill is possible, because the folder at the time is
 * unknowable". That is true of the *folder*, and it stays true — `folderPath` is
 * passed as null unless the caller genuinely knows it. It is NOT true of the
 * NAME: Drive still holds the file, and `files.get` returns its real name. So a
 * legacy row can be completed from the source of truth rather than guessed.
 *
 * The caller decides when to pay for the Drive call; this only records the
 * result. `file_name` is only written when it is still NULL, so a row that has
 * since been regenerated (and therefore already has a name) is never overwritten
 * with a stale one.
 */
export async function recordDocumentPlacement(
  dbId: number,
  placement: { fileName: string | null; folderPath: string | null }
): Promise<void> {
  await execute(
    `UPDATE dbo.documents
     SET file_name = COALESCE(file_name, @fileName),
         folder_path = COALESCE(folder_path, @folderPath),
         updated_at = SYSUTCDATETIME()
     WHERE id = @dbId`,
    { dbId, fileName: placement.fileName, folderPath: placement.folderPath }
  );
}

// -----------------------------------------------------------------------------
// Document events (docs/plans/regenerate-reason.md)
//
// APPEND-ONLY: there is deliberately no update or delete function here. The trail
// answers "who changed this document, when, and on what grounds?" — a question a
// mutable table cannot answer, because the next edit overwrites the evidence.
// -----------------------------------------------------------------------------

/**
 * Record what happened to a document row.
 *
 * ★ Called BEFORE the generation starts, not after. If the Google call then
 * fails, the trail still says somebody asked for this and why — which is the case
 * an auditor most wants to see. The event describes the REQUEST, not its outcome;
 * the outcome lives on the row itself (`status`, `error`).
 *
 * `previousDocumentId` / `previousFileName` are what the row pointed at before
 * this event — the letter being replaced. Omitted for a first generation.
 */
export async function recordDocumentEvent(input: {
  documentId: number;
  event: DocumentEventKind;
  actorId: number | null;
  reason?: string | null;
  previousDocumentId?: string | null;
  previousFileName?: string | null;
}): Promise<void> {
  await execute(
    `INSERT INTO dbo.document_events
       (document_id, event, actor_id, reason, previous_document_id, previous_file_name)
     VALUES (@documentId, @event, @actorId, @reason, @previousDocumentId, @previousFileName)`,
    {
      documentId: input.documentId,
      event: input.event,
      actorId: input.actorId,
      reason: input.reason?.trim() || null,
      previousDocumentId: input.previousDocumentId ?? null,
      previousFileName: input.previousFileName ?? null,
    }
  );
}

/**
 * A document's history, oldest first.
 *
 * `actor_name` is joined so the panel can name the person; a deleted account
 * leaves the event intact with a NULL name rather than erasing the record.
 */
export async function listDocumentEvents(documentId: number): Promise<DocumentEvent[]> {
  return execute<DocumentEvent>(
    `SELECT e.id, e.document_id, e.event, e.actor_id, e.reason,
            e.previous_document_id, e.previous_file_name, e.created_at,
            u.display_name AS actor_name
       FROM dbo.document_events e
       LEFT JOIN dbo.users u ON u.id = e.actor_id
      WHERE e.document_id = @documentId
      ORDER BY e.id`,
    { documentId }
  );
}
