import { useState } from "react";
import { Lock, Plus, Trash2 } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { TEST_ASSIGNED_VALUES, type TestAssignment, type TestAssignedValue } from "../types";

// -----------------------------------------------------------------------------
// Test Assigned card (docs/plans/test-assigned.md §4).
//
// Sits BELOW the Generate Document card and above Attachments (decision D6), and
// renders only when the feature is switched on in Settings — the parent decides
// that from `test_assignments_enabled`, so this component never re-reads the
// setting.
//
// One row per (Course Title, Assigned) pair. A repeating group, which is why the
// data lives in a child table rather than in form fields: a form field holds one
// value per submission.
//
// Same row model as the Generate Document panel: the saved rows plus at most ONE
// draft at a time. Two half-filled rows on a page that also has other Save
// buttons is a way to lose work.
// -----------------------------------------------------------------------------

interface TestAssignedCardProps {
  publicId: string;
  rows: TestAssignment[];
  /** Reload the submission so a new/edited row is reflected everywhere. */
  onChanged: () => void;
}

interface Draft {
  course_title: string;
  // Deliberately empty until the operator picks: defaulting to "Yes" would make
  // the common case a non-decision and the wrong answer a silent one.
  assigned: TestAssignedValue | "";
}

const EMPTY_DRAFT: Draft = { course_title: "", assigned: "" };

