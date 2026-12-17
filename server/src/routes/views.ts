import { Router } from "express";
import { requireAuth, requireRoles, type JwtUser } from "../auth.js";
import { canAccessForm } from "../access/formAccess.js";
import {
  createFieldView,
  deleteFieldView,
  findFieldViewByName,
  getExportColumns,
  getFieldViewByPublicId,
  getForm,
  listFieldViews,
  listSubmissions,
  setDefaultFieldView,
  touchFieldView,
  updateFieldView,
  type FieldViewRow,
} from "../db/queries.js";
import { FIELD_CONDITION_OPS, type FieldCondition, type FieldConditionOp } from "../db/schema.js";
import { buildExportRows, filterColumnsForRole, withFieldId } from "../export/table.js";
import { createFieldViewSchema, updateFieldViewSchema } from "../schemas.js";

export const viewsRouter = Router();

// -----------------------------------------------------------------------------
// Saved field Views (docs/plans/views-page.md)
//
// Admin-only, org-scoped, SHARED: every admin in the organization sees and can
// open every View. Each View has a stable `public_id` — the handle in its link
// (`/admin/views/:publicId`).
// -----------------------------------------------------------------------------

function idOf(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function orgIdOf(user: JwtUser): number | null {
  return idOf(user.organization_id);
}

// The public shape of a View, stripped of internal storage fields.
function presentFieldView(v: FieldViewRow) {
  return {
    id: v.id,
    public_id: v.public_id,
    name: v.name,
    form_id: v.form_id,
    conditions: v.conditions,
    created_by: v.created_by,
    is_default: v.is_default,
    last_used_at: v.last_used_at,
    created_at: v.created_at,
    updated_at: v.updated_at,
  };
}

// Validate that every condition names a field on the View's form that the caller
// may see — the same authorization the `answerFieldId` filter gets in
// routes/submissions.ts. Returns an error string, or null when valid.
async function validateConditions(
  formId: number,
  conditions: FieldCondition[],
  user: JwtUser
): Promise<string | null> {
  if (conditions.length === 0) return null;
  const visible = filterColumnsForRole(await getExportColumns(formId), user.role, true);
  const allowed = new Set(withFieldId(visible).map((c) => c.field_id));
  for (const c of conditions) {
    if (!allowed.has(c.field_id)) {
      return `Field ${c.field_id} is not a field on this form`;
    }
    if (!(FIELD_CONDITION_OPS as readonly string[]).includes(c.op)) {
      return `Unknown condition operator: ${String(c.op)}`;
    }
  }
  return null;
}

// -----------------------------------------------------------------------------
// GET /api/views — every View in the caller's org (shared), filtered to forms
// the caller can still open.
// -----------------------------------------------------------------------------
viewsRouter.get("/", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const views = await listFieldViews(organizationId);
    const allowed: FieldViewRow[] = [];
    for (const v of views) {
      if (await canAccessForm(req.user!, Number(v.form_id))) allowed.push(v);
    }
    res.json({ views: allowed.map(presentFieldView) });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// POST /api/views — create a View. The server generates the public_id.
// -----------------------------------------------------------------------------
viewsRouter.post("/", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const parsed = createFieldViewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const input = parsed.data;

    const form = await getForm(input.form_id, organizationId);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    if (await findFieldViewByName(organizationId, input.name)) {
      res.status(409).json({ error: "A view with that name already exists" });
      return;
    }
    const conditionError = await validateConditions(input.form_id, input.conditions, req.user!);
    if (conditionError) {
      res.status(400).json({ error: conditionError });
      return;
    }

    const view = await createFieldView({
      organizationId,
      name: input.name,
      formId: input.form_id,
      conditions: input.conditions,
      createdBy: idOf(req.user!.id),
      isDefault: input.is_default,
    });
    res.status(201).json({ view: presentFieldView(view) });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// PUT /api/views/:publicId — update a View (any admin in the org may edit).
// -----------------------------------------------------------------------------
viewsRouter.put("/:publicId", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const publicId = String(req.params.publicId);
    const parsed = updateFieldViewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Validation failed", details: parsed.error.flatten() });
      return;
    }
    const patch = parsed.data;

    const existing = await getFieldViewByPublicId(publicId, organizationId);
    if (!existing) {
      res.status(404).json({ error: "View not found" });
      return;
    }
    const formId = patch.form_id ?? existing.form_id;
    if (patch.form_id !== undefined) {
      const form = await getForm(patch.form_id, organizationId);
      if (!form) {
        res.status(404).json({ error: "Form not found" });
        return;
      }
    }
    if (patch.name !== undefined) {
      const clash = await findFieldViewByName(organizationId, patch.name);
      if (clash && clash.public_id !== publicId) {
        res.status(409).json({ error: "A view with that name already exists" });
        return;
      }
    }
    if (patch.conditions !== undefined) {
      const conditionError = await validateConditions(formId, patch.conditions, req.user!);
      if (conditionError) {
        res.status(400).json({ error: conditionError });
        return;
      }
    }

    const view = await updateFieldView(publicId, organizationId, {
      name: patch.name,
      formId: patch.form_id,
      conditions: patch.conditions,
      isDefault: patch.is_default,
    });
    if (!view) {
      res.status(404).json({ error: "View not found" });
      return;
    }
    res.json({ view: presentFieldView(view) });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// DELETE /api/views/:publicId
// -----------------------------------------------------------------------------
viewsRouter.delete("/:publicId", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const publicId = String(req.params.publicId);
    if (!(await deleteFieldView(publicId, organizationId))) {
      res.status(404).json({ error: "View not found" });
      return;
    }
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// POST /api/views/:publicId/default — make this the org's default View.
// -----------------------------------------------------------------------------
viewsRouter.post("/:publicId/default", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const view = await setDefaultFieldView(String(req.params.publicId), organizationId);
    if (!view) {
      res.status(404).json({ error: "View not found" });
      return;
    }
    res.json({ view: presentFieldView(view) });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// POST /api/views/:publicId/use — stamp last_used_at.
// -----------------------------------------------------------------------------
viewsRouter.post("/:publicId/use", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const publicId = String(req.params.publicId);
    const view = await getFieldViewByPublicId(publicId, organizationId);
    if (!view) {
      res.status(404).json({ error: "View not found" });
      return;
    }
    await touchFieldView(publicId, organizationId);
    const fresh = await getFieldViewByPublicId(publicId, organizationId);
    res.json({ view: presentFieldView(fresh ?? view) });
  } catch (err) {
    next(err);
  }
});

// -----------------------------------------------------------------------------
// GET /api/views/:publicId/records?offset=&limit= — the rows a View matches, plus
// the form's visible columns (the shape the read-only records table needs).
//
// The conditions are translated into SubmissionListFilters and run through the
// SAME listSubmissions + buildSubmissionFilters every other submission list uses,
// so org scope, private-form visibility and the archive rule all apply.
//
// ★ Paged: 50 records per page by default (the Views page shows 50 at a time).
// The filter builder has no OFFSET support, so the full matching set is read and
// then sliced here — `total` is the full match count, and the slice is one page.
// `offset`/`limit` are clamped so a bad value cannot ask for an unbounded page.
// -----------------------------------------------------------------------------
const RECORDS_PAGE_SIZE = 50;
const RECORDS_MAX_LIMIT = 200;

viewsRouter.get("/:publicId/records", requireAuth, requireRoles("admin"), async (req, res, next) => {
  try {
    const organizationId = orgIdOf(req.user!);
    if (organizationId === null) {
      res.status(403).json({ error: "This account is not a member of an organization" });
      return;
    }
    const publicId = String(req.params.publicId);
    const view = await getFieldViewByPublicId(publicId, organizationId);
    if (!view) {
      res.status(404).json({ error: "View not found" });
      return;
    }
    const form = await getForm(view.form_id, organizationId);
    if (!form) {
      res.status(404).json({ error: "Form not found" });
      return;
    }
    if (!(await canAccessForm(req.user!, view.form_id))) {
      res.status(403).json({ error: "Forbidden: no access to this form" });
      return;
    }

    // The columns the caller may see on this form — the same set and order the
    // dashboard shows (staff-only last). The records table is read-only.
    const visible = filterColumnsForRole(await getExportColumns(view.form_id), req.user!.role, true);
    const columns = withFieldId(visible);
    const allowedFieldIds = new Set(columns.map((c) => c.field_id));

    // Only conditions on fields the caller may see are applied — the same
    // authorization the create/update path enforces, re-checked on read.
    const fieldConditions = view.conditions
      .filter((c) => allowedFieldIds.has(c.field_id))
      .map((c) => ({ fieldId: c.field_id, op: c.op as FieldConditionOp, value: c.value }));

    const submissions = await listSubmissions({
      organizationId,
      formId: view.form_id,
      fieldConditions,
      viewer: req.user!,
    });
    const rows = await buildExportRows(columns, submissions);
    // Carry the submission's display label (the pinned "School / Student" column
    // the dashboard shows) onto each row — buildExportRows emits only the base
    // columns and the field answers.
    const byPublicId = new Map(submissions.map((s) => [s.public_id, s]));
    const enriched = rows.map((r) => {
      const s = byPublicId.get(String(r.submission_public_id ?? ""));
      return {
        ...r,
        link_label: s?.link_label ?? null,
        student_name: s?.student_name ?? null,
        school_name: s?.school_name ?? null,
      };
    });

    // Paging: default 50 per page; clamp offset/limit.
    const rawOffset = Number(req.query.offset);
    const offset = Number.isInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0;
    const rawLimit = Number(req.query.limit);
    const limit =
      Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, RECORDS_MAX_LIMIT)
        : RECORDS_PAGE_SIZE;
    const pageRows = enriched.slice(offset, offset + limit);

    res.json({
      view: presentFieldView(view),
      form_title: form.title,
      columns: columns.map((c) => ({
        key: c.key,
        label: c.label,
        staff_only: c.staff_only,
        roles: c.roles,
        type: c.type,
        options: c.options,
      })),
      rows: pageRows,
      total: enriched.length,
      offset,
      limit,
    });
  } catch (err) {
    next(err);
  }
});
