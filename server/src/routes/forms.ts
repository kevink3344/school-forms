import { Router } from "express";
import {
  listForms,
  getForm,
  getFormWithFields,
  createForm,
  updateForm,
  listFormCodes,
  execute,
  getOrganizationBySlug,
  getViewColumnsConfig,
  setViewColumns,
  countSubmissionsForForm,
  deleteForm,
  archiveForm,
  restoreForm,
  getLatestSubmissionForForm,
  listSubmissionValues,
  getSchool,
} from "../db/queries.js";
import { requireAuth, requireRoles } from "../auth.js";
import { createFormSchema, updateFormSchema, setVisibilitySchema } from "../schemas.js";
import { validateDriveFolder, resolveDocumentFolderPath } from "../google/docs.js";
import { renderDocumentName, schoolYearFor, type NameContext } from "../google/document-name.js";
import { FORM_STATUS, resolveDocOptions } from "../db/schema.js";
import { canAccessForm } from "../access/formAccess.js";
import { getPrivateSince, listAvailableFormsFor, setFormVisibility } from "../db/formAccess.js";

export const formsRouter = Router();

/**
 * Validate the admin's Submission Detail Link selection
 * (docs/plans/submission-link-label.md).
 *
 * Returns the ids in the admin's chosen order, de-duplicated in place, or null
 * when nothing is selected (the "not configured" state). Returns an `error`
 * string for an id that is not one of this form's fields: silently dropping it
 * would leave the admin looking at a saved selection that does not do what the
 * UI says it does.
 */
function validateLinkFieldIds(
  ids: number[] | null,
  formFieldIds: number[]
): { ids: number[] | null } | { error: string } {
  if (!ids || ids.length === 0) return { ids: null };
  const owned = new Set(formFieldIds);
  const out: number[] = [];
  for (const id of ids) {
    if (!owned.has(id)) {
      return {
        error: `Field ${id} is not part of this form. Reload the form and choose the fields again.`,
      };
    }
    if (!out.includes(id)) out.push(id);
  }
  return { ids: out.length > 0 ? out : null };
}

// PUBLIC: List published forms (for the anonymous parent submission page).
// Returns only published forms, with staff-only fields stripped. When an `org`
// slug is supplied, only forms owned by that org are returned (org-scoped URLs).
formsRouter.get("/public", async (req, res, next) => {
  try {
    const orgSlug = req.query.org ? String(req.query.org) : undefined;
    if (orgSlug) {
      const org = await getOrganizationBySlug(orgSlug);
      if (!org) {
        res.status(404).json({ error: "Organization not found" });
        return;
      }
    }
    const org = orgSlug ? await getOrganizationBySlug(orgSlug) : null;
    const all = await listForms(null, org?.id ?? null);
    const published = all.filter((f) => f.status === "published");
    // Safe projection of fields (strip staff_only) done below per-form
    const out = [];
    for (const form of published) {
      const full = await getFormWithFields(form.id, org?.id ?? null);
      if (!full) continue;
      out.push({
        ...full,
        fields: full.fields.filter((f) => !f.staff_only),
      });
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// PUBLIC: Get a published form with its fields (staff-only stripped).
// When an `org` slug is supplied, the form must belong to that org.
formsRouter.get("/:id/public", async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const orgSlug = req.query.org ? String(req.query.org) : undefined;
    const org = orgSlug ? await getOrganizationBySlug(orgSlug) : null;
    const form = await getFormWithFields(id, org?.id ?? null);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    if (form.status !== "published") {
      res.status(400).json({ error: "Form is not accepting submissions" });
      return;
    }
    // Strip staff_only fields from the parent-facing payload
    res.json({ ...form, fields: form.fields.filter((f) => !f.staff_only) });
  } catch (err) {
    next(err);
  }
});

// Admin: list forms (optionally filter by school) — scoped to the admin's org
//
// ★ This is the ONE visibility decision for every picker in the app
// (docs/plans/public-private-forms.md §7.2). The predicate is passed as the
// viewer so a private form is omitted for an account with no grant — and it is
// AND-ed onto the org filter inside `listForms`, never substituted for it.
formsRouter.get("/", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const isStaff = req.user!.role !== "admin";
    // Admins may filter by school; staff (and School Contacts) see all org forms
    // (templates are org-wide and shared across schools, so school-scoping
    // would hide forms their school contributes to).
    const schoolId = !isStaff && req.query.school_id ? Number(req.query.school_id) : undefined;
    const forms = await listForms(schoolId, req.user!.organization_id, req.user!);
    res.json(forms);
  } catch (err) {
    next(err);
  }
});

