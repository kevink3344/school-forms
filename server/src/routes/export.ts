import { Router } from "express";
import { listSubmissions, getExportColumns, getForm } from "../db/queries.js";
import { requireAuth, requireRoles, scopedSchoolId } from "../auth.js";
import { canAccessForm } from "../access/formAccess.js";
import {
  filterColumnsForRole,
  withFieldId,
  buildExportRows,
  buildTableModel,
} from "../export/table.js";
import { writeCsv, CSV_CONTENT_TYPE } from "../export/writers/csv.js";

export const exportRouter = Router();

// -----------------------------------------------------------------------------
// The column/row/CSV helpers that used to live here now live in
// ../export/table.ts and ../export/writers/csv.ts so the Reports routes build
// byte-identical output from the same code.
// -----------------------------------------------------------------------------

// -----------------------------------------------------------------------------
// GET /api/export/preview?form_id=&status=&school_id= — column preview for UI
// Available to admin AND staff. Staff are always scoped to their own school and
// only ever see the staff-only columns their role is granted.
// -----------------------------------------------------------------------------
exportRouter.get("/preview", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const formId = req.query.form_id ? Number(req.query.form_id) : undefined;
    const status = req.query.status ? String(req.query.status) : undefined;
    const isStaff = req.user!.role !== "admin";
    // A school-scoped role is locked to its own school; admin and staff may
    // narrow the export with an optional ?school_id filter.
    const schoolId =
      scopedSchoolId(req.user!) ??
      (req.query.school_id ? Number(req.query.school_id) : undefined);

    if (!formId) {
      res.status(400).json({ error: "form_id is required" });
      return;
    }
    const form = await getForm(formId, req.user!.organization_id);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    // ★ 403 for an action on a form you may not read (docs/plans/public-
    // private-forms.md §7.2). Without this, a locked form's columns and rows
    // would be readable through the export endpoint — the picker hiding it is a
    // UI fact, not a permission.
    if (!(await canAccessForm(req.user!, formId))) {
      res.status(403).json({ error: "Forbidden: no access to this form" });
      return;
    }

    const rawColumns = await getExportColumns(formId);
    // Staff-only columns are always part of the preview: for an admin that is
    // every column, and for staff the role branch of filterColumnsForRole ignores
    // this flag and grants only the staff-only columns their role is allowed to
    // see. This keeps the preview in step with /csv, which includes them too.
    const columns = withFieldId(filterColumnsForRole(rawColumns, req.user!.role, true));

    // The grid's search, so the values it renders are the values of the rows it
    // was handed. `q_field_id` is checked against the columns this caller may
    // see; anything else narrows to "any field" rather than leaking a hidden one.
    const q = req.query.q ? String(req.query.q).slice(0, 200) : undefined;
    const rawQFieldId = req.query.q_field_id ? Number(req.query.q_field_id) : NaN;
    const qFieldId =
      q && columns.some((c) => c.field_id === rawQFieldId) ? rawQFieldId : null;

    // The exact-answer filter, authorized against the same visible columns. Both
    // halves are required; one alone narrows nothing.
    const rawAnswerFieldId = req.query.answer_field_id ? Number(req.query.answer_field_id) : NaN;
    const answerValue = req.query.answer_value ? String(req.query.answer_value).slice(0, 500) : "";
    const answerFieldId = columns.some((c) => c.field_id === rawAnswerFieldId)
      ? rawAnswerFieldId
      : null;

    // The per-form half of the exact-answer filter ("All forms"): this preview is
    // one form's, so only its own entry applies. Absent means this form does not
    // ask the question, and no row can hold the answer.
    const answerFieldIdByForm = (() => {
      const raw = req.query.answer_field_id_by_form;
      if (typeof raw !== "string" || !raw.trim()) return null;
      try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        const fieldId = Number(parsed?.[String(formId)]);
        return columns.some((c) => c.field_id === fieldId) ? { [formId]: fieldId } : null;
      } catch {
        return null;
      }
    })();

    const submissions = await listSubmissions({
      organizationId: req.user!.organization_id,
      schoolId,
      formId,
      status,
      q,
      qFieldId,
      answerFieldId,
      answerFieldIdByForm,
      // A per-form map with no entry for this form still means "filtered": the
      // list endpoint drops this form's rows, so the preview must too.
      answerValue: answerFieldId || answerFieldIdByForm ? answerValue : null,
      viewer: req.user!,
    });
    const rows = await buildExportRows(columns, submissions);

    res.json({
      columns: columns.map((c) => ({
        key: c.key,
        label: c.label,
        staff_only: c.staff_only,
        // Carried so the Submissions grid can render a value and choose an
        // editor straight from this response. It previously read them from
        // GET /api/forms/:id, which is admin-only — staff and School Contacts
        // need the same grid, and this keeps it to one request.
        type: c.type,
        options: c.options,
      })),
      rows,
      total: rows.length,
    });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// GET /api/export/csv?form_id=&status=&school_id=&include_staff_only=0|1 —
// returns a CSV download. Available to admin AND staff. Staff are always scoped
// to their own school; the include_staff_only flag is only honored for admins.
// -----------------------------------------------------------------------------
exportRouter.get("/csv", requireAuth, requireRoles("staff", "cdm_contact", "admin"), async (req, res, next) => {
  try {
    const formId = req.query.form_id ? Number(req.query.form_id) : undefined;
    const status = req.query.status ? String(req.query.status) : undefined;
    const isStaff = req.user!.role !== "admin";
    // A school-scoped role is locked to its own school; admin and staff may
    // narrow the export with an optional ?school_id filter.
    const schoolId =
      scopedSchoolId(req.user!) ??
      (req.query.school_id ? Number(req.query.school_id) : undefined);
    // Staff-only columns are only exposed to admins, regardless of the flag.
    const includeStaffOnly = !isStaff && req.query.include_staff_only === "1";

    if (!formId) {
      res.status(400).json({ error: "form_id is required" });
      return;
    }
    const form = await getForm(formId, req.user!.organization_id);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    if (!(await canAccessForm(req.user!, formId))) {
      res.status(403).json({ error: "Forbidden: no access to this form" });
      return;
    }

    const rawColumns = await getExportColumns(formId);
    const columns = withFieldId(filterColumnsForRole(rawColumns, req.user!.role, includeStaffOnly));

    const submissions = await listSubmissions({ organizationId: req.user!.organization_id, schoolId, formId, status, viewer: req.user! });
    const rows = await buildExportRows(columns, submissions);

    // The field label is the visible header; each value is looked up by its
    // internal `key` (e.g. field_9) so the columns still resolve.
    const csv = writeCsv(buildTableModel(columns, rows));

    const filename = `export_${formId}_${Date.now()}.csv`;
    res.setHeader("Content-Type", CSV_CONTENT_TYPE);
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    next(err);
  }
});