export function TestAssignedCard({ publicId, rows, onChanged }: TestAssignedCardProps) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [draftError, setDraftError] = useState("");
  // Inline edit of an existing row, keyed by id — at most one at a time.
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<Draft>(EMPTY_DRAFT);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [rowError, setRowError] = useState<Record<number, string>>({});

  const validate = (d: Draft): string => {
    if (!d.course_title.trim()) return "Course Title is required.";
    if (!d.assigned) return "Choose Assigned (Yes or No).";
    return "";
  };

  const saveDraft = async () => {
    if (!draft) return;
    const problem = validate(draft);
    if (problem) {
      setDraftError(problem);
      return;
    }
    setSaving(true);
    setDraftError("");
    try {
      await api.createTestAssignment(publicId, {
        course_title: draft.course_title.trim(),
        assigned: draft.assigned as TestAssignedValue,
      });
      setDraft(null);
      onChanged();
    } catch (err) {
      setDraftError(err instanceof ApiError ? err.message : "Could not save this row");
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (row: TestAssignment) => {
    setEditingId(row.id);
    setEditDraft({ course_title: row.course_title, assigned: row.assigned });
    setRowError((prev) => {
      if (!(row.id in prev)) return prev;
      const next = { ...prev };
      delete next[row.id];
      return next;
    });
  };

  const saveEdit = async (id: number) => {
    const problem = validate(editDraft);
    if (problem) {
      setRowError((prev) => ({ ...prev, [id]: problem }));
      return;
    }
    setBusyId(id);
    try {
      await api.updateTestAssignment(publicId, id, {
        course_title: editDraft.course_title.trim(),
        assigned: editDraft.assigned as TestAssignedValue,
      });
      setEditingId(null);
      onChanged();
    } catch (err) {
      setRowError((prev) => ({
        ...prev,
        [id]: err instanceof ApiError ? err.message : "Could not save this row",
      }));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: number) => {
    setBusyId(id);
    try {
      await api.deleteTestAssignment(publicId, id);
      onChanged();
    } catch (err) {
      setRowError((prev) => ({
        ...prev,
        [id]: err instanceof ApiError ? err.message : "Could not remove this row",
      }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="card">
      <div className="card-head">
        <h3>Test Assigned</h3>
        <span className="sub">The tests assigned to this student, and whether they were assigned.</span>
        <span className="lock-tag" style={{ marginLeft: "auto" }}>
          <Lock size={12} />
          Staff only
        </span>
      </div>
      <div className="card-body">
        <div style={{ marginBottom: 14 }}>
          <button
            type="button"
            className="secondary-button"
            disabled={saving || draft !== null}
            title={
              draft !== null
                ? "Save or cancel the row you are adding first"
                : "Add a test assignment"
            }
            onClick={() => {
              setDraftError("");
              setDraft(EMPTY_DRAFT);
            }}
          >
            <Plus size={14} />
            Add
          </button>
        </div>

        <table className="doc-generate-table">
          <thead>
            <tr>
              <th scope="col">Course Title</th>
              <th scope="col">Assigned</th>
              <th scope="col">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && draft === null && (
              <tr>
                <td colSpan={3}>
                  <div className="muted-note" style={{ marginLeft: 0 }}>
                    No tests assigned yet. Use <strong>Add</strong> to add one.
                  </div>
                </td>
              </tr>
            )}

            {rows.map((row) => {
              const editing = editingId === row.id;
              const busy = busyId === row.id;
              return (
                <tr key={row.id}>
                  <td data-label="Course Title">
                    {editing ? (
                      <input
                        type="text"
                        value={editDraft.course_title}
                        maxLength={200}
                        disabled={busy}
                        aria-label={`Course Title for row ${row.id}`}
                        onChange={(e) => {
                          const v = e.target.value;
                          setEditDraft((d) => ({ ...d, course_title: v }));
                        }}
                        style={{ width: "100%" }}
                      />
                    ) : (
                      row.course_title
                    )}
                  </td>
                  <td data-label="Assigned">
                    {editing ? (
                      <select
                        value={editDraft.assigned}
                        disabled={busy}
                        aria-label={`Assigned for ${row.course_title}`}
                        onChange={(e) => {
                          const v = e.target.value as TestAssignedValue;
                          setEditDraft((d) => ({ ...d, assigned: v }));
                        }}
                      >
                        <option value="">-Select-</option>
                        {TEST_ASSIGNED_VALUES.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className={`badge ${row.assigned === "Yes" ? "badge-green" : "badge-slate"}`}>
                        {row.assigned}
                      </span>
                    )}
                  </td>
                  <td data-label="Actions">
                    <div className="doc-generate-actions">
                      {editing ? (
                        <>
                          <button
                            type="button"
                            className="secondary-button"
                            disabled={busy}
                            onClick={() => setEditingId(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="primary-button"
                            disabled={busy}
                            onClick={() => void saveEdit(row.id)}
                          >
                            {busy ? "Saving…" : "Save"}
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="badge-button"
                            disabled={busy || editingId !== null}
                            aria-label={`Edit ${row.course_title}`}
                            onClick={() => startEdit(row)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="icon-btn danger"
                            disabled={busy}
                            aria-label={`Remove ${row.course_title}`}
                            title="Remove this row"
                            onClick={() => void remove(row.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      )}
                    </div>
                    {rowError[row.id] && (
                      <div className="alert-error" role="alert" style={{ marginTop: 6 }}>
                        {rowError[row.id]}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}

            {draft && (
              <tr>
                <td data-label="Course Title">
                  <input
                    type="text"
                    value={draft.course_title}
                    maxLength={200}
                    placeholder="e.g. Math I"
                    disabled={saving}
                    aria-label="Course Title"
                    onChange={(e) => {
                      const v = e.target.value;
                      setDraft((d) => (d ? { ...d, course_title: v } : d));
                      if (draftError) setDraftError("");
                    }}
                    style={{ width: "100%" }}
                  />
                </td>
                <td data-label="Assigned">
                  <select
                    value={draft.assigned}
                    disabled={saving}
                    aria-label="Assigned"
                    onChange={(e) => {
                      const v = e.target.value as TestAssignedValue;
                      setDraft((d) => (d ? { ...d, assigned: v } : d));
                      if (draftError) setDraftError("");
                    }}
                  >
                    <option value="">-Select-</option>
                    {TEST_ASSIGNED_VALUES.map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </td>
                <td data-label="Actions">
                  <div className="doc-generate-actions">
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={saving}
                      onClick={() => {
                        setDraft(null);
                        setDraftError("");
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="primary-button"
                      disabled={saving}
                      onClick={() => void saveDraft()}
                    >
                      {saving ? "Saving…" : "Save"}
                    </button>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>

        {draftError && (
          <div className="alert-error" role="alert" style={{ marginTop: 8 }}>
            {draftError}
          </div>
        )}
      </div>
    </div>
  );
}