// Every PUBLISHED form in the org, each with the caller's relationship to it.
//
// ★ NOT a replacement for GET / — that answers "what may I read?" and is what
// every picker uses; this answers "what exists, and what is my relationship to
// it?" and is a superset by design (docs/plans/public-private-forms.md §16.4).
// Two endpoints, two questions.
//
// ★ `status = 'published'` is enforced inside `listAvailableFormsFor`. It is the
// trap: the naive org-only query would put DRAFTS on a page every internal role
// can open, and drafts are not served publicly anywhere else either.
formsRouter.get("/available", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    // `Number(...)` at the boundary: the driver returns `bigint` claims as
    // STRINGS while the query layer declares `number`. See the note in
    // routes/systemMessages.ts.
    const forms = await listAvailableFormsFor(req.user!, Number(req.user!.organization_id));
    res.json(forms);
  } catch (err) {
    next(err);
  }
});

// Admin: get a form with its fields — org-scoped
//
// ★ Carries `private_since` (the last public → private flip, from the audit log)
// because this is the admin designer's load path and the visibility control
// states the consequence of the flag: everyone who registers after that moment
// has to request access. Admin-only, so the extra read costs a hot path nothing.
formsRouter.get("/:id", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const form = await getFormWithFields(id, req.user!.organization_id);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    res.json({ ...form, private_since: await getPrivateSince(id) });
  } catch (err) {
    next(err);
  }
});

// Admin: create a form with fields — assigned to the admin's org
formsRouter.post("/", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const parsed = createFormSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const designerId = req.user!.id;
    const organizationId = req.user!.organization_id;
    if (!organizationId) {
      res.status(400).json({ error: "Your account is not assigned to an organization" });
      return;
    }
    const form = await createForm(
      {
        title: parsed.data.title,
        description: parsed.data.description ?? null,
        schoolId: parsed.data.school_id ?? null,
        designerId,
        organizationId,
        docFolderId: parsed.data.doc_folder_id?.trim() ?? null,
        googleFormUrl: parsed.data.google_form_url?.trim() || null,
        attachmentsEnabled: parsed.data.attachments_enabled ?? false,
        attachmentsRoles: parsed.data.attachments_roles ?? null,
      },
      parsed.data.fields
    );
    res.status(201).json(form);
  } catch (err) {
    next(err);
  }
});

