import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Check, ChevronLeft, ChevronRight, Copy, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import { PageHead } from "../../components/layout";
import { renderValue } from "../../components/FieldValue";
import { formLabel, selectableForms } from "../../lib/forms";
import type {
  ExportColumn,
  FieldCondition,
  FieldConditionOp,
  FieldView,
  FieldViewRecords,
  Form,
  FormField,
} from "../../types";

// ---------------------------------------------------------------------------
// Views page (docs/plans/views-page.md) — admin-only, org-shared.
//
// A View is a named, reusable filter over ONE form's fields: an ordered list of
// field conditions (AND-ed) plus the columns shown for the matching records.
// Every admin in the organization sees and can open every View. Each View has a
// stable link (/admin/views/:publicId).
//
// Three sections, as in the sketch:
//   SAVED VIEWS   — every View in the org, with Copy link + Edit
//   VIEW FIELDS   — the active View's conditions (+ Standard Field / + Staff Only Field)
//   VIEW RECORDS  — a READ-ONLY table of the rows the conditions match
// ---------------------------------------------------------------------------

const OP_LABELS: Record<FieldConditionOp, string> = {
  is_blank: "is blank",
  is_not_blank: "is not blank",
  equals: "equals",
  not_equals: "does not equal",
  contains: "contains",
};

const OP_OPTIONS: FieldConditionOp[] = ["is_blank", "is_not_blank", "equals", "not_equals", "contains"];

// Records per page in the View Records table.
const RECORDS_PAGE_SIZE = 50;

function opTakesValue(op: FieldConditionOp): boolean {
  return op === "equals" || op === "not_equals" || op === "contains";
}

// The condition cell: the field label, the operator in a pastel badge, and (for
// value operators) the quoted value.
function ConditionText({ c, fieldLabel }: { c: FieldCondition; fieldLabel: string }) {
  return (
    <>
      {fieldLabel}{" "}
      <span className={`badge badge-${c.op === "is_blank" || c.op === "is_not_blank" ? "amber" : "slate"} view-cond-op`}>
        {OP_LABELS[c.op]}
      </span>
      {opTakesValue(c.op) ? ` "${c.value ?? ""}"` : ""}
    </>
  );
}

// Copy a string to the clipboard, with a textarea fallback for insecure origins.
async function copyText(value: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      document.execCommand("copy");
      document.body.removeChild(area);
    }
  } catch {
    // A refused clipboard is not worth an error banner.
  }
}

// A small "copy this string" button, matching CopyPathButton's behaviour.
function CopyLinkButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);
  const copy = async () => {
    await copyText(value);
    setCopied(true);
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 2000);
  };
  return (
    <button
      type="button"
      className="badge-button"
      onClick={() => void copy()}
      title={copied ? "Copied" : label}
      aria-label={label}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      <span>{copied ? "Copied" : "Copy link"}</span>
    </button>
  );
}

