import { Router, type Request } from "express";
import {
  createSubmission,
  getSubmissionDetail,
  getSubmissionByPublicId,
  listSubmissions,
  listSubmissionValues,
  updateSubmissionStatus,
  updateSubmissionValues,
  archiveSubmission,
  restoreSubmission,
  deleteSubmission,
  submissionArchiveCounts,
  listSubmissionAnswerValues,
  createAdhocField,
  updateAdhocField,
  deleteAdhocField,
  listAdhocFields,
  promoteAdhocFieldToFormField,
  getForm,
  getUserById,
  getExportColumns,
  getOrganizationBySlug,
} from "../db/queries.js";
import { filterColumnsForRole, withFieldId } from "../export/table.js";
import { requireAuth, requireRoles, canAccessSchool, scopedSchoolId, requireAuthOrAttachmentToken, signAttachmentLinkToken } from "../auth.js";
import { canAccessForm } from "../access/formAccess.js";
import { deleteDriveFile, downloadAttachmentFromDrive } from "../google/drive-upload.js";
import {
  listAttachmentsBySubmission,
  deleteAttachmentRow,
  MAX_SUBMISSION_ATTACHMENTS,
} from "../db/attachments.js";
import { listLinksBySubmission, createLink, getLink, deleteLinkRow } from "../db/links.js";
import { attachmentsAccessErrorForForm } from "./attachments-access.js";
import { sendSlackAlert } from "../notify/slack.js";
import {
  createSubmissionSchema,
  updateSubmissionStatusSchema,
  updateSubmissionValuesSchema,
  bulkUpdateSubmissionValuesSchema,
  createAdhocFieldSchema,
  updateAdhocFieldSchema,
  promoteAdhocFieldSchema,
  createSubmissionLinkSchema,
  testAssignmentSchema,
} from "../schemas.js";
import {
  listTestAssignments,
  getTestAssignment,
  createTestAssignment,
  updateTestAssignment,
  deleteTestAssignment,
} from "../db/test-assignments.js";
import { getSetting } from "../db/queries.js";
import { TEST_ASSIGNED_ENABLED_KEY } from "./settings.js";

export const submissionsRouter = Router();