// Admin: update form (title/description/status/fields) — pragmatic in-place update
formsRouter.put("/:id", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    // Verify the form belongs to the admin's org before mutating.
    const existing = await getFormWithFields(id, req.user!.organization_id);
    if (!existing) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    const parsed = updateFormSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    // Prefixes must be unique across every form: `UX_forms_code` is a filtered
    // unique index, so a collision would otherwise abort the UPDATE and reach the
    // client as a 500 naming an index. Check here first so the designer can show
    // the sentence a reader can act on. Skipped when the value is unchanged, so a
    // plain title edit never pays for the lookup.
    const nextCode = parsed.data.code;
    if (nextCode && nextCode !== (existing.code ?? "").toUpperCase()) {
      const clash = (await listFormCodes()).find(
        (f) => f.id !== id && f.code.toUpperCase() === nextCode
      );
      if (clash) {
        res.status(409).json({
          error: `Prefix "${nextCode}" is already used by another form. Submission ids have to be unique across forms, so pick a different prefix.`,
        });
        return;
      }
    }
    // Submission Detail Link. Every id must belong to THIS form: a stale id
    // (a field deleted in another tab) would otherwise be stored and silently
    // contribute nothing, leaving the admin looking at a selection that does
    // not do what it says. Duplicates are collapsed in place so the display
    // order is preserved without repeating an answer.
    //
    // Resolved BEFORE `updateForm` so a bad selection changes nothing at all —
    // validating inside the call would have already written the title/fields.
    let linkFieldIds: number[] | null | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed.data, "link_field_ids")) {
      const checked = validateLinkFieldIds(
        parsed.data.link_field_ids ?? null,
        existing.fields.map((f) => Number(f.id))
      );
      if ("error" in checked) {
        res.status(400).json({ error: checked.error });
        return;
      }
      linkFieldIds = checked.ids;
    }
    const updated = await updateForm(id, {
      title: parsed.data.title,
      description: parsed.data.description,
      status: parsed.data.status,
      fields: parsed.data.fields,
      // Only a real prefix is forwarded. `updateFormSchema` sanitizes the field
      // and turns a blank one into undefined, and `updateForm` reads an absent
      // key as "leave the stored prefix alone" — so clearing the box in the
      // designer is a no-op rather than a re-prefix of future ids.
      ...(nextCode ? { code: nextCode } : {}),
      // Only pass `doc_folder_id` when actually supplied so an omitted key can
      // never clear the stored value (nullable clear semantics in updateForm).
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "doc_folder_id")
        ? { doc_folder_id: parsed.data.doc_folder_id?.trim() ?? null }
        : {}),
      // Same null-vs-absent handling for the Google Form URL.
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "google_form_url")
        ? { google_form_url: parsed.data.google_form_url?.trim() || null }
        : {}),
      // Document file-name template (docs/plans/document-naming.md §5.1). Same
      // rule again: an explicit null (or a blank box) restores the built-in name,
      // an omitted key leaves the admin's template alone.
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "doc_name_template")
        ? { doc_name_template: parsed.data.doc_name_template?.trim() || null }
        : {}),
      ...(linkFieldIds !== undefined ? { link_field_ids: linkFieldIds } : {}),
      // Staff Attachments (docs/plans/staff-attachments.md). Both are forwarded
      // only when supplied, so an omitted key leaves the stored value alone.
      // `attachments_roles` in particular must survive as `null` (unrestricted)
      // rather than being coerced — see updateForm.
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "attachments_enabled")
        ? { attachments_enabled: parsed.data.attachments_enabled }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "attachments_roles")
        ? { attachments_roles: parsed.data.attachments_roles ?? null }
        : {}),
      // Per-form document setup (docs/plans/per-form-document-options.md D7,
      // docs/plans/document-variants.md). Same null-vs-absent rule again: an
      // explicit null clears back to the global template / default options,
      // an omitted key leaves the admin's configuration alone.
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "doc_template_id")
        ? { doc_template_id: parsed.data.doc_template_id?.trim() || null }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "doc_options")
        ? { doc_options: parsed.data.doc_options ?? null }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(parsed.data, "document_templates")
        ? { document_templates: parsed.data.document_templates ?? null }
        : {}),
    });
    if (!updated) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    res.json(updated);
  } catch (err) {
    next(err);
  }
});

// Admin: validate that a supplied Google Drive Folder ID is an accessible
// folder (used by the form designer to show a green checkmark). Takes the id in
// the body so the admin can test a value before saving it to the form. Requires
// the form to belong to the admin's org.
formsRouter.post("/:id/drive-validate", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = await getFormWithFields(id, req.user!.organization_id);
    if (!existing) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    const folderId = typeof req.body?.folder_id === "string" ? req.body.folder_id : null;
    const result = await validateDriveFolder(folderId?.trim() || null);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Admin: render a document-name template against this form's most recent
// submission (docs/plans/document-naming.md §5.4).
//
// ★ The preview is rendered by the SAME `renderDocumentName()` the generator
// uses, so it cannot drift from the truth. A client-side reimplementation would
// be a second source of the naming rule, and the first thing to disagree.
//
// Takes the template in the body so the admin can preview an edit before saving.
// `unknown_tokens` is what turns a silent mistake into a visible warning: a
// mistyped token is written literally, and the admin needs to see that BEFORE it
// reaches a hundred file names.
formsRouter.post("/:id/document-name-preview", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid form id" });
      return;
    }
    const form = await getFormWithFields(id, req.user!.organization_id);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    const raw = req.body?.template;
    if (raw !== null && raw !== undefined && typeof raw !== "string") {
      res.status(400).json({ error: "template must be a string or null" });
      return;
    }
    const template = (typeof raw === "string" ? raw.trim() : "") || null;

    // Sample data: the newest submission, or placeholders when there is none.
    const sample = await getLatestSubmissionForForm(id);
    const values = sample ? await listSubmissionValues(sample.id) : [];
    const byLabel = (label: string) => {
      const hit = values.find((v) => v.field_label.trim().toLowerCase() === label);
      if (!hit) return "";
      const v = hit.value;
      return Array.isArray(v) ? v.join(", ") : v === null || v === undefined ? "" : String(v);
    };
    const school = sample?.school_id ? await getSchool(sample.school_id) : null;

    // ★ `{Status}` is the GENERATE DOCUMENT panel's Status, not a form answer.
    // It used to read the CDM answer "Did Student meet criteria?", which a Gov
    // School form does not have — so `{Status}` previewed blank on exactly the
    // form that needs it most. The panel's own option list is the right source:
    // its default is what a new row would start with, and it is the value the
    // generated file name will actually carry.
    const statusOption = resolveDocOptions(form).find((o) => o.key === "report_status");
    const previewStatus =
      statusOption?.default ?? statusOption?.options?.[0] ?? byLabel("did student meet criteria?");

    const ctx: NameContext = {
      studentName: sample ? byLabel("student name") : "Sample Student",
      // The halves, for a form that asks for them separately. The sample
      // placeholders are only used when there is no submission to preview from.
      firstName: sample ? byLabel("first name") : "Sample",
      lastName: sample ? byLabel("last name") : "Student",
      // The preview has no document ROW (no Status/Course Title typed yet), so
      // the panel's default stands in for what staff will pick.
      status: previewStatus || "Met",
      courseTitle: sample ? byLabel("next course in sequence") : "Math I",
      schoolName: school?.name ?? (sample ? "" : "Sample School"),
      submissionId: sample?.public_id ?? "SUB-00000",
      formTitle: form.title,
      schoolYear: schoolYearFor(sample?.submitted_at ?? null, sample?.school_year),
      submittedAt: sample?.submitted_at ?? new Date(),
      // A preview is not a generation, but `{Generated}` has to render something
      // or the admin cannot see where it lands in the name. "Now" is the honest
      // stand-in: it is what the next real generation will stamp.
      generatedAt: new Date(),
    };

    const { name, unknown } = renderDocumentName(template, ctx);
    const folderPath = await resolveDocumentFolderPath(
      form.doc_folder_id ?? null,
      sample?.school_id ?? null,
      ctx.schoolYear
    ).catch(() => null);

    res.json({
      file_name: name,
      folder_path: folderPath,
      unknown_tokens: unknown,
      using_sample: !!sample,
      sample: sample
        ? {
            submission_id: sample.public_id,
            student_name: ctx.studentName,
            school_name: ctx.schoolName,
            submitted_at: sample.submitted_at,
          }
        : null,
    });
  } catch (err) {
    next(err);
  }
});

