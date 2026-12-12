import { useEffect, useState } from "react";
import { AlertCircle, FileText, Folder, Lock, Pencil, Plus } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { DocumentEditDrawer } from "./DocumentEditDrawer";
import { RegenerateReasonDrawer } from "./RegenerateReasonDrawer";
import { CopyPathButton } from "./CopyPathButton";
import {
  documentIsUsed,
  type DocumentRow,
  type DocOption,
  type FormDocumentTemplate,
} from "../types";
import type { DocumentCapability } from "../lib/settings";

// -----------------------------------------------------------------------------
// Generate Document card (docs/plans/google-doc.md §16.8).
//
// Sits between the Staff-only fields card and the Attachments card on the
// submission detail page, and only when the server says the Documents feature is
// enabled for this viewer (`documents_enabled`, resolved from the `documents_link`
// setting) — this component never re-derives that rule.
//
// One row = one document. Staff add a row with "+ Add Pending", type a Course
// Title, pick a Status and Save; the row then shows a Generate control in its own
// row. Generating is ONE-SHOT (§16.2 R11): after that the control becomes
// "View PDF" and only an admin can generate it again.
// -----------------------------------------------------------------------------

interface GenerateDocumentsCardProps {
  submissionId: number;
  documents: DocumentRow[];
  /**
   * The viewer's capabilities from the server (`document_capabilities`):
   * `view` / `generate` / `overwrite` (docs/plans/google-doc.md §17). The card
   * draws its controls from this, so a View-only role sees the table and the
   * PDFs but no Add / Generate / edit / delete control.
   */
  capabilities: DocumentCapability[];
  /**
   * Where a document generated now would be saved
   * (docs/plans/document-naming.md §4.2a). Null when no folder is configured —
   * the files then go to the Drive root, which the card says plainly.
   */
  folderPath: string | null;
  /**
   * What this form's panel asks for (docs/plans/per-form-document-options.md).
   * Omitted means the CDM defaults — Course Title + Status (Met / Not Met) — so
   * a caller that has not been updated keeps working exactly as before.
   */
  options?: DocOption[];
  /** The form's template variants, for labelling a generated row. */
  templates?: FormDocumentTemplate[];
  /** Reload the submission so a new/updated row is reflected everywhere. */
  onChanged: () => void;
  /** Open the slide-out PDF preview for a completed row. */
  onViewPdf: (doc: DocumentRow) => void;
}

interface Draft {
  course_title: string;
  report_status: string;
}

/**
 * The panel's two columns for a form that has not configured its own. Kept here
 * rather than imported from the server so the client never depends on server
 * module internals; the values match `DEFAULT_DOC_OPTIONS` exactly.
 */
const DEFAULT_OPTIONS: DocOption[] = [
  { key: "course_title", kind: "text", label: "Course Title", doc_label: "Course Title", required: true, max_length: 200 },
  { key: "report_status", kind: "select", label: "Status", doc_label: "Phase 1 Result", options: ["Met", "Not Met"], default: "Met", required: true },
];