export default function ViewsPage() {
  const { publicId: routePublicId } = useParams<{ publicId?: string }>();
  const navigate = useNavigate();

  const [views, setViews] = useState<FieldView[]>([]);
  const [forms, setForms] = useState<Form[]>([]);
  const [loadingViews, setLoadingViews] = useState(true);
  const [error, setError] = useState("");

  // The active View (by public_id). null = none selected.
  const [activePublicId, setActivePublicId] = useState<string | null>(routePublicId ?? null);
  // The working copy of the active View's conditions (unsaved until Save).
  const [conditions, setConditions] = useState<FieldCondition[]>([]);
  // The form's fields (Standard + Staff Only) for the pickers.
  const [fields, setFields] = useState<FormField[]>([]);
  // The records table for the active View.
  const [records, setRecords] = useState<FieldViewRecords | null>(null);
  const [loadingRecords, setLoadingRecords] = useState(false);

  // The new-View form.
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newFormId, setNewFormId] = useState<string>("");

  // The condition editor (add/edit).
  const [editingCondition, setEditingCondition] = useState<{ index: number | null } | null>(null);
  const [condFieldId, setCondFieldId] = useState<string>("");
  const [condOp, setCondOp] = useState<FieldConditionOp>("is_blank");
  const [condValue, setCondValue] = useState("");

  const [busy, setBusy] = useState(false);
  const [notFound, setNotFound] = useState(false);

  const activeView = useMemo(
    () => views.find((v) => v.public_id === activePublicId) ?? null,
    [views, activePublicId]
  );

  // --- Load reference data --------------------------------------------------

  useEffect(() => {
    let cancelled = false;
    api
      .listForms()
      .then((f) => {
        if (!cancelled) setForms(selectableForms(f));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const loadViews = useCallback(async () => {
    setLoadingViews(true);
    try {
      const vs = await api.listFieldViews();
      setViews(vs);
      return vs;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not load views");
      return [];
    } finally {
      setLoadingViews(false);
    }
  }, []);

  // On mount: load the org's Views; if the URL has a :publicId, select it;
  // otherwise land on the default View (or the only View), the Reports behaviour.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const vs = await loadViews();
      if (cancelled) return;
      if (routePublicId) {
        if (vs.some((v) => v.public_id === routePublicId)) {
          setActivePublicId(routePublicId);
        } else {
          setNotFound(true);
        }
        return;
      }
      const landing = vs.find((v) => v.is_default) ?? (vs.length === 1 ? vs[0] : null);
      if (landing) setActivePublicId(landing.public_id);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load one page of the active View's records at `offset` (50 per page).
  const loadRecords = useCallback(
    async (publicId: string, offset: number) => {
      setLoadingRecords(true);
      try {
        const r = await api.getFieldViewRecords(publicId, { offset, limit: RECORDS_PAGE_SIZE });
        setRecords(r);
      } catch (err) {
        setRecords(null);
        setError(err instanceof ApiError ? err.message : "Could not load records");
      } finally {
        setLoadingRecords(false);
      }
    },
    []
  );

  // When the active View changes, load its conditions and the first page of
  // records.
  useEffect(() => {
    if (!activeView) {
      setConditions([]);
      setRecords(null);
      setFields([]);
      return;
    }
    setConditions(activeView.conditions);
    // Load the form's fields for the pickers (admin can read the full form).
    api
      .getForm(activeView.form_id)
      .then((f) => setFields(f.fields ?? []))
      .catch(() => setFields([]));
    // Load the first page of records.
    setRecords(null);
    void loadRecords(activeView.public_id, 0);
    // Stamp last_used_at (fire-and-forget).
    api.useFieldView(activeView.public_id).catch(() => {});
  }, [activeView, loadRecords]);

  // Keep the address bar in step with the selected View.
  const selectView = (view: FieldView) => {
    setNotFound(false);
    setActivePublicId(view.public_id);
    setEditingCondition(null);
    setError("");
    navigate(`/admin/views/${view.public_id}`);
  };

  // --- Create ---------------------------------------------------------------

  const startCreate = () => {
    setCreating(true);
    setNewName("");
    setNewFormId("");
    setError("");
  };

  const handleCreate = async () => {
    const name = newName.trim();
    if (!name || !newFormId) return;
    setBusy(true);
    setError("");
    try {
      const view = await api.createFieldView({
        name,
        form_id: Number(newFormId),
        conditions: [],
      });
      setViews((v) => [...v, view]);
      setCreating(false);
      setActivePublicId(view.public_id);
      navigate(`/admin/views/${view.public_id}`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not create view");
    } finally {
      setBusy(false);
    }
  };

  // --- Save conditions ------------------------------------------------------

  const handleSaveConditions = async () => {
    if (!activeView) return;
    setBusy(true);
    setError("");
    try {
      const updated = await api.updateFieldView(activeView.public_id, { conditions });
      setViews((v) => v.map((x) => (x.public_id === updated.public_id ? updated : x)));
      // Reload the first page of records so the table reflects the new conditions.
      await loadRecords(updated.public_id, 0);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save view");
    } finally {
      setBusy(false);
    }
  };

  // --- Delete / default -----------------------------------------------------

  const handleDelete = async (view: FieldView) => {
    setBusy(true);
    setError("");
    try {
      await api.deleteFieldView(view.public_id);
      setViews((v) => v.filter((x) => x.public_id !== view.public_id));
      if (activePublicId === view.public_id) {
        setActivePublicId(null);
        setNotFound(false);
        navigate("/admin/views");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not delete view");
    } finally {
      setBusy(false);
    }
  };

  const handleSetDefault = async (view: FieldView) => {
    setBusy(true);
    setError("");
    try {
      await api.setDefaultFieldView(view.public_id);
      await loadViews();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not set default view");
    } finally {
      setBusy(false);
    }
  };

  // --- Condition editor -----------------------------------------------------

  const openAddCondition = () => {
    setEditingCondition({ index: null });
    setCondFieldId("");
    setCondOp("is_blank");
    setCondValue("");
  };

  const openEditCondition = (index: number) => {
    const c = conditions[index];
    setEditingCondition({ index });
    setCondFieldId(String(c.field_id));
    setCondOp(c.op);
    setCondValue(c.value ?? "");
  };

  const saveCondition = () => {
    if (!editingCondition) return;
    const fieldId = Number(condFieldId);
    if (!Number.isInteger(fieldId) || fieldId <= 0) return;
    const cond: FieldCondition = {
      field_id: fieldId,
      op: condOp,
      value: opTakesValue(condOp) ? condValue : null,
    };
    setConditions((prev) => {
      if (editingCondition.index === null) return [...prev, cond];
      return prev.map((c, i) => (i === editingCondition.index ? cond : c));
    });
    setEditingCondition(null);
  };

  const deleteCondition = (index: number) => {
    setConditions((prev) => prev.filter((_, i) => i !== index));
  };

  // Fields for the pickers, split Standard vs Staff Only.
  const standardFields = fields.filter((f) => !f.staff_only);
  const staffFields = fields.filter((f) => f.staff_only);
  const fieldLabel = (id: number) => fields.find((f) => f.id === id)?.label ?? `Field #${id}`;

  // The columns the records table shows: the form's visible columns, with the
  // pinned Student/School column first (as the dashboard does).
  const gridColumns: ExportColumn[] = records?.columns ?? [];

  // --- Render ---------------------------------------------------------------

  const linkFor = (publicId: string) =>
    `${window.location.origin}/admin/views/${publicId}`;

  return (
    <div>
      <PageHead
        title="Views"
        subtitle="Save named filters over a form's fields and see the matching records."
      />

      {error && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-body" style={{ color: "var(--vacant-fg)" }}>
            {error}
          </div>
        </div>
      )}

      {/* SAVED VIEWS */}
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-head">
          <h3>Saved Views</h3>
          <button className="primary-button" onClick={startCreate} disabled={busy}>
            <Plus size={14} /> Add View
          </button>
        </div>
        <div className="card-body">
          {creating && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 12,
                alignItems: "flex-end",
                marginBottom: 16,
              }}
            >
              <div className="filter-group" style={{ flex: 1, minWidth: 200 }}>
                <label htmlFor="vw-new-name">View name</label>
                <input
                  id="vw-new-name"
                  value={newName}
                  placeholder="e.g. Students Not Completed"
                  onChange={(e) => setNewName(e.target.value)}
                  maxLength={120}
                  autoFocus
                />
              </div>
              <div className="filter-group" style={{ minWidth: 200 }}>
                <label htmlFor="vw-new-form">Form</label>
                <select
                  id="vw-new-form"
                  value={newFormId}
                  onChange={(e) => setNewFormId(e.target.value)}
                >
                  <option value="">Select a form…</option>
                  {forms.map((f) => (
                    <option key={f.id} value={f.id}>
                      {formLabel(f)}
                    </option>
                  ))}
                </select>
              </div>
              <button
                className="primary-button"
                onClick={() => void handleCreate()}
                disabled={busy || !newName.trim() || !newFormId}
              >
                Create
              </button>
              <button className="secondary-button" onClick={() => setCreating(false)} disabled={busy}>
                Cancel
              </button>
            </div>
          )}

          {loadingViews ? (
            <div className="loading-state">
              <div className="spinner" /> Loading views…
            </div>
          ) : views.length === 0 ? (
            <div className="empty-state" style={{ margin: 0 }}>
              No saved views yet. Use <strong>Add View</strong> to create one.
            </div>
          ) : (
            <table className="grid">
              <thead>
                <tr>
                  <th>View</th>
                  <th>Form</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {views.map((v) => {
                  const form = forms.find((f) => f.id === v.form_id);
                  return (
                    <tr
                      key={v.public_id}
                      style={
                        v.public_id === activePublicId
                          ? { background: "var(--tint)" }
                          : undefined
                      }
                    >
                      <td data-label="View" className="cell-strong">
                        <button
                          type="button"
                          className="link-button"
                          onClick={() => selectView(v)}
                          style={{
                            background: "none",
                            border: "none",
                            padding: 0,
                            font: "inherit",
                            color: "var(--accent)",
                            cursor: "pointer",
                            textAlign: "left",
                          }}
                        >
                          {v.name}
                        </button>
                        {v.is_default && (
                          <span className="badge badge-gray" style={{ marginLeft: 8 }}>
                            Default
                          </span>
                        )}
                      </td>
                      <td data-label="Form">{form ? formLabel(form) : `#${v.form_id}`}</td>
                      <td data-label="Actions">
                        <CopyLinkButton value={linkFor(v.public_id)} label={`Copy link for ${v.name}`} />{" "}
                        <button
                          type="button"
                          className="badge-button"
                          onClick={() => selectView(v)}
                          title={`Open ${v.name}`}
                        >
                          <Pencil size={12} /> <span>Edit</span>
                        </button>{" "}
                        <button
                          type="button"
                          className="badge-button"
                          onClick={() => void handleSetDefault(v)}
                          disabled={busy || v.is_default}
                          title="Make this the organization's default view"
                        >
                          <Star size={12} /> <span>{v.is_default ? "Default" : "Make default"}</span>
                        </button>{" "}
                        <button
                          type="button"
                          className="badge-button danger"
                          onClick={() => void handleDelete(v)}
                          disabled={busy}
                          title={`Delete ${v.name}`}
                        >
                          <Trash2 size={12} /> <span>Delete</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {notFound && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div className="card-body">
            <p style={{ margin: 0 }}>View not found.</p>
            <p style={{ margin: "8px 0 0" }}>
              <Link to="/admin/views">Back to Views</Link>
            </p>
          </div>
        </div>
      )}

      {activeView && (
        <>
          {/* VIEW FIELDS */}
          <div className="card" style={{ marginBottom: 16 }}>
            <div className="card-head">
              <h3>View Fields — {activeView.name}</h3>
              <div style={{ display: "flex", gap: 8 }}>
                <button className="secondary-button" onClick={openAddCondition} disabled={busy}>
                  <Plus size={14} /> Standard Field
                </button>
                <button className="secondary-button" onClick={openAddCondition} disabled={busy}>
                  <Plus size={14} /> Staff Only Field
                </button>
              </div>
            </div>
            <div className="card-body">
              {editingCondition && (
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 12,
                    alignItems: "flex-end",
                    marginBottom: 16,
                  }}
                >
                  <div className="filter-group" style={{ minWidth: 220 }}>
                    <label htmlFor="vw-cond-field">Field</label>
                    <select
                      id="vw-cond-field"
                      value={condFieldId}
                      onChange={(e) => setCondFieldId(e.target.value)}
                    >
                      <option value="">Select a field…</option>
                      {standardFields.length > 0 && (
                        <optgroup label="Standard fields">
                          {standardFields.map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {staffFields.length > 0 && (
                        <optgroup label="Staff-only fields">
                          {staffFields.map((f) => (
                            <option key={f.id} value={f.id}>
                              {f.label}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                  </div>
                  <div className="filter-group" style={{ minWidth: 160 }}>
                    <label htmlFor="vw-cond-op">Condition</label>
                    <select
                      id="vw-cond-op"
                      value={condOp}
                      onChange={(e) => setCondOp(e.target.value as FieldConditionOp)}
                    >
                      {OP_OPTIONS.map((op) => (
                        <option key={op} value={op}>
                          {OP_LABELS[op]}
                        </option>
                      ))}
                    </select>
                  </div>
                  {opTakesValue(condOp) && (
                    <div className="filter-group" style={{ minWidth: 200 }}>
                      <label htmlFor="vw-cond-value">Value</label>
                      <input
                        id="vw-cond-value"
                        value={condValue}
                        onChange={(e) => setCondValue(e.target.value)}
                        maxLength={500}
                      />
                    </div>
                  )}
                  <button
                    className="primary-button"
                    onClick={saveCondition}
                    disabled={!condFieldId}
                  >
                    {editingCondition.index === null ? "Add condition" : "Update condition"}
                  </button>
                  <button
                    className="secondary-button"
                    onClick={() => setEditingCondition(null)}
                  >
                    Cancel
                  </button>
                </div>
              )}

              {conditions.length === 0 ? (
                <div className="empty-state" style={{ margin: 0 }}>
                  No conditions yet — this view matches every submission of the form.
                </div>
              ) : (
                <table className="grid">
                  <thead>
                    <tr>
                      <th>Condition</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {conditions.map((c, i) => (
                      <tr key={`${c.field_id}-${i}`}>
                        <td data-label="Condition">
                          <ConditionText c={c} fieldLabel={fieldLabel(c.field_id)} />
                        </td>
                        <td data-label="Actions">
                          <button
                            type="button"
                            className="badge-button"
                            onClick={() => openEditCondition(i)}
                            title="Edit condition"
                          >
                            <Pencil size={12} /> <span>Edit</span>
                          </button>{" "}
                          <button
                            type="button"
                            className="badge-button danger"
                            onClick={() => deleteCondition(i)}
                            title="Delete condition"
                          >
                            <Trash2 size={12} /> <span>Delete</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

              <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
                <button
                  className="primary-button"
                  onClick={() => void handleSaveConditions()}
                  disabled={busy}
                >
                  Save conditions
                </button>
                <button
                  className="secondary-button"
                  onClick={() => setConditions(activeView.conditions)}
                  disabled={busy}
                >
                  Reset
                </button>
              </div>
            </div>
          </div>

          {/* VIEW RECORDS */}
          <div className="card">
            <div className="card-head">
              <h3>View Records</h3>
              <span className="sub">
                {records ? `${records.total} ${records.total === 1 ? "record" : "records"}` : ""}
              </span>
            </div>
            <div className="card-body">
              {loadingRecords ? (
                <div className="loading-state">
                  <div className="spinner" /> Loading records…
                </div>
              ) : !records ? (
                <div className="empty-state" style={{ margin: 0 }}>
                  No records.
                </div>
              ) : records.rows.length === 0 ? (
                <div className="empty-state" style={{ margin: 0 }}>
                  No submissions match this view.
                </div>
              ) : (
                <div className="grid-wrap">
                  <table className="grid">
                    <thead>
                      <tr>
                        <th>School / Student</th>
                        <th>Submission ID</th>
                        <th>Status</th>
                        <th>Submitted</th>
                        {gridColumns.map((c) => (
                          <th
                            key={c.key}
                            className={c.staff_only ? "grid-col-staff" : undefined}
                            aria-label={c.staff_only ? `${c.label} (staff only)` : undefined}
                            title={c.staff_only ? "Staff-only column" : undefined}
                          >
                            {c.label}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {records.rows.map((r, i) => {
                        const publicId =
                          typeof r.submission_public_id === "string" ? r.submission_public_id : "";
                        return (
                          <tr key={publicId || i}>
                            <td data-label="School / Student" className="cell-strong">
                              {publicId ? (
                                <Link to={`/admin/submissions/${publicId}`}>
                                  {String(r.link_label ?? r.student_name ?? publicId)}
                                </Link>
                              ) : (
                                String(r.link_label ?? r.student_name ?? "")
                              )}
                              {r.school_name ? (
                                <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>
                                  {String(r.school_name)}
                                </div>
                              ) : null}
                            </td>
                            <td data-label="Submission ID" className="cell-mono">
                              {publicId}
                            </td>
                            <td data-label="Status">{String(r.status ?? "")}</td>
                            <td data-label="Submitted">{String(r.submitted_at ?? "")}</td>
                            {gridColumns.map((c) => (
                              <td
                                key={c.key}
                                className={c.staff_only ? "grid-col-staff" : undefined}
                              >
                                {renderValue(r[c.key], c.type)}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  {/* Pager: 50 records per page. Shown only when there is more
                      than one page (or the reader is past the first page). */}
                  {(records.offset > 0 || records.offset + records.rows.length < records.total) && (
                    <div
                      className="card-foot"
                      style={{ display: "flex", alignItems: "center", gap: 12 }}
                    >
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={records.offset <= 0 || loadingRecords}
                        onClick={() =>
                          activeView &&
                          void loadRecords(
                            activeView.public_id,
                            Math.max(records.offset - RECORDS_PAGE_SIZE, 0)
                          )
                        }
                      >
                        <ChevronLeft size={14} /> Previous
                      </button>
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={
                          records.offset + records.rows.length >= records.total || loadingRecords
                        }
                        onClick={() =>
                          activeView &&
                          void loadRecords(activeView.public_id, records.offset + RECORDS_PAGE_SIZE)
                        }
                      >
                        Next <ChevronRight size={14} />
                      </button>
                      <div className="spacer" style={{ flex: 1 }} />
                      <span className="file-note" style={{ marginTop: 0 }}>
                        Showing {records.offset + 1}–{records.offset + records.rows.length} of{" "}
                        {records.total}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