// Admin: change a form's status — org-scoped. Three shapes, one route:
//
//   { status: "draft" | "published" }  explicitly set the status. Also used to
//                                      bring an archived form back, in which
//                                      case the archive marker is cleared.
//   { status: "archived" }             retire the form. Remembers the status it
//                                      held at that moment so it can be restored
//                                      to exactly that state later.
//   { restore: true }                  return an archived form to the status it
//                                      held before archiving (see restoreForm).
//
// Archiving is deliberately the non-destructive counterpart to DELETE: it keeps
// every submission, unlike `DELETE /:id`, which refuses once a form has any.
formsRouter.patch("/:id/status", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid form id" });
      return;
    }
    const organizationId = req.user!.organization_id;
    // Restore is an action, not a status — it reads the remembered status from
    // the row rather than trusting the client to name it.
    const wantsRestore = req.body?.restore === true;
    const status = req.body?.status;
    // Same vocabulary as the CHECK constraint — sourced from schema.ts so the
    // route can never accept a status the database would reject.
    if (!wantsRestore && !(FORM_STATUS as readonly string[]).includes(status)) {
      res.status(400).json({ error: "Invalid status" });
      return;
    }
    // Org-scoped lookup: 404 (not 403) so we never reveal forms in other orgs.
    const existing = await getFormWithFields(id, organizationId);
    if (!existing) {
      res.status(404).json({ error: "Form not found" });
      return;
    }

    if (wantsRestore) {
      const restored = await restoreForm(id, organizationId);
      if (!restored) {
        res.status(409).json({ error: "This form is not archived." });
        return;
      }
      res.json(await getFormWithFields(id, organizationId));
      return;
    }

    if (status === "archived") {
      // No-op when already archived; the marker keeps its original value so a
      // later Restore still lands on the right status.
      await archiveForm(id, organizationId);
      res.json(await getFormWithFields(id, organizationId));
      return;
    }

    // Explicit set. Clearing `pre_archive_status` here is what makes this double
    // as "restore to a chosen status": no stale marker survives a restore, so a
    // later archive records the current status afresh.
    await execute(
      `UPDATE dbo.forms SET status=@status, pre_archive_status=NULL, updated_at=SYSUTCDATETIME() WHERE id=@id`,
      { id, status }
    );
    res.json(await getFormWithFields(id, organizationId));
  } catch (err) {
    next(err);
  }
});

