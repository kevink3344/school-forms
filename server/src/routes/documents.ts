import { Router, type Request, type Response, type NextFunction } from "express";
import { requireAuth, requireRoles, verifyAccessToken, scopedSchoolId } from "../auth.js";
import type { FormViewer } from "../access/formAccess.js";
import {
  listDocuments,
  getDocumentById,
  createDocument,
  updateDocumentInputs,
  deleteDocumentRow,
  deleteDocumentRowForced,
  recordDocumentEvent,
  listDocumentEvents,
} from "../db/documents.js";
import { generateDocument, regenerateDocument, getDocumentPdf } from "../google/docs.js";
import { trashDriveFile } from "../google/drive-upload.js";
import { getSetting, getSubmissionById, getForm } from "../db/queries.js";
import { createDocumentSchema, updateDocumentSchema, regenerateDocumentSchema } from "../schemas.js";
import { canGenerateDocument, resolveDocOptions } from "../db/schema.js";
import {
  documentsEnabledFor,
  canGenerateDocuments,
  canOverwriteDocuments,
} from "../settings-roles.js";

export const documentsRouter = Router();

// Gate the Documents feature per-role via the documents_link setting. If the
// caller's role is not enabled, refuse the request (the sidebar link is also
// hidden client-side; this is the defensive server-side gate).
export async function documentsEnabled(req: Request, res: Response, next: NextFunction) {
  try {
    const raw = await getSetting("documents_link");
    if (!documentsEnabledFor(raw, req.user!.role)) {
      res.status(403).json({ error: "Documents is disabled for your role" });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}

// Gate ONE capability (docs/plans/google-doc.md §17). `documentsEnabled` only
// asks "may this role see Documents at all" (View); the write paths ask for the
// specific capability they perform, so a View-only role (School Contact,
// Reviewer) cannot add, edit, delete or generate a row.
export function requireDocumentCapability(
  capability: "generate" | "overwrite",
  message: string
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw = await getSetting("documents_link");
      const allowed =
        capability === "generate"
          ? canGenerateDocuments(raw, req.user!.role)
          : canOverwriteDocuments(raw, req.user!.role);
      if (!allowed) {
        res.status(403).json({ error: message });
        return;
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

// Every document query is bounded by the caller's organization; a school-scoped
// role is narrowed further to its own school when it has one. Reading a document
// therefore uses the same scope as listing documents, so a row that appears in
// the list can always be opened.
//
// ★ The VIEWER travels with the scope for the same reason: the private-form rule
// is applied inside `listDocuments`/`getDocumentById` from this object, so the
// list and the by-id read narrow identically and a listed document always opens
// (docs/plans/public-private-forms.md §7.2).
function documentScope(user: {
  role: string;
  school_id: number | null;
  organization_id: number | null;
  id: number;
}): { schoolId?: number; organizationId: number | null; viewer: FormViewer } {
  const schoolId = scopedSchoolId(user);
  const base = schoolId === undefined
    ? { organizationId: user.organization_id }
    : { schoolId, organizationId: user.organization_id };
  return { ...base, viewer: user };
}

// -----------------------------------------------------------------------------
// STAFF: GET /api/documents — the Documents list page.
// Staff and admin see their whole organization; a School Contact sees only
// their school. Returns the enriched ListDocumentRow[] (student/school/course/
// phase fields + document_id + status).
// -----------------------------------------------------------------------------
documentsRouter.get("/", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, async (req, res, next) => {
  try {
    const rows = await listDocuments(documentScope(req.user!));
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// Validate a row's inputs against the FORM's own document options
// (docs/plans/per-form-document-options.md D10).
//
// The Status list is per form now, so `report_status` can no longer be a static
// enum in the Zod schema — a Gov form accepts `Selected` / `Not Selected` while
// a CDM form accepts `Met` / `Not Met`. This is the gate; the client is a
// convenience and is never trusted. Returns an error message, or null when the
// inputs are acceptable.
//
// A stored value that is no longer in the list is still accepted on UPDATE: an
// admin can edit a form's options while a Pending row holds the old value, and
// refusing to save that row would strand it (§5.3). The check is on the VALUE
// BEING WRITTEN, and only when it differs from what is already stored.
// -----------------------------------------------------------------------------
async function documentInputError(
  formId: number,
  input: { course_title: string; report_status: string },
  current?: { course_title: string | null; report_status: string | null }
): Promise<string | null> {
  const form = await getForm(formId);
  const options = resolveDocOptions(form);
  for (const option of options) {
    const value =
      option.key === "course_title" ? input.course_title : input.report_status;
    if (option.required && !value.trim()) {
      return `${option.label} is required`;
    }
    if (option.kind === "text" && option.max_length && value.length > option.max_length) {
      return `${option.label} must be ${option.max_length} characters or fewer`;
    }
    if (option.kind === "select" && option.options?.length) {
      const unchanged =
        current &&
        (option.key === "course_title" ? current.course_title : current.report_status) === value;
      if (!unchanged && !option.options.includes(value)) {
        return `${option.label} must be one of: ${option.options.join(", ")}`;
      }
    }
  }
  return null;
}

// -----------------------------------------------------------------------------
// STAFF: POST /api/documents — create a row in the Generate Document panel.
// One row = one pending document, carrying the Course Title staff typed and the
// Status they picked (docs/plans/google-doc.md §16.6). The row starts Pending and
// generates nothing yet: generation is a separate, explicit, one-shot action on
// that row.
//
// Ownership is checked against the submission the row is being attached to, using
// the same scope as the list, so a row can only be created on a submission the
// caller can already open.
// -----------------------------------------------------------------------------
documentsRouter.post("/", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("generate", "Your role cannot add documents"), async (req, res, next) => {
  try {
    const parsed = createDocumentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const submission = await getSubmissionById(parsed.data.submission_id);
    if (!submission) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    // Re-use the by-id scope rule (org, plus the school for a school-scoped role).
    const scope = documentScope(req.user!);
    if (scope.organizationId !== null && submission.organization_id !== scope.organizationId) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }
    if (scope.schoolId !== undefined && submission.school_id !== scope.schoolId) {
      res.status(404).json({ error: "Submission not found" });
      return;
    }

    const inputError = await documentInputError(submission.form_id, parsed.data);
    if (inputError) {
      res.status(400).json({ error: inputError });
      return;
    }

    const row = await createDocument(
      submission.id,
      req.user!.id,
      parsed.data.course_title,
      parsed.data.report_status
    );
    res.status(201).json(row);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: PUT /api/documents/:id — edit a row that has NOT been generated.
// The freeze is enforced in SQL (`status = 'Pending' AND document_id IS NULL`),
// not by a read-then-write here, so a row being generated concurrently cannot
// have its inputs rewritten underneath the Google job. A row that has been used
// answers 409: it is the record of a document that exists, and an admin
// regenerates rather than rewrites it.
// -----------------------------------------------------------------------------
documentsRouter.put("/:id", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("generate", "Your role cannot edit documents"), async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }
    const parsed = updateDocumentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    const submission = await getSubmissionById(doc.submission_id);
    if (submission) {
      // Validated against the FORM's options, with the stored values passed as
      // the "unchanged" escape hatch — an admin may have removed a value from
      // the list after this row was created (§5.3).
      const inputError = await documentInputError(submission.form_id, parsed.data, doc);
      if (inputError) {
        res.status(400).json({ error: inputError });
        return;
      }
    }
    const updated = await updateDocumentInputs(dbId, parsed.data.course_title, parsed.data.report_status);
    if (!updated) {
      res.status(409).json({
        error: "This document has already been generated and can no longer be edited.",
      });
      return;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: DELETE /api/documents/:id — remove a row that has NOT been generated.
// The edit drawer's Delete. Same freeze as PUT: a row that has produced a
// document is the record of a file in Drive, so it answers 409 rather than
// orphaning the file.
// -----------------------------------------------------------------------------
documentsRouter.delete("/:id", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("generate", "Your role cannot delete documents"), async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }
    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    const removed = await deleteDocumentRow(dbId);
    if (!removed) {
      res.status(409).json({
        error: "This document has already been generated and can no longer be deleted.",
      });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// ADMIN: POST /api/documents/:id/remove — take a GENERATED row off the list and
// trash its Drive file (docs/plans/document-naming.md §13).
//
// ★ Admin-only, and separate from DELETE /:id on purpose. That route removes a
// row staff have not generated yet (nothing to lose). This one destroys a record
// of work that exists, so it takes the Overwrite capability — the same grant that
// already means "may replace someone's document".
//
// ★ The file is TRASHED, not deleted: recoverable in Drive for 30 days. The row
// is removed only after the trash succeeds, so a Drive failure leaves the row
// (and its pointer) intact rather than orphaning the file.
// -----------------------------------------------------------------------------
documentsRouter.post("/:id/remove", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("overwrite", "Your role cannot remove a generated document"), async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }
    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    // Trash first. A file that cannot be trashed is reported, and the row stays —
    // keeping the pointer is the lesser evil than leaving an orphan.
    if (doc.document_id) {
      const trashed = await trashDriveFile(doc.document_id);
      if (!trashed) {
        res.status(502).json({
          error:
            "The Google Doc could not be moved to the trash, so the row was kept. Try again.",
        });
        return;
      }
    }

    const removed = await deleteDocumentRowForced(dbId);
    if (!removed) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/documents/:id/generate — generate THIS row's document.
//
// ★ One-shot (docs/plans/google-doc.md §16.2 R11): a staff member may generate a
// row once. After that the row is used up and only an admin may generate it again
// — the override lives on `retry` / `regenerate`, so this route answers 403 for a
// non-admin rather than quietly doing the same thing under a different name.
//
// Fire-and-forget: the row is returned as Pending and the client's poll advances
// it to Completed/Failed.
// -----------------------------------------------------------------------------
documentsRouter.post("/:id/generate", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("generate", "Your role cannot generate documents"), async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }
    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    if (!canGenerateDocument(doc, req.user!.role, await getSetting("documents_link"))) {
      res.status(403).json({
        error:
          "This document has already been generated. Ask an administrator to regenerate it.",
      });
      return;
    }

    void generateDocument(dbId).catch(() => undefined);    const refreshed = await getDocumentById(dbId, documentScope(req.user!));
    res.json(refreshed ?? doc);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/documents/:id/retry — re-attempt a Failed (or Pending) doc.
// Sets the row back to Pending and runs the Google generator in the background
// (fire-and-forget, the retry responds immediately). Ownership scoped like the
// list: admin and staff → their organization, School Contact → their school.
//
// ★ ADMIN ONLY: this is the override for a used-up row (R11). A staff member who
// could press Retry would have a second generation path that bypasses the
// one-shot rule.
// -----------------------------------------------------------------------------
documentsRouter.post("/:id/retry", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("overwrite", "Your role cannot overwrite a generated document"), async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }

    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    // Only allow retrying a Failed (or stale Pending) row.
    if (doc.status === "Completed") {
      res.status(400).json({ error: "Document already completed" });
      return;
    }

    // No reason required (docs/plans/regenerate-reason.md R3): a Failed row never
    // produced a letter a family holds, so this is an ordinary retry. It is still
    // recorded, so the history is complete rather than a list of only the
    // interesting events.
    await recordDocumentEvent({
      documentId: dbId,
      event: "retried",
      actorId: req.user!.id,
    });

    // Fire-and-forget; don't block the 200.
    void generateDocument(dbId).catch(() => undefined);

    // Return the row as it stands (now Pending once the generator resets it).
    const refreshed = await getDocumentById(dbId, documentScope(req.user!));
    res.json(refreshed ?? doc);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: POST /api/documents/:id/regenerate — force a fresh document from the
// row's CURRENT inputs, replacing the one it already produced. Unlike retry this
// is allowed for a Completed doc: it copies the template again and repoints the
// row at the new file.
//
// ★ ADMIN ONLY: this is the explicit override for a row staff have already
// generated (R11). Ownership scoped like the list.
//
// ★ A REASON IS REQUIRED (docs/plans/regenerate-reason.md). Regenerating replaces
// a letter a family may already hold — a student appealed and won, a name was
// corrected — so the request carries why, and the reason is recorded BEFORE the
// generation starts. If the Google call then fails, the trail still says somebody
// asked for this and on what grounds, which is the case worth knowing about.
// -----------------------------------------------------------------------------
documentsRouter.post("/:id/regenerate", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, requireDocumentCapability("overwrite", "Your role cannot overwrite a generated document"), async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }

    const parsed = regenerateDocumentSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }

    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    // Recorded BEFORE the work starts, and capturing what is being replaced —
    // after the regenerate those fields already point at the new file.
    await recordDocumentEvent({
      documentId: dbId,
      event: "regenerated",
      actorId: req.user!.id,
      reason: parsed.data.reason,
      previousDocumentId: doc.document_id,
      previousFileName: doc.file_name,
    });

    const refreshed = await regenerateDocument(dbId);
    res.json(refreshed ?? doc);
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/documents/:id/events — the row's history.
//
// Everyone who can open the document can read it (docs/plans/regenerate-reason.md
// §6 Q1): the reason is internal correspondence about a decision, and the people
// who need it are the ones looking at the letter. Scoped exactly like the
// document itself, so a row you cannot open is a history you cannot read.
// -----------------------------------------------------------------------------
documentsRouter.get("/:id/events", requireAuth, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }
    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    res.json(await listDocumentEvents(dbId));
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// STAFF: GET /api/documents/:id/pdf — stream the Google Doc as a PDF for the
// inline preview ("View PDF"). Access is scoped exactly like the list: admin
// and staff → their organization, School Contact → their school, via
// getDocumentById. The Google Doc is
// owned by the app's OAuth account, so the only way a staff member with a
// normal account can see it is through this endpoint (no Google login or
// shared-drive membership required). The PDF is a snapshot of the doc at the
// moment of export — if the doc is regenerated, a fresh fetch returns the new
// content. Served inline so an <iframe>/<embed> can render it, with a Content-
// Disposition filename for the explicit Save/Download action.
// -----------------------------------------------------------------------------
// The PDF must be loaded via an <iframe src> so Chrome's built-in PDF viewer can
// render it. An iframe src can't send an Authorization header, so this route
// accepts the access token in a `?token=` query param as well as the Bearer
// header. The access token is short-lived (15m) and this endpoint is read-only.
function requireAuthForPdf(req: Request, res: Response, next: NextFunction): void {
  let token = "";
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) {
    token = header.slice("Bearer ".length);
  } else if (typeof req.query.token === "string" && req.query.token) {
    token = req.query.token;
  }
  if (!token) {
    res.status(401).json({ error: "Missing bearer token" });
    return;
  }
  try {
    const payload = verifyAccessToken(token);
    req.user = {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      school_id: payload.school_id,
      organization_id: payload.organization_id,
    };
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}

documentsRouter.get("/:id/pdf", requireAuthForPdf, requireRoles("staff", "cdm_contact", "admin"), documentsEnabled, async (req, res, next) => {
  try {
    const dbId = Number(req.params.id);
    if (!Number.isInteger(dbId) || dbId <= 0) {
      res.status(400).json({ error: "Invalid document id" });
      return;
    }

    const doc = await getDocumentById(dbId, documentScope(req.user!));
    if (!doc) {
      res.status(404).json({ error: "Document not found" });
      return;
    }
    if (!doc.document_id) {
      res.status(400).json({ error: "Document has no Drive file yet" });
      return;
    }

    const pdf = await getDocumentPdf(doc.document_id).catch((err: unknown) => {
      // A row can outlive its Drive file (deleted from Drive by hand, or a
      // generation that recorded an id it never finished writing). The PDF
      // endpoint is the one place every viewer reads a document through, so say
      // WHICH document is gone rather than letting the generic handler answer
      // 500 "File not found: <drive id>" — an operator cannot act on that id.
      const message = err instanceof Error ? err.message : "";
      if (/File not found/i.test(message)) {
        res.status(404).json({
          error: `This document's Google Doc no longer exists in Drive${
            doc.file_name ? ` (${doc.file_name})` : ""
          }.`,
        });
        return null;
      }
      throw err;
    });
    if (!pdf) return;

    const filename = `${(doc.student_name || `document-${dbId}`).replace(/[^\w\-. ]+/g, "_")}.pdf`;
    // ★ A PDF is a DOCUMENT, not an app page — drop the page CSP from it.
    //
    // Helmet's `object-src 'none'` (kept globally because no page uses
    // <object>) is exactly what Chrome's built-in PDF viewer needs inside an
    // <iframe>: the viewer is injected as a plugin object, so it loads and then
    // renders a blank grey panel. "Open in new window" worked because a
    // top-level PDF is not subject to the embedding page's CSP, which is what
    // made this look like an iframe bug rather than a header one.
    //
    // Only the CSP is removed. Every other helmet header (nosniff, CORP, HSTS)
    // still applies, and the route still requires a valid token.
    res.removeHeader("Content-Security-Policy");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${filename}"`);
    res.setHeader("Content-Length", pdf.length);
    res.send(pdf);
  } catch (err) {
    next(err);
  }
});