export function GenerateDocumentsCard({
  submissionId,
  documents,
  capabilities,
  folderPath,
  options: optionsProp,
  templates = [],
  onChanged,
  onViewPdf,
}: GenerateDocumentsCardProps) {
  const options = optionsProp?.length ? optionsProp : DEFAULT_OPTIONS;
  const titleOption = options.find((o) => o.key === "course_title") ?? DEFAULT_OPTIONS[0];
  const statusOption = options.find((o) => o.key === "report_status") ?? DEFAULT_OPTIONS[1];
  const statusValues = statusOption.options ?? [];
  const emptyDraft: Draft = {
    course_title: "",
    report_status: statusOption.default ?? statusValues[0] ?? "",
  };
  // At most one draft at a time: two half-filled rows on a page that also has a
  // Save button is a way to lose work.
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [draftError, setDraftError] = useState("");
  // Per-row busy/error state, keyed by document id, so one row's failure renders
  // under THAT row instead of as a page-level banner.
  const [busyId, setBusyId] = useState<number | null>(null);
  // Rows whose generation has been STARTED but not yet finished, keyed by id.
  //
  // ★ Separate from `busyId` on purpose. `busyId` only covers the HTTP call, and
  // generation is fire-and-forget: the route returns the row as `Pending` in well
  // under a second, so a spinner tied to `busyId` blinked once and vanished while
  // the Google Doc was still being built. This set keeps the spinner up until the
  // row the click started is no longer `Pending` — the parent's poll (§9.3)
  // delivers that, and `onChanged` re-reads immediately after the call.
  const [startedIds, setStartedIds] = useState<Set<number>>(new Set());
  const [rowError, setRowError] = useState<Record<number, string>>({});
  // The row open in the edit drawer, if any.
  const [editing, setEditing] = useState<DocumentRow | null>(null);
  // The row whose Regenerate reason drawer is open, if any. Regenerating is not
  // a one-click act: it replaces a letter a family may already hold, so the
  // reason is collected first (docs/plans/regenerate-reason.md).
  const [regenerating, setRegenerating] = useState<DocumentRow | null>(null);

  const canGenerate = capabilities.includes("generate");
  const canOverwrite = capabilities.includes("overwrite");
  // Edit and Delete are the same grant as adding a row: they change what the
  // document will say, so a role that cannot generate cannot author one either.
  const canEdit = canGenerate;
  const setRowErrorFor = (id: number, message: string) =>
    setRowError((prev) => ({ ...prev, [id]: message }));

  const clearRowError = (id: number) =>
    setRowError((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });

  const openDraft = () => {
    setDraftError("");
    setDraft(emptyDraft);
  };

  const saveDraft = async () => {
    if (!draft) return;
    const title = draft.course_title.trim();
    // The label is the form's, not the app's: a Gov form calls this column
    // "Discipline", so "Course Title is required" would name a field the user
    // cannot see.
    if (titleOption.required && !title) {
      setDraftError(`${titleOption.label} is required.`);
      return;
    }
    setSaving(true);
    setDraftError("");
    try {
      await api.createDocument({
        submission_id: submissionId,
        course_title: title,
        report_status: draft.report_status,
      });
      setDraft(null);
      onChanged();
    } catch (err) {
      setDraftError(err instanceof ApiError ? err.message : "Could not save this row");
    } finally {
      setSaving(false);
    }
  };

  const runRowAction = async (
    id: number,
    action: () => Promise<DocumentRow>,
    fallbackError: string
  ) => {
    setBusyId(id);
    clearRowError(id);
    try {
      const updated = await action();
      // Mark the row as in progress BEFORE the refresh lands, so the spinner is
      // already up when the row comes back `Pending` — and drop the mark if the
      // server answered with a finished row, so a no-op cannot strand it.
      if (updated.status === "Pending") {
        setStartedIds((prev) => new Set(prev).add(id));
      } else {
        setStartedIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
      onChanged();
    } catch (err) {
      setStartedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      setRowErrorFor(id, err instanceof ApiError ? err.message : fallbackError);
    } finally {
      setBusyId(null);
    }
  };

  // A row is "working" while its request is in flight, or while a generation this
  // card STARTED has not finished.
  //
  // ★ Not simply `status === "Pending"`. A row is created Pending — that is the
  // state that MEANS "waiting for someone to press Generate" — so treating every
  // Pending row as busy hid the Generate button on every freshly added row and
  // showed a spinner for work nobody had asked for. `startedIds` is what
  // distinguishes "generating" from "not generated yet".
  const isWorking = (doc: DocumentRow) => busyId === doc.id || startedIds.has(doc.id);

  // Retire a started row once it is no longer Pending (Completed or Failed), so
  // the set cannot grow across a long session. Done in an effect rather than
  // during render: `documents` is the parent's state, and mutating ours while
  // rendering it would be a render-phase side effect.
  useEffect(() => {
    if (!startedIds.size) return;
    const finished = documents.filter((d) => startedIds.has(d.id) && d.status !== "Pending");
    if (!finished.length) return;
    setStartedIds((prev) => {
      const next = new Set(prev);
      for (const d of finished) next.delete(d.id);
      return next;
    });
  }, [documents, startedIds]);

  return (
    <div className="card">
      <div className="card-head card-head-with-hint">
        {/* Title and subtitle stack in one column, so the subtitle sits directly
            under the title instead of running alongside it. The Staff-only tag is
            a sibling of that column, not of the title, so it pins to the top
            right of the header rather than being pushed down by the subtitle. */}
        <div className="card-head-titles">
          <h3>Generate Document</h3>
          <span className="sub">
            Each row produces its own Google Doc, filled from this submission&rsquo;s answers.
          </span>
        </div>
        <span className="lock-tag">
          <Lock size={12} />
          Staff only
        </span>
        {/* Sets the expectation BEFORE the click: generation is fire-and-forget
            and takes several seconds, and the row's spinner is the only thing
            that changes while it runs. In the HEADER rather than the body so it
            reads as a property of the whole panel — on its own full-width line,
            under the title block. */}
        <div className="doc-generate-hint" role="note">
          <AlertCircle size={14} aria-hidden="true" />
          <span>Documents could take between 5-10 seconds to be generated.</span>
        </div>
      </div>
      <div className="card-body">
        {/* "Where is it saved?" — answered where the staff member is standing
            (docs/plans/document-naming.md §4.2a). The folder is resolved from
            this form and THIS submission's school, so it is specific to the
            student on screen. */}
        <div className="doc-saved-to">
          <Folder size={13} aria-hidden="true" />
          {folderPath ? (
            <>
              <span>
                Saved to <strong>{folderPath}</strong>
              </span>
              <CopyPathButton value={folderPath} label="Copy folder path" />
            </>
          ) : (
            <span>Saved to the default Google Drive folder</span>
          )}
        </div>

        {canGenerate && (
          <div style={{ marginBottom: 14 }}>
            <button
              type="button"
              className="secondary-button"
              disabled={saving || draft !== null}
              title={
                draft !== null
                  ? "Save or cancel the row you are editing first"
                  : "Add a document to generate for this submission"
              }
              onClick={openDraft}
            >
              <Plus size={14} />
              Add Pending
            </button>
          </div>
        )}

        <table className="doc-generate-table">
          <thead>
            <tr>
              <th scope="col">{titleOption.label}</th>
              <th scope="col">{statusOption.label}</th>
              <th scope="col">Generate</th>
            </tr>
          </thead>
          <tbody>
            {documents.length === 0 && draft === null && (
              <tr>
                <td colSpan={3}>
                  <div className="muted-note" style={{ marginLeft: 0 }}>
                    No documents yet. Use <strong>Add Pending</strong> to add one.
                  </div>
                </td>
              </tr>
            )}

            {documents.map((doc) => {
              const busy = isWorking(doc);
              const used = documentIsUsed(doc);
              // One-shot (R11): an unused row needs `generate`; a used-up row
              // needs the Overwrite capability.
              const mayGenerate = !used ? canGenerate : canOverwrite;
              const awaitingGeneration = doc.status === "Pending" && !doc.document_id;
              return (
                <tr key={doc.id}>
                  <td data-label={titleOption.label}>{doc.course_title || "—"}</td>
                  <td data-label={statusOption.label}>{doc.report_status || doc.phase1_result || "—"}</td>
                  <td data-label="Generate">
                    <div className="doc-generate-actions">
                      {/* Busy FIRST, whatever the row's state. The spinner used
                          to be nested inside `awaitingGeneration`, so a row that
                          was already Used (Met / Completed, or a Failed row) showed
                          no feedback at all while Regenerate / Retry ran — the
                          button just sat there and looked like the click was lost.
                          Generation takes a few seconds, so the control is replaced
                          by the spinner rather than merely disabled. */}
                      {busy ? (
                        <span
                          className="muted-note"
                          style={{ marginLeft: 0 }}
                          role="status"
                          aria-live="polite"
                        >
                          <span className="spinner spinner-sm" aria-hidden="true" />{" "}
                          {/* A row that already had a file is being replaced;
                              anything else is a first generation (a Failed row
                              being retried still reads "Generating…", which is
                              what its Retry button promised). */}
                          {doc.document_id ? "Regenerating…" : "Generating…"}
                        </span>
                      ) : (
                        <>
                          {awaitingGeneration &&
                            (mayGenerate ? (
                              <button
                                type="button"
                                className="badge-button"
                                aria-label={`Generate document for ${doc.course_title || "this row"}`}
                                onClick={() =>
                                  void runRowAction(
                                    doc.id,
                                    () => api.generateDocument(doc.id),
                                    "Could not generate this document"
                                  )
                                }
                              >
                                <FileText size={12} /> Generate
                              </button>
                            ) : null)}

                          {doc.document_id && (
                            <button
                              type="button"
                              className="badge-button"
                              aria-label={`View PDF for ${doc.course_title || "this row"}`}
                              onClick={() => onViewPdf(doc)}
                            >
                              View PDF
                            </button>
                          )}

                          {/* The Overwrite capability (R11): the only way to
                              generate a row that has already been used up.

                              ★ Regenerate opens the REASON drawer instead of
                              calling the API (docs/plans/regenerate-reason.md).
                              Replacing a letter a family may already hold is a
                              consequential act, so it is not one click: the
                              drawer is the confirmation, and the server refuses
                              the call without a reason. Retry is different — a
                              Failed row produced nothing — and stays one click. */}
                          {canOverwrite && used && (
                            <button
                              type="button"
                              className="badge-button"
                              aria-label={
                                doc.status === "Failed"
                                  ? `Retry document for ${doc.course_title || "this row"}`
                                  : `Regenerate document for ${doc.course_title || "this row"}`
                              }
                              onClick={() =>
                                doc.status === "Failed"
                                  ? void runRowAction(
                                      doc.id,
                                      () => api.retryDocument(doc.id),
                                      "Could not retry this document"
                                    )
                                  : setRegenerating(doc)
                              }
                            >
                              {doc.status === "Failed" ? "Retry" : "Regenerate"}
                            </button>
                          )}

                          {/* The pencil sits after the Generate control, so the
                              row reads "do the thing, or change the thing".
                              An UNGENERATED row is editable by anyone who can
                              generate; a GENERATED row is admin-only, because the
                              drawer's only action there is Remove (which trashes the
                              Drive file) — see document-naming.md §13. */}
                          {(used ? canOverwrite : canEdit) && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={`Edit ${doc.course_title || "this row"}`}
                              title={used ? "Manage this document" : "Edit this row"}
                              onClick={() => setEditing(doc)}
                            >
                              <Pencil size={14} />
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    {/* The file's real name, recorded at generation
                        (docs/plans/document-naming.md §4.2b). Muted and
                        truncating, with the full path in `title` — it is
                        information, not a control: "Open" is the link.
                        A row with a Drive file but no recorded name is a legacy
                        row whose name the server could not read back from
                        Drive; say so rather than leaving a silent blank. */}
                    {doc.file_name ? (
                      <div
                        className="doc-file-name"
                        title={[doc.folder_path, doc.file_name].filter(Boolean).join("/")}
                      >
                        {doc.file_name}
                      </div>
                    ) : doc.document_id ? (
                      <div className="doc-file-name" title="The file's name was not recorded">
                        name not recorded
                      </div>
                    ) : null}

                    {/* WHICH letter this row produced (docs/plans/document-variants.md
                        V9). Staff need to answer "which version did we send this
                        family?" when a parent calls, and the variant is the only
                        thing that distinguishes two otherwise identical rows.
                        Only shown when the form actually has variants. */}
                    {doc.doc_template_id &&
                      (() => {
                        const variant = templates.find((t) => t.template_id === doc.doc_template_id);
                        if (!variant) return null;
                        return (
                          <div className="doc-file-name" title={`Generated from the ${variant.label} template`}>
                            {variant.label} letter
                          </div>
                        );
                      })()}

                    {doc.status === "Failed" && (
                      <div className="muted-note" style={{ marginLeft: 0, marginTop: 4 }}>
                        {doc.error || "Generation failed."}
                        {!canOverwrite && " Ask an administrator to regenerate it."}
                      </div>
                    )}
                    {rowError[doc.id] && (
                      <div className="alert-error" role="alert" style={{ marginTop: 6 }}>
                        {rowError[doc.id]}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}

            {draft && (
              <tr>
                <td data-label={titleOption.label}>
                  <input
                    type="text"
                    value={draft.course_title}
                    maxLength={titleOption.max_length ?? 200}
                    placeholder="e.g. Math I"
                    disabled={saving}
                    aria-label={titleOption.label}
                    onChange={(e) => {
                      const value = e.target.value;
                      setDraft((d) => (d ? { ...d, course_title: value } : d));
                      if (draftError) setDraftError("");
                    }}
                    style={{ width: "100%" }}
                  />
                </td>
                <td data-label={statusOption.label}>
                  <select
                    value={draft.report_status}
                    disabled={saving}
                    aria-label={statusOption.label}
                    onChange={(e) => {
                      const value = e.target.value;
                      setDraft((d) => (d ? { ...d, report_status: value } : d));
                    }}
                  >
                    {statusValues.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </td>
                <td data-label="Generate">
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

      {editing && (
        <DocumentEditDrawer
          doc={editing}
          capabilities={capabilities}
          options={options}
          onClose={() => setEditing(null)}
          onChanged={onChanged}
        />
      )}

      {regenerating && (
        <RegenerateReasonDrawer
          doc={regenerating}
          onCancel={() => setRegenerating(null)}
          onConfirm={(reason) => {
            const target = regenerating;
            setRegenerating(null);
            // The row's own spinner takes over from here (isWorking), so the
            // drawer closing is not the end of the feedback.
            void runRowAction(
              target.id,
              () => api.regenerateDocument(target.id, reason),
              "Could not regenerate this document"
            );
          }}
        />
      )}
    </div>
  );
}