// -----------------------------------------------------------------------------
// PUBLIC: POST /api/submissions — anonymous Parent submission
// -----------------------------------------------------------------------------
submissionsRouter.post("/", async (req, res, next) => {
  try {
    const parsed = createSubmissionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const { form_id, answers } = parsed.data;

    // Org-slug optional query param — when present, the form must belong to that
    // org (used by the org-scoped public /org/:slug/submission routes).
    const orgSlug = req.query.org ? String(req.query.org) : undefined;
    const org = orgSlug ? await getOrganizationBySlug(orgSlug) : null;

    const form = await getForm(form_id, org?.id ?? null);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    if (form.status !== "published") {
      res.status(400).json({ error: "Form is not accepting submissions" });
      return;
    }

    const submission = await createSubmission(form, answers);

    // Admin Slack alert (not parents) — fire-and-forget, never blocks the 201.
    const schoolName = submission.school_name ?? "—";
    const studentName = submission.student_name ?? form.title;
    await sendSlackAlert(
      `📥 New submission to *${form.title}*`,
      [
        { title: "Form", value: form.title, short: true },
        { title: "Submitted ID", value: submission.public_id, short: true },
        { title: "School", value: schoolName, short: true },
        { title: "Student", value: studentName, short: true },
      ],
      { fallback: `New submission ${submission.public_id} to ${form.title}` }
    );

    res.status(201).json({
      public_id: submission.public_id,
      message: "Submission received. Thank you.",
    });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// PUBLIC: GET /api/submissions/:publicId — confirmation readback (thin)
// It deliberately returns only a timestamp and status, NOT answers, so
// anonymity is preserved for anyone who finds the URL.
// -----------------------------------------------------------------------------
submissionsRouter.get("/:publicId/public", async (req, res, next) => {
  try {
    const orgSlug = req.query.org ? String(req.query.org) : undefined;
    const org = orgSlug ? await getOrganizationBySlug(orgSlug) : null;
    const submission = await getSubmissionDetail(req.params.publicId, org?.id ?? null, "parent");
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    res.json({
      public_id: submission.public_id,
      status: submission.status,
      submitted_at: submission.submitted_at,
      form_name: submission.form_name,
    });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// The two access guards every row-level route applies, in one place.
//
// ★ They MUST stay together and in this order. `canAccessSchool` is the school
// rule (a School Contact sees only their own school); `canAccessForm` is the
// private-form rule (docs/plans/public-private-forms.md §7.2). Writing them out
// at each of the ten call sites is how one of them eventually gets forgotten on
// a new route — and the failure is silent, because a missing guard looks exactly
// like a route nobody has called yet.
//
// Returns the 403 body to send, or null when the caller may proceed.
// -----------------------------------------------------------------------------
async function submissionAccessError(
  req: Request,
  submission: { school_id: number | null; form_id: number }
): Promise<{ status: number; error: string } | null> {
  if (!canAccessSchool(req.user!, submission.school_id)) {
    return { status: 403, error: "Forbidden: submission belongs to another school" };
  }
  if (!(await canAccessForm(req.user!, submission.form_id))) {
    return { status: 403, error: "Forbidden: no access to this form" };
  }
  return null;
}

// -----------------------------------------------------------------------------
// Shared filter reading for the submission list AND its archive counts.
//
// ONE reader for both. The counts badge ("N archived hidden") is only meaningful
// if it was computed from the exact filter the grid was handed, so a second,
// hand-written parameter list here is precisely how the badge starts describing a
// different query than the rows underneath it.
// -----------------------------------------------------------------------------
async function submissionFiltersFrom(req: Request) {
  // Every caller is org-scoped. A School Contact is narrowed further to their
  // own school; admin and staff may narrow with an optional ?school_id filter.
  return {
    organizationId: req.user!.organization_id,
    schoolId:
      scopedSchoolId(req.user!) ??
      (req.query.school_id ? Number(req.query.school_id) : undefined),
    formId: req.query.form_id ? Number(req.query.form_id) : undefined,
    status: req.query.status ? String(req.query.status) : undefined,
    from: req.query.from ? String(req.query.from) : undefined,
    to: req.query.to ? String(req.query.to) : undefined,
    // Free-text search, and the one column it may be narrowed to. `q_field_id`
    // is only honored together with `q`; a field id on its own would silently
    // filter nothing and look like a search that matched everything.
    //
    // ★ The column is authorized HERE, against the same role-filtered column
    // list the grid and the export preview are built from. A `field_N` the caller
    // may not see is dropped rather than refused: the search then falls back to
    // "any field", which can only return rows the caller could already read — so
    // a hand-crafted request cannot use the search to probe a hidden answer.
    q: req.query.q ? String(req.query.q).slice(0, 200) : undefined,
    qFieldId: await authorizedSearchFieldId(req),
    // The exact-answer filter (the dashboard's "Course Choice #1" dropdown),
    // authorized the same way and for the same reason as `q_field_id`: a field
    // the caller may not see is dropped rather than refused.
    ...(await authorizedAnswerFilter(req)),
    // ★ The viewer travels WITH the filter, so the list and the archive counts
    // narrow together — see the note on SubmissionListFilters.
    viewer: req.user!,
  };
}

// The form field a search is narrowed to, or null for "any field".
//
// Null in every case that is not a deliberate, permitted column choice: no
// `q_field_id`, no `form_id` to check it against, a malformed id, or an id the
// caller's role cannot see on that form.
async function authorizedSearchFieldId(req: Request): Promise<number | null> {
  const raw = req.query.q_field_id ? Number(req.query.q_field_id) : NaN;
  if (!Number.isInteger(raw) || raw <= 0) return null;
  const formId = req.query.form_id ? Number(req.query.form_id) : NaN;
  if (!Number.isInteger(formId) || formId <= 0) return null;
  const visible = filterColumnsForRole(
    await getExportColumns(formId),
    req.user!.role,
    req.user!.role === "admin"
  );
  return visible.some((c) => c.key === `field_${raw}`) ? raw : null;
}

// The field an exact answer is matched against, and the answer itself.
//
// Both halves are needed for the filter to mean anything, so a request carrying
// only one gets neither — the same rule `q_field_id` follows. The field is
// authorized against the caller's visible columns exactly as `q_field_id` is: a
// `field_N` they may not see is dropped rather than refused, so a hand-crafted
// request cannot use the dropdown to probe a hidden answer.
async function authorizedAnswerFilter(
  req: Request
): Promise<{
  answerFieldId: number | null;
  answerFieldIdByForm: Record<number, number> | null;
  answerValue: string | null;
}> {
  const none = { answerFieldId: null, answerFieldIdByForm: null, answerValue: null };
  const value = req.query.answer_value ? String(req.query.answer_value).slice(0, 500) : "";
  if (!value) return none;
  const formId = req.query.form_id ? Number(req.query.form_id) : NaN;
  const rawField = req.query.answer_field_id ? Number(req.query.answer_field_id) : NaN;

  // "All forms": the caller sends one field id per form, because the field id is
  // per form and a single id names a column most rows do not have. Each pair is
  // authorized against ITS OWN form's visible columns, exactly as the single id
  // is below; a form whose id the caller may not see is dropped, never widened.
  if (!Number.isInteger(formId) || formId <= 0) {
    const byForm = await authorizedAnswerFieldsByForm(req);
    return byForm ? { answerFieldId: null, answerFieldIdByForm: byForm, answerValue: value } : none;
  }

  if (!Number.isInteger(rawField) || rawField <= 0) return none;
  const visible = filterColumnsForRole(
    await getExportColumns(formId),
    req.user!.role,
    req.user!.role === "admin"
  );
  return visible.some((c) => c.key === `field_${rawField}`)
    ? { answerFieldId: rawField, answerFieldIdByForm: null, answerValue: value }
    : none;
}

// The per-form half of `authorizedAnswerFilter`. Returns null when the request
// carries no usable map, so the caller falls back to "no filter" rather than to
// a half-applied one.
async function authorizedAnswerFieldsByForm(
  req: Request
): Promise<Record<number, number> | null> {
  const raw = req.query.answer_field_id_by_form;
  if (typeof raw !== "string" || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const out: Record<number, number> = {};
  for (const [formKey, fieldValue] of Object.entries(parsed as Record<string, unknown>)) {
    const formId = Number(formKey);
    const fieldId = Number(fieldValue);
    if (!Number.isInteger(formId) || formId <= 0) continue;
    if (!Number.isInteger(fieldId) || fieldId <= 0) continue;
    const visible = filterColumnsForRole(
      await getExportColumns(formId),
      req.user!.role,
      req.user!.role === "admin"
    );
    if (visible.some((c) => c.key === `field_${fieldId}`)) out[formId] = fieldId;
  }
  return Object.keys(out).length ? out : null;
}

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions — list submissions scoped to their school
// -----------------------------------------------------------------------------
submissionsRouter.get("/", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    // Archive visibility, and the ONE place the grid's flag is read:
    //   omitted / 0  → the normal view; archived rows are HIDDEN
    //   1 / true     → the Archive view; ONLY archived rows
    // There is no "both" mode on purpose. A merged list cannot answer "which of
    // these is put away?", so the reader could not tell an archived row from an
    // active one — and every count, export and action downstream would have to
    // carry that doubt. Two lists, one at a time, keeps the question answerable.
    //
    // Accepts "true" as well as "1" because the client builds this from a
    // boolean, and `String(true)` is "true" — a URL that says ?archived=true and
    // silently returns the unarchived list would be a lie the type system cannot
    // see through.
    const archived = req.query.archived === "1" || req.query.archived === "true";
    const submissions = await listSubmissions({ ...(await submissionFiltersFrom(req)), archived });
    res.json(submissions);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/archive/counts — how many rows the CURRENT filter
// puts on each side of the archive line ({ active, archived }).
//
// Exists so the UI can say what it is hiding. Without it, a filtered grid with
// the Archive toggle off looks identical whether four of its rows were archived
// or four never matched — the two only differ by a number the client cannot
// compute from a list it never received.
//
// Registered at a two-segment path so it can never be captured by the
// single-segment `GET /:publicId` below, whatever order these are wired in.
// -----------------------------------------------------------------------------
submissionsRouter.get("/archive/counts", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    res.json(await submissionArchiveCounts(await submissionFiltersFrom(req)));
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/answer-values?field_id=[&form_id=] — the distinct
// answers one field holds across the rows the CURRENT filter selects.
//
// Feeds the dashboard's "Course Choice #1" dropdown. The options come from the
// answers themselves rather than from the form's configured option list, so an
// option nobody chose is never offered and a free-text answer still appears.
//
// `form_id` is required: a field id is unique across forms, so without it the
// answer to "which form's field is this?" is not knowable and the visibility
// check below would have to guess. The "All forms" dropdown asks once per form
// that has the question and merges the lists, rather than asking once for all of
// them — which is also what keeps the check exact.
//
// The filters are read by the SAME reader as the list, and the answer filter
// itself is stripped: choosing "NC Math" must not leave it as the only option.
// Registered at a two-segment path, like the counts route, so it can never be
// captured by `GET /:publicId`.
// -----------------------------------------------------------------------------
submissionsRouter.get("/answer-values", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const fieldId = req.query.field_id ? Number(req.query.field_id) : NaN;
    if (!Number.isInteger(fieldId) || fieldId <= 0) {
      res.status(400).json({ error: "field_id is required" });
      return;
    }
    const formId = req.query.form_id ? Number(req.query.form_id) : NaN;
    if (!Number.isInteger(formId) || formId <= 0) {
      res.status(400).json({ error: "form_id is required" });
      return;
    }
    // The field must be one this caller can see on that form — the same
    // authorization the list applies to `answer_field_id`, so the dropdown can
    // never be used to enumerate a hidden column's answers.
    //
    // ★ Staff-only columns are included, because the caller's ROLE is what
    // decides them: `filterColumnsForRole` keeps a staff-only column whose access
    // list names this role. Passing `false` here made a staff-only Course Choice
    // #1 invisible to staff even when it was granted to them, so the dropdown
    // 403'd and silently vanished — while an admin, who sees every column, got it.
    const visible = filterColumnsForRole(await getExportColumns(formId), req.user!.role, true);
    if (!visible.some((c) => c.key === `field_${fieldId}`)) {
      res.status(403).json({ error: "Forbidden: no access to this field" });
      return;
    }
    const {
      answerFieldId: _ignoredField,
      answerFieldIdByForm: _ignoredFieldByForm,
      answerValue: _ignoredValue,
      ...filters
    } = await submissionFiltersFrom(req);
    res.json(await listSubmissionAnswerValues({ ...filters, fieldId }));
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/:publicId — full detail with answers + fields
// -----------------------------------------------------------------------------
submissionsRouter.get("/:publicId", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    // A School Contact may only view submissions belonging to their own school,
    // and nobody may read a row on a private form they hold no grant for.
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    res.json(submission);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: PATCH /api/submissions/:publicId/status — update workflow state
// -----------------------------------------------------------------------------
submissionsRouter.patch("/:publicId/status", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const parsed = updateSubmissionStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    await updateSubmissionStatus(submission.id, parsed.data.status);
    const updated = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/submissions/:publicId/archive — hide a submission from every
// view (lists, counts, exports, reports, document lists) without deleting it.
//
// Staff and school contacts, not admin-only — matching the rest of this router.
// The row is resolved by public id (org-scoped) and then gated on the actor's
// school, so the reach of this endpoint is the actor's own schools either way;
// making it admin-only only decided *who inside a school* could do it, and left
// the staff member who is actually looking at the queue unable to put anything
// away. DELETE below is the one that stays admin-only, because it is the one that
// cannot be undone.
//
// Reversible and non-destructive: every answer, staff-only field, ad-hoc field and
// generated document stays exactly where it was, which is what makes Restore a
// single column update rather than a rebuild. The app's one destructive path for a
// submission is `DELETE /:publicId` below, and it can only be reached once this
// one has already been applied.
//
// 409 when the row is already archived rather than a silent 200: the action has
// a visible effect (the button becomes "Restore"), so "nothing changed" must be
// distinguishable from "it changed and you are seeing a stale page". The guard
// lives in the UPDATE's WHERE clause (`archived_at IS NULL`), so two concurrent
// clicks cannot both report success.
// -----------------------------------------------------------------------------
submissionsRouter.post("/:publicId/archive", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const changed = await archiveSubmission(submission.id, req.user!.id);
    if (!changed) {
      res.status(409).json({ error: "This submission is already archived." });
      return;
    }
    // Re-read and return the detail so the client renders the banner and the
    // Restore button from the server's own state rather than from its guess about
    // what the POST did.
    const updated = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/submissions/:publicId/restore — return a submission to every
// view.
//
// Same guards as the archive above, and for the same reason: the action is only
// half a feature if whoever put something away cannot get it back. Workflow
// status is untouched by both directions, so restoring lands on the status the
// submission held when it was archived. That is the property the separate
// `archived_at` column buys over a `status = 'archived'` value: there is no
// remembered status to get out of step with the row.
// -----------------------------------------------------------------------------
submissionsRouter.post("/:publicId/restore", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const changed = await restoreSubmission(submission.id);
    if (!changed) {
      res.status(409).json({ error: "This submission is not archived." });
      return;
    }
    const updated = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// ADMIN: DELETE /api/submissions/:publicId — delete an ARCHIVED submission for
// good, with its answers, ad-hoc fields and document rows.
//
// THE ORDER IS THE DESIGN: archive first, then delete. Every control in the app
// therefore asks the reader to make the reversible move before it offers the
// irreversible one, and the extra step is where a second look is cheap. The rule
// is enforced in `deleteSubmission`'s own WHERE clause (`archived_at IS NOT
// NULL`), not by a check here — see that function for why the predicate has to
// live in the statement.
//
// 409, not 403, for a row that is not archived. The actor IS allowed to delete
// archived submissions here; what is wrong is the row's state, and a 403 would
// tell an admin to go and get a permission they already have. It also matches
// what archive/restore answer for a no-op, so "the row was not in the state this
// action needs" reads the same in all three endpoints.
//
// 204 with no body: there is no row left to return, and the client's next move is
// to refresh the list it came from. Returning the old detail would be a body
// describing something that no longer exists.
//
// Admin-only, unlike archive/restore. Deleting destroys the submission's answers
// and its links to any generated document, and unlike archiving that cannot be
// walked back — so it is the one submission action that stays administrative.
//
// ONE KNOWN, DELIBERATELY UNCLOSED WINDOW: a fire-and-forget document generation
// (see `generateDocument` in google/docs.ts, started by POST
// /api/documents/:id/generate) can be in flight while this
// runs. If its `documents` INSERT lands between `deleteSubmission`'s child removes
// and its parent remove, the new child re-blocks the parent and this answers 500
// rather than 204 — retrying succeeds and leaves nothing behind. Closing it would
// need ON DELETE CASCADE on the live child keys (a schema change on a database
// this app did not create) or a cross-instance lock (there is none; an in-process
// guard serializes nothing under App Service scale-out and would be a false
// guarantee). The full description is on the Swagger path for this route.
// -----------------------------------------------------------------------------
submissionsRouter.delete("/:publicId", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    // Resolve first so an unknown id is 404 and another school's id is 403. Without
    // this the delete's own WHERE would answer 409 for a submission the actor
    // cannot even see, which reads as "archive it first" and would be advice about
    // someone else's data.
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const deleted = await deleteSubmission(submission.id);
    if (!deleted) {
      res.status(409).json({ error: "This submission must be archived before it can be deleted." });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: PUT /api/submissions/:publicId/values — edit submission answers
// (staff/admin correcting parent input across all fields, incl. staff-only)
// -----------------------------------------------------------------------------
submissionsRouter.put("/:publicId/values", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const parsed = updateSubmissionValuesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    await updateSubmissionValues(submission.id, parsed.data.answers, {
      staffOnly: parsed.data.staff_only === true,
      updaterId: req.user!.id,
    });
    // ★ No document generation here any more. Generation is an explicit, one-shot
    // action on a row in the Generate Document panel (docs/plans/google-doc.md
    // §16); a staff-only save no longer creates a document as a side effect.
    const updated = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: PUT /api/submissions/values/batch — write ONE staff-only column across
// many submissions (the grid's bulk column editor, docs/plans/column-bulk-edit.md)
//
// ★ Registered BEFORE `/:publicId/values` would ever need to match it — the two
// paths differ in shape (`/values/batch` is not `/:publicId/values`), so order is
// not load-bearing here, but the literal `values` segment is why this route is
// declared above the parameterised ones: a future `/:publicId/...` route must
// never be able to swallow it.
//
// Deliberately narrower than the single-submission PUT:
//   • staff-only fields only — a `field_id` naming a parent field is a 400 for the
//     whole request, because bulk mode is a staff-only affordance and a partially
//     applied batch would be the worst of both outcomes;
//   • every row is re-authorized (school + form + the field's role grant) before
//     it is written, and a row that fails is reported in `failed[]` rather than
//     failing the batch — one archived or moved row must not undo the other 39.
//
// The write itself goes through the SAME `updateSubmissionValues` as the single
// path, so the staff audit stamp (`staff_fields_updated_by/_at`) behaves
// identically in both modes. Neither mode generates documents: that is an
// explicit one-shot action on a Generate Document panel row (§16).
// -----------------------------------------------------------------------------
submissionsRouter.put("/values/batch", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const parsed = bulkUpdateSubmissionValuesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const { updates } = parsed.data;

    // One column list per form, resolved lazily: a batch normally names a single
    // form, so this is one query rather than one per row.
    const columnsByForm = new Map<number, { field_id: number; staff_only: boolean; roles: string[] | null }[]>();
    const columnsFor = async (formId: number) => {
      const cached = columnsByForm.get(formId);
      if (cached) return cached;
      const cols = withFieldId(await getExportColumns(formId));
      columnsByForm.set(formId, cols);
      return cols;
    };

    const failed: { public_id: string; error: string }[] = [];
    let saved = 0;

    for (const update of updates) {
      try {
        const submission = await getSubmissionByPublicId(update.public_id, req.user!.organization_id);
        if (!submission) {
          failed.push({ public_id: update.public_id, error: "Submission not found" });
          continue;
        }
        const denied = await submissionAccessError(req, submission);
        if (denied) {
          failed.push({ public_id: update.public_id, error: denied.error });
          continue;
        }
        const columns = await columnsFor(submission.form_id);
        const writable = new Map(columns.filter((c) => c.staff_only).map((c) => [c.field_id, c]));
        const notStaffOnly = update.answers.find((a) => !writable.has(Number(a.field_id)));
        if (notStaffOnly) {
          failed.push({
            public_id: update.public_id,
            error: `Field ${notStaffOnly.field_id} is not a staff-only field of this form`,
          });
          continue;
        }
        // The field's role grant is the WRITE authorization, read through the same
        // filter the preview uses for reads — so a role can never write a column
        // it would not have been shown.
        const granted = new Set(
          filterColumnsForRole(columns, req.user!.role, true)
            .filter((c) => c.staff_only)
            .map((c) => c.field_id)
        );
        const ungranted = update.answers.find((a) => !granted.has(Number(a.field_id)));
        if (ungranted) {
          failed.push({
            public_id: update.public_id,
            error: "Forbidden: no access to this staff-only field",
          });
          continue;
        }

        await updateSubmissionValues(submission.id, update.answers, {
          staffOnly: true,
          updaterId: req.user!.id,
        });
        saved += 1;
      } catch (err) {
        // A per-row failure is data about the batch, not a reason to abandon it.
        failed.push({
          public_id: update.public_id,
          error: err instanceof Error ? err.message : "Could not save this submission",
        });
      }
    }

    res.json({ saved, failed });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/:publicId/documents — list document rows for a
// submission (used by the detail card). Reuses the staff school ownership check.
// -----------------------------------------------------------------------------
submissionsRouter.get("/:publicId/documents", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const documents = submission.documents;
    res.json(documents);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/:publicId/adhoc — list staff-only ad-hoc fields
// -----------------------------------------------------------------------------
submissionsRouter.get("/:publicId/adhoc", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const fields = await listAdhocFields(submission.id);
    res.json(fields);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/submissions/:publicId/adhoc — add a staff-only ad-hoc field
// -----------------------------------------------------------------------------
submissionsRouter.post("/:publicId/adhoc", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const parsed = createAdhocFieldSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const existing = await listAdhocFields(submission.id);
    const nextSort = existing.length ? Math.max(...existing.map((f) => f.sort_order)) + 1 : 0;
    const field = await createAdhocField({
      submissionId: submission.id,
      label: parsed.data.label,
      type: parsed.data.type,
      options: parsed.data.options ?? null,
      value: parsed.data.value ?? null,
      sortOrder: nextSort,
      createdBy: req.user!.id,
    });
    res.status(201).json(field);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: PUT /api/submissions/:publicId/adhoc/:fieldId — update an ad-hoc field
// -----------------------------------------------------------------------------
submissionsRouter.put("/:publicId/adhoc/:fieldId", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const parsed = updateAdhocFieldSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const fieldId = Number(req.params.fieldId);
    // ★ `Number(f.id)` — "convert at the COMPARISON" (routes/users.ts states the
    // rule, measured against a live database: a numeric column comes back as
    // TEXT, `{"id":"1"}`). `fieldId` is parsed from the URL, so `"5" === 5` is
    // false and this lookup found nothing for a row the page had just rendered
    // from the same table. Two environments, identical code, one of them 404s.
    const current = (await listAdhocFields(submission.id)).find((f) => Number(f.id) === fieldId);
    if (!current) {
      res.status(404).json({ error: "Ad-hoc field not found on this submission" });
      return;
    }
    const updated = await updateAdhocField(fieldId, {
      label: parsed.data.label,
      type: parsed.data.type,
      options: parsed.data.options ?? null,
      value: parsed.data.value ?? null,
    });
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/:publicId/attachments — the Attachments card list
// (docs/plans/staff-attachments.md)
//
// Returns everything the card needs in one response: the rows, whether THIS
// viewer may upload right now, whether the folder is reachable, and the cap —
// so the client never re-derives the access rule and cannot disagree with the
// API about who may upload.
// -----------------------------------------------------------------------------
submissionsRouter.get("/:publicId/attachments", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    res.json({
      attachments: submission.attachments,
      // Links are returned here too so a card refresh gets both groups in one
      // round trip (docs/plans/staff-attachments.md §5.5).
      links: submission.links,
      can_upload: submission.attachments_can_upload,
      enabled: submission.attachments_enabled,
      folder_valid: submission.attachments_folder_valid,
      max: MAX_SUBMISSION_ATTACHMENTS,
    });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/submissions/:publicId/attachments/:id/link — mint a link
//
// Returns a short-lived (10 min) token scoped to THIS user and THIS attachment.
// The client calls it on click, so a page that has been open for hours still
// produces a working link — which embedding the 15-minute session token did not.
//
// Minting requires the normal Authorization header, so the caller is already
// authenticated; the token it returns proves only "this user may open this file
// for the next ten minutes".
// -----------------------------------------------------------------------------
submissionsRouter.post("/:publicId/attachments/:id/link", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const attachmentId = Number(req.params.id);
    if (!Number.isInteger(attachmentId) || attachmentId <= 0) {
      res.status(400).json({ error: "Invalid attachment id" });
      return;
    }
    const row = submission.attachments.find((a) => Number(a.id) === attachmentId);
    if (!row) {
      res.status(404).json({ error: "Attachment not found on this submission" });
      return;
    }
    const token = signAttachmentLinkToken({
      userId: req.user!.id,
      submissionId: submission.id,
      attachmentId,
    });
    res.json({ url: `/api/submissions/${submission.public_id}/attachments/${attachmentId}?t=${encodeURIComponent(token)}` });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/submissions/:publicId/attachments/:id — open one file
//
// A 302 to Drive rather than proxying the bytes: with no size cap, streaming a
// video through this process would tie up an instance for the whole download.
//
// ★ Accepts a scoped `?t=` link token instead of the Authorization header,
// because a plain <a href> cannot send a header. The token names ONE user and
// ONE attachment; this route re-reads that user's real role and organization
// from the database and applies the ordinary guards, so a link cannot outlive a
// revoked role or reach another submission's file.
// -----------------------------------------------------------------------------
submissionsRouter.get("/:publicId/attachments/:id", requireAuthOrAttachmentToken, async (req, res, next) => {
  try {
    // A link token proves identity only; the account's CURRENT role and tenant
    // are what authorize the read, so they come from the database.
    if (req.attachmentLink) {
      const user = await getUserById(Number(req.attachmentLink.sub));
      if (!user || !user.active) {
        res.status(401).json({ error: "This link has expired. Reload the page and click the file again." });
        return;
      }
      req.user = {
        id: user.id,
        email: user.email,
        role: user.role,
        school_id: user.school_id,
        organization_id: user.organization_id,
      };
    }
    if (!req.user || !["staff", "cdm_contact", "admin"].includes(req.user.role)) {
      res.status(403).json({ error: "Forbidden: insufficient role" });
      return;
    }

    const submission = await getSubmissionDetail(req.params.publicId, req.user.organization_id, req.user.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const attachmentId = Number(req.params.id);
    if (!Number.isInteger(attachmentId) || attachmentId <= 0) {
      res.status(400).json({ error: "Invalid attachment id" });
      return;
    }
    // A link is bound to the file it was minted for: editing the URL to another
    // submission or another attachment is refused rather than followed.
    if (
      req.attachmentLink &&
      (Number(req.attachmentLink.submissionId) !== Number(submission.id) ||
        Number(req.attachmentLink.attachmentId) !== attachmentId)
    ) {
      res.status(403).json({ error: "This link is not valid for this file." });
      return;
    }
    const row = submission.attachments.find((a) => Number(a.id) === attachmentId);
    if (!row) {
      res.status(404).json({ error: "Attachment not found on this submission" });
      return;
    }

    // ★ Relay the bytes rather than redirecting to Drive. Every file is owned by
    // the app's OAuth account, so it is private to that account: a `webViewLink`
    // sends a signed-in staff member to Google's sign-in page. The app proves
    // access with its own credentials and streams the file back, exactly as the
    // generated-document PDF route does.
    const file = await downloadAttachmentFromDrive(row.drive_file_id);
    const safeName = (row.file_name || file.name || `attachment-${attachmentId}`).replace(
      /[^\w\-. ]+/g,
      "_"
    );
    res.setHeader("Content-Type", file.mimeType);
    // `inline` so a PDF or image opens in the tab; the browser still downloads
    // types it cannot render.
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
    if (file.sizeBytes !== null) res.setHeader("Content-Length", String(file.sizeBytes));
    file.stream.on("error", (err) => {
      // Headers are already sent, so the connection is all that can be closed.
      // eslint-disable-next-line no-console
      console.error(`[attachments] stream failed for ${row.drive_file_id}:`, err);
      res.destroy(err);
    });
    file.stream.pipe(res);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// ADMIN: DELETE /api/submissions/:publicId/attachments/:id — remove a file
//
// ★ ADMIN-ONLY, deliberately. Deleting an attachment destroys the only copy of
// a document a parent or colleague supplied, and the uploader is not necessarily
// the right person to decide that later (a queue worker who attached the wrong
// scan on day one should not be able to erase it from the record months on).
// The card hides the ✕ from everyone else; this is the control.
//
// ★ Drive FIRST, then the row. A failure between the two leaves a file with no
// row (harmless, and recoverable by hand); the reverse order would leave a row
// pointing at a file that is gone.
// -----------------------------------------------------------------------------
submissionsRouter.delete("/:publicId/attachments/:id", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const attachmentId = Number(req.params.id);
    if (!Number.isInteger(attachmentId) || attachmentId <= 0) {
      res.status(400).json({ error: "Invalid attachment id" });
      return;
    }
    const row = submission.attachments.find((a) => Number(a.id) === attachmentId);
    if (!row) {
      res.status(404).json({ error: "Attachment not found on this submission" });
      return;
    }
    const deletedFromDrive = await deleteDriveFile(row.drive_file_id);
    if (!deletedFromDrive) {
      res.status(502).json({
        error: "Could not remove the file from Google Drive. Nothing was changed; try again.",
      });
      return;
    }
    await deleteAttachmentRow(submission.id, attachmentId);
    res.json(await listAttachmentsBySubmission(submission.id));
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/submissions/:publicId/links — add a link
// (docs/plans/staff-attachments.md §3.6, §5.5)
//
// ★ The URL rule is enforced HERE, not only in the card. `https://` is the
// brief's requirement, and `isHttpsUrl` (schemas.ts) adds the host check that
// makes the stored value safe to render as an href. A caller that skips the
// client — curl, a script — is held to the same rule.
//
// The gate is the attachments gate: a link is the same class of staff-only
// material as a file, so a role that may not attach a file may not add a link.
// -----------------------------------------------------------------------------
submissionsRouter.post("/:publicId/links", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const parsed = createSubmissionLinkSchema.safeParse(req.body);
    if (!parsed.success) {
      // The card shows the first message verbatim, so the client and the server
      // say the same sentence about the same field.
      const first = parsed.error.issues[0];
      res.status(400).json({ error: first?.message ?? "Invalid link." });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const form = await getForm(submission.form_id);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    const gate = await attachmentsAccessErrorForForm({ role: String(req.user!.role) }, form);
    if (gate) {
      res.status(gate.status).json({ error: gate.error });
      return;
    }
    const created = await createLink({
      submissionId: submission.id,
      title: parsed.data.title,
      url: parsed.data.url,
      createdBy: req.user!.id,
    });
    // Re-read so the response carries the creator's display name, exactly as
    // the list does.
    res.status(201).json((await getLink(submission.id, created.id)) ?? created);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// ADMIN: DELETE /api/submissions/:publicId/links/:id — remove a link
//
// ★ ADMIN-ONLY, for the same reason as deleting an attachment (D2): the person
// who added a link is not necessarily the right person to decide later that it
// should not be on the record. Nothing external is deleted — the page was never
// ours — so this is a single row delete.
// -----------------------------------------------------------------------------
submissionsRouter.delete("/:publicId/links/:id", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const linkId = Number(req.params.id);
    if (!Number.isInteger(linkId) || linkId <= 0) {
      res.status(400).json({ error: "Invalid link id" });
      return;
    }
    const removed = await deleteLinkRow(submission.id, linkId);
    if (!removed) {
      res.status(404).json({ error: "Link not found on this submission" });
      return;
    }
    res.json(await listLinksBySubmission(submission.id));
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: DELETE /api/submissions/:publicId/adhoc/:fieldId — remove an ad-hoc field
// -----------------------------------------------------------------------------
submissionsRouter.delete("/:publicId/adhoc/:fieldId", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const fieldId = Number(req.params.fieldId);
    // Same coercion as the PUT above, for the same reason.
    const current = (await listAdhocFields(submission.id)).find((f) => Number(f.id) === fieldId);
    if (!current) {
      res.status(404).json({ error: "Ad-hoc field not found on this submission" });
      return;
    }
    await deleteAdhocField(fieldId);
    const fields = await listAdhocFields(submission.id);
    res.json(fields);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: Test Assigned (docs/plans/test-assigned.md §5)
//
// One row per (Course Title, Assigned) pair on a submission. Four routes, all
// gated by the same two things:
//   • the staff-only rule (`submissionAccessError` — school + private form), and
//   • the `test_assigned_enabled` Settings switch, enforced HERE and not only by
//     hiding the card: a hidden card is a courtesy, the API is the control.
//
// Rows are scoped to their submission in the SQL itself, so a row id from another
// submission simply does not match rather than being fetched and then compared.
// -----------------------------------------------------------------------------

/** The Settings gate. Answers 403 when the feature is off. */
async function testAssignedDisabled(): Promise<boolean> {
  const raw = await getSetting(TEST_ASSIGNED_ENABLED_KEY);
  return raw?.trim().toLowerCase() !== "true";
}

submissionsRouter.get("/:publicId/test-assignments", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    if (await testAssignedDisabled()) {
      res.status(403).json({ error: "Test Assigned is disabled" });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    res.json(await listTestAssignments(submission.id));
  } catch (err) {
    next(err);
  }
});

submissionsRouter.post("/:publicId/test-assignments", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    if (await testAssignedDisabled()) {
      res.status(403).json({ error: "Test Assigned is disabled" });
      return;
    }
    const parsed = testAssignmentSchema.safeParse(req.body);
    if (!parsed.success) {
      // The card shows the first message verbatim, so the client and the server
      // say the same sentence about the same field.
      const first = parsed.error.issues[0];
      res.status(400).json({ error: first?.message ?? "Invalid test assignment." });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const created = await createTestAssignment({
      submissionId: submission.id,
      courseTitle: parsed.data.course_title,
      assigned: parsed.data.assigned,
      createdBy: req.user!.id,
    });
    res.status(201).json(created);
  } catch (err) {
    next(err);
  }
});

submissionsRouter.put("/:publicId/test-assignments/:id", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    if (await testAssignedDisabled()) {
      res.status(403).json({ error: "Test Assigned is disabled" });
      return;
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid test assignment id" });
      return;
    }
    const parsed = testAssignmentSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      res.status(400).json({ error: first?.message ?? "Invalid test assignment." });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const updated = await updateTestAssignment({
      submissionId: submission.id,
      id,
      courseTitle: parsed.data.course_title,
      assigned: parsed.data.assigned,
    });
    if (!updated) {
      res.status(404).json({ error: "Test assignment not found" });
      return;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

submissionsRouter.delete("/:publicId/test-assignments/:id", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    if (await testAssignedDisabled()) {
      res.status(403).json({ error: "Test Assigned is disabled" });
      return;
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid test assignment id" });
      return;
    }
    const submission = await getSubmissionDetail(req.params.publicId, req.user!.organization_id, req.user!.role);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    const denied = await submissionAccessError(req, submission);
    if (denied) {
      res.status(denied.status).json({ error: denied.error });
      return;
    }
    const removed = await deleteTestAssignment(submission.id, id);
    if (!removed) {
      res.status(404).json({ error: "Test assignment not found" });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// ADMIN: POST /api/submissions/:publicId/adhoc/:fieldId/promote
// Make a captured question a real form field
// (docs/plans/google-form-undefined-fields.md §11 — the escalation path)
//
// ★ ADMIN-only, deliberately, and it is not an oversight about who does the work:
// this writes to `form_fields`, the form's DEFINITION, and every other route that
// touches it is admin-only (`PUT /api/forms/:id`). Letting a queue worker promote
// would hand them form-design rights one field at a time. It also rewrites OTHER
// people's submissions, which is an admin-scale action however convenient it is
// from the detail page.
//
// Responds with the new field, how many submissions were migrated, and the
// re-read submission — so the page can re-render without a second round trip,
// and can say "promoted, 3 submissions migrated" rather than "done".
// -----------------------------------------------------------------------------
submissionsRouter.post(
  "/:publicId/adhoc/:fieldId/promote",
  requireAuth,
  requireRoles("admin"),
  async (req, res, next) => {
    try {
      // The empty body is the normal case, so an absent body is a valid request
      // rather than a validation failure.
      const parsed = promoteAdhocFieldSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
        return;
      }
      const submission = await getSubmissionDetail(
        req.params.publicId,
        req.user!.organization_id,
        req.user!.role
      );
      if (!submission) {
        res.status(404).json({ error: "Submission not found" });
        return;
      }
      const denied = await submissionAccessError(req, submission);
      if (denied) {
        res.status(denied.status).json({ error: denied.error });
        return;
      }
      const fieldId = Number(req.params.fieldId);
      // Same coercion as the PUT and DELETE routes above. This is the one that
      // was REPORTED: the row was on screen (rendered from `detail.adhocFields`)
      // and this lookup still missed it, so Promote answered "Ad-hoc field not
      // found on this submission" for a field the page was displaying.
      const current = (await listAdhocFields(submission.id)).find((f) => Number(f.id) === fieldId);
      if (!current) {
        res.status(404).json({ error: "Ad-hoc field not found on this submission" });
        return;
      }

      const { field, migrated } = await promoteAdhocFieldToFormField({
        submissionId: submission.id,
        formId: submission.form_id,
        adhocFieldId: fieldId,
        type: parsed.data.type,
        options: parsed.data.options ?? null,
        required: parsed.data.required,
        staffOnly: parsed.data.staff_only,
        backfill: parsed.data.backfill,
      });

      // Re-read rather than patching the copy in hand: the promoted answer has
      // moved from `adhocFields` into `values`, which is two changes to two
      // arrays, and guessing at them is how the page ends up disagreeing with
      // the database.
      const updated = await getSubmissionDetail(
        req.params.publicId,
        req.user!.organization_id,
        req.user!.role
      );

      res.json({ field, migrated_submissions: migrated, submission: updated });
    } catch (err) {
      next(err);
    }
  }
);
