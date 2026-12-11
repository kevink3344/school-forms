import { useEffect, useState } from "react";
import { X, Trash2 } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useBodyScrollLock } from "../lib/useBodyScrollLock";
import { REPORT_STATUSES, documentIsUsed, type DocumentRow, type ReportStatus } from "../types";
import type { DocumentCapability } from "../lib/settings";

// -----------------------------------------------------------------------------
// Edit drawer for one Generate Document row (docs/plans/google-doc.md §16.13).
//
// Slides in from the right like the PDF preview, so editing a row feels like the
// same kind of action as viewing one. The fields become editable, Delete sits on
// the LEFT of the footer and Cancel | Save on the RIGHT — the destructive action
// far from the confirming one, which is the same rule the delete dialogs on this
// page follow.
//
// Only a row that has NOT been generated can be edited or deleted; the server
// enforces that (409), and this drawer is only opened from a row that offers the
// pencil, so the two agree.
// -----------------------------------------------------------------------------

interface DocumentEditDrawerProps {
  doc: DocumentRow;
  /** The viewer's capabilities; Remove needs `overwrite` (document-naming.md §13). */
  capabilities: DocumentCapability[];
  onClose: () => void;
  /** Called after a successful Save or Delete so the page re-reads its rows. */
  onChanged: () => void;
}

export function DocumentEditDrawer({ doc, capabilities, onClose, onChanged }: DocumentEditDrawerProps) {
  useBodyScrollLock(true);

  // A row that has produced a document cannot be edited — its inputs are the
  // record of a file that exists. The drawer becomes a read-only view whose only
  // action is Remove, which trashes the file and deletes the row.
  const generated = documentIsUsed(doc);
  const canRemove = generated && capabilities.includes("overwrite");

  const [courseTitle, setCourseTitle] = useState(doc.course_title ?? "");
  const [reportStatus, setReportStatus] = useState<ReportStatus>(
    (REPORT_STATUSES as readonly string[]).includes(doc.report_status ?? "")
      ? (doc.report_status as ReportStatus)
      : "Met"
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState("");

  // Esc closes, matching every other drawer in the app.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving && !deleting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving, deleting]);

  const busy = saving || deleting;

  const save = async () => {
    const title = courseTitle.trim();
    if (!title) {
      setError("Course Title is required.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await api.updateDocument(doc.id, { course_title: title, report_status: reportStatus });
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not save this row");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    setDeleting(true);
    setError("");
    try {
      // A generated row goes through the admin Remove route, which trashes the
      // Drive file first; an ungenerated one is a plain delete.
      if (generated) {
        await api.removeDocument(doc.id);
      } else {
        await api.deleteDocument(doc.id);
      }
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not remove this document");
      setConfirmDelete(false);
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="drawer-overlay open" onClick={() => !busy && onClose()}>
      <div
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="doc-edit-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-head">
          <h2 id="doc-edit-title">{generated ? "Document" : "Edit Document"}</h2>
          <button
            className="icon-button close"
            onClick={onClose}
            aria-label="Close"
            disabled={busy}
          >
            <X size={18} />
          </button>
        </div>

        <div className="drawer-body">
          {generated && (
            /* Its own class, not `.muted-note`: this is a full sentence the
               reader must take in ("you cannot change this"), not a caption.
               The shared note is 12px and --text-muted, which on this drawer's
               --card-bg measures about 4.3:1 — under the 4.5:1 AA floor at this
               size. Body size in the normal text colour clears it comfortably,
               and keeps the field labels below visibly secondary. */
            <p className="doc-generated-note" style={{ marginTop: 0, marginBottom: 14 }}>
              This row has already produced a document, so its details can no longer be changed.
              {doc.file_name && (
                <>
                  {" "}
                  File: <strong>{doc.file_name}</strong>
                </>
              )}
            </p>
          )}
          <label style={{ display: "block", marginBottom: 14 }}>
            <span className="muted-note" style={{ display: "block", marginLeft: 0, marginBottom: 4 }}>
              Course Title
            </span>
            <input
              type="text"
              value={courseTitle}
              maxLength={200}
              placeholder="e.g. Math I"
              disabled={busy || generated}
              autoFocus={!generated}
              onChange={(e) => {
                setCourseTitle(e.target.value);
                if (error) setError("");
              }}
              style={{ width: "100%" }}
            />
          </label>

          <label style={{ display: "block", marginBottom: 14 }}>
            <span className="muted-note" style={{ display: "block", marginLeft: 0, marginBottom: 4 }}>
              Status
            </span>
            <select
              value={reportStatus}
              disabled={busy || generated}
              onChange={(e) => setReportStatus(e.target.value as ReportStatus)}
              style={{ width: "100%" }}
            >
              {REPORT_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>

          {confirmDelete && (
            <div className="alert-error" role="alert">
              {generated ? (
                <>
                  Remove this document? The Google Doc will be moved to the <strong>trash</strong>{" "}
                  (recoverable in Drive for 30 days) and the row will be deleted.
                </>
              ) : (
                <>
                  Delete this row? The document has not been generated, so nothing is removed from
                  Google Drive.
                </>
              )}
            </div>
          )}
          {error && (
            <div className="alert-error" role="alert" style={{ marginTop: 8 }}>
              {error}
            </div>
          )}
        </div>

        <div className="drawer-foot">
          {(generated ? canRemove : true) && (
            <button
              type="button"
              className="badge-button danger"
              disabled={busy}
              onClick={() => (confirmDelete ? void remove() : setConfirmDelete(true))}
            >
              <Trash2 size={14} />
              {deleting
                ? "Removing…"
                : confirmDelete
                  ? generated
                    ? "Confirm remove"
                    : "Confirm delete"
                  : generated
                    ? "Remove"
                    : "Delete"}
            </button>
          )}
          <div className="spacer" />
          <button
            type="button"
            className="secondary-button"
            disabled={busy}
            onClick={() => (confirmDelete ? setConfirmDelete(false) : onClose())}
          >
            Cancel
          </button>
          {/* A generated row is read-only: its inputs are the record of a file
              that exists, so there is nothing to save. */}
          {!generated && (
            <button
              type="button"
              className="primary-button"
              disabled={busy}
              onClick={() => void save()}
            >
              {saving ? "Saving…" : "Save"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