// Admin: set a form's visibility (public | private).
//
// ★ A DEDICATED endpoint rather than a field on PUT /:id, for two reasons
// (docs/plans/public-private-forms.md §8): PUT /:id uses
// `hasOwnProperty` to tell "absent" from "clear", so an optional visibility on it
// would be a third state in an endpoint that already has two; and switching to
// private has a SIDE EFFECT ON ROWS IN A DIFFERENT TABLE (the grandfather
// backfill), which deserves its own endpoint and its own test rather than riding
// along on a form-editing call.
//
// The response reports how many accounts were grandfathered, so the admin's
// confirmation can say so — a number that is otherwise guessed at, and one that
// is wrong in the direction of locking someone out.
formsRouter.patch("/:id/visibility", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const parsed = setVisibilitySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const result = await setFormVisibility({
      formId: id,
      organizationId: Number(req.user!.organization_id),
      visibility: parsed.data.visibility,
      actorId: req.user!.id,
    });
    if (!result.found) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    res.json({
      ...(await getFormWithFields(id, req.user!.organization_id)),
      granted: result.granted,
      // Re-read after the flip, so the designer's message names the boundary the
      // flip just created rather than the previous one.
      private_since: await getPrivateSince(id),
    });
  } catch (err) {
    next(err);
  }
});

// Admin: delete an UNUSED form (zero submissions). Refuses with 409 when the
// form has any submission history: submissions.form_id is ON DELETE CASCADE, so
// a naive delete would silently destroy every submission (and its values,
// ad-hoc fields and documents). The count is enforced here, on the
// server, and never trusted to the client. Published forms are deletable as long
// as they are unused.
formsRouter.delete("/:id", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: "Invalid form id" });
      return;
    }
    // Org-scoped lookup: 404 (not 403) so we never reveal forms in other orgs.
    const existing = await getForm(id, req.user!.organization_id);
    if (!existing) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    const submissionCount = await countSubmissionsForForm(id);
    if (submissionCount > 0) {
      res.status(409).json({
        error: `This form has ${submissionCount} submission${submissionCount === 1 ? "" : "s"} and cannot be deleted.`,
        submission_count: submissionCount,
      });
      return;
    }
    await deleteForm(id, req.user!.organization_id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// Any signed-in user: get their own view-columns config for a form (which
// columns the Submissions grid shows them). This is separate from Export —
// Export columns are always all fields. Returns the full column list plus the
// subset of keys this user currently displays.
//
// Available to staff and School Contacts too, not just admins: they share the
// same Submissions grid. The config is per user, so reading it can never expose
// another user's choice.
formsRouter.get("/:id/columns", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = await getFormWithFields(id, req.user!.organization_id);
    if (!existing) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    // ★ 403 for an action on a thing you may not read, matching "Forbidden:
    // submission belongs to another school". The 404 above comes first so a
    // missing form and a locked one are distinguishable to the caller.
    if (!(await canAccessForm(req.user!, id))) {
      res.status(403).json({ error: "Forbidden: no access to this form" });
      return;
    }
    res.json(await getViewColumnsConfig(id, req.user!.id));
  } catch (err) {
    next(err);
  }
});

// Any signed-in user: save their own view-columns config for a form.
// body.view_keys must be an array of `field_N` strings, and body.hidden_base an
// optional array of `base_*` keys for the standard columns the user turned off.
// The two are separate because they are stored with opposite polarity: a field
// key means "show", a base key here means "hide". We only persist the caller's
// own row — Export is left untouched.
formsRouter.put("/:id/columns", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const existing = await getFormWithFields(id, req.user!.organization_id);
    if (!existing) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    const viewKeys = req.body?.view_keys;
    if (!Array.isArray(viewKeys) || viewKeys.some((k) => typeof k !== "string" || !/^field_\d+$/.test(k))) {
      res.status(400).json({ error: "view_keys must be an array of field_N strings" });
      return;
    }
    // The set of standard columns lives in the grid, not here (see
    // BASE_COLUMN_KEY in db/queries.ts), so this checks the shape and not the
    // membership: an unrecognised base key is stored and then ignored client-side.
    const hiddenBase = req.body?.hidden_base ?? [];
    if (
      !Array.isArray(hiddenBase) ||
      hiddenBase.some((k) => typeof k !== "string" || !/^base_[a-z0-9_]+$/.test(k))
    ) {
      res.status(400).json({ error: "hidden_base must be an array of base_* strings" });
      return;
    }
    await setViewColumns(id, req.user!.id, viewKeys, hiddenBase);
    res.json(await getViewColumnsConfig(id, req.user!.id));
  } catch (err) {
    next(err);
  }
});
