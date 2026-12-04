import { useEffect, useState } from "react";
import { ExternalLink, FileText, Printer, RefreshCw, X } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import type { DocumentRow } from "../../types";
import { PageHead } from "../../components/layout";
import { PdfViewer } from "../../components/PdfViewer";
import { PrintAllSheet } from "../../components/PrintAllSheet";
import { CopyPathButton } from "../../components/CopyPathButton";
import { useAuth } from "../../context/AuthContext";

// Document status → badge color (Pending / Completed / Failed).
function docStatusBadge(status: string): { cls: string; label: string } {
  switch (status) {
    case "Completed":
      return { cls: "badge-green", label: "Completed" };
    case "Failed":
      return { cls: "badge-red", label: "Failed" };
    case "Pending":
      return { cls: "badge-amber", label: "Pending" };
    default:
      return { cls: "badge-slate", label: status };
  }
}

export default function StaffDocuments() {
  const { user } = useAuth();
  // Only a School Contact is tied to one school; staff see the whole org.
  const schoolScoped = user?.role === "cdm_contact";
  // Where a row's submission lives. Admins reach a submission under /admin,
  // everyone else under /staff — the same split the submission detail page uses
  // for its own "back" link, so this never points at a route the viewer cannot open.
  const submissionHref = (publicId: string) =>
    user?.role === "admin" ? `/admin/submissions/${publicId}` : `/staff/${publicId}`;
  const [rows, setRows] = useState<DocumentRow[]>([]);
  // Which tab is showing. "Pending" is the default: it is the work still
  // outstanding, and a staff member opening this page is usually here to clear
  // it. Completed is one click away and carries its own count.
  const [tab, setTab] = useState<"pending" | "completed">("pending");
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DocumentRow | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [panelError, setPanelError] = useState("");
  // Bulk generation (docs/plans/document-naming.md §14). `bulk` holds the live
  // progress so the button can say what it is doing; `bulkError` is kept apart
  // from `panelError` because a bulk run has no drawer open.
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const [bulkError, setBulkError] = useState("");
  // Bumped after a regenerate so the inline PDF preview re-fetches the freshly
  // generated snapshot.
  const [pdfRefreshKey, setPdfRefreshKey] = useState(0);
  // Print All — the Completed tab's documents, on one printable sheet.
  const [printOpen, setPrintOpen] = useState(false);

  const load = () => {
    setLoading(true);
    api
      .listDocuments()
      .then((d) => setRows(d))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  // The two tabs partition the SAME list, so the counts always add up to the
  // total and neither tab can hide a row the other also hides. `Failed` is NOT a
  // third tab: a failed row has not produced a document, so it belongs with the
  // work still outstanding — under Pending, wearing its Failed badge.
  const pendingRows = rows.filter((d) => d.status !== "Completed");
  const completedRows = rows.filter((d) => d.status === "Completed");
  const visibleRows = tab === "pending" ? pendingRows : completedRows;

  // Only rows that have NOT been attempted yet can be generated: a `Failed` row
  // has used up its one shot (docs/plans/google-doc.md §16.2 R11), and asking the
  // server for it would just collect a 403 per row.
  const generatableRows = pendingRows.filter((d) => !d.document_id && d.status === "Pending");
  // What Print All prints: every completed row that actually has a Drive file.
  // A Completed row without one has nothing to print, and including it would
  // put an empty page in the middle of the packet.
  const printableRows = completedRows.filter((d) => !!d.document_id);

  /**
   * Generate every Pending row, ONE AT A TIME.
   *
   * ★ Sequential, not `Promise.all`. Each generation copies a template and edits
   * a Google Doc; firing twenty at once would hammer the Drive/Docs API, and a
   * 429 partway through would leave the operator with no idea which rows went.
   * One at a time also lets progress be reported honestly ("3 of 12").
   *
   * A failure is recorded and the run continues: one bad row must not strand the
   * other eleven. The list is reloaded at the end so the results are visible.
   */
  const generateAll = async () => {
    if (generatableRows.length === 0) return;
    setBulkError("");
    setBulk({ done: 0, total: generatableRows.length });
    const failures: string[] = [];
    for (let i = 0; i < generatableRows.length; i++) {
      const row = generatableRows[i];
      try {
        await api.generateDocument(row.id);
      } catch (err) {
        failures.push(
          `${row.public_id}${row.course_title ? ` (${row.course_title})` : ""}: ${
            err instanceof ApiError ? err.message : "failed"
          }`
        );
      }
      setBulk({ done: i + 1, total: generatableRows.length });
    }
    setBulk(null);
    if (failures.length > 0) {
      setBulkError(
        `${failures.length} of ${generatableRows.length} could not be started: ${failures.join("; ")}`
      );
    }
    load();
  };

  const openPanel = (row: DocumentRow) => {
    setSelected(row);
    setPanelError("");
  };

  const closePanel = () => {
    setSelected(null);
    setPanelError("");
  };

  // Regenerate a document from the submission's CURRENT values. The backend
  // creates a fresh Pending row synchronously and returns the newest document
  // for the submission, so we refresh both the list and the open panel.
  const handleRegenerate = async () => {
    if (!selected) return;
    setRegenerating(true);
    setPanelError("");
    try {
      const refreshed = await api.regenerateDocument(selected.id);
      // Refresh the list to include the new row.
      load();
      setSelected((prev) => (prev ? refreshed : null));
      // Force the inline PDF to re-fetch the newly generated snapshot.
      setPdfRefreshKey((k) => k + 1);
    } catch (err) {
      setPanelError(err instanceof ApiError ? err.message : "Could not regenerate document");
    } finally {
      setRegenerating(false);
    }
  };

  return (
    <div>
      <PageHead
        title="Documents"
        subtitle={
          schoolScoped
            ? "Google Docs generated from your school's submissions."
            : "Google Docs generated from your organization's submissions."
        }
        actions={
          <>
            {/* Bulk generation (docs/plans/document-naming.md §14). Only on the
                Pending tab: it acts on pending rows, so offering it while looking
                at Completed would generate documents the operator cannot see.
                Disabled when there is nothing to generate, so the button never
                looks live and then does nothing. */}
            {tab === "pending" && (
              <button
                className="secondary-button"
                onClick={() => void generateAll()}
                disabled={bulk !== null || generatableRows.length === 0}
                title={
                  generatableRows.length === 0
                    ? "No pending documents to generate"
                    : `Generate ${generatableRows.length} pending document${
                        generatableRows.length === 1 ? "" : "s"
                      }, one at a time`
                }
              >
                <FileText size={14} />
                {bulk ? `Generating ${bulk.done} of ${bulk.total}…` : "Generate all"}
              </button>
            )}
            {/* Print All — the Completed tab's documents on one printable sheet,
                so the browser's print dialog can send them to a printer or save
                them as a PDF in a single job. Only on Completed: a Pending row
                has no document yet, and the button would print a shorter list
                than the tab implies. Disabled when there is nothing to print. */}
            {tab === "completed" && (
              <button
                className="secondary-button"
                onClick={() => setPrintOpen(true)}
                disabled={printableRows.length === 0}
                title={
                  printableRows.length === 0
                    ? "No completed documents to print"
                    : `Print all ${printableRows.length} completed document${
                        printableRows.length === 1 ? "" : "s"
                      }`
                }
              >
                <Printer size={14} />
                Print All
              </button>
            )}
            <button className="primary-button" onClick={load} disabled={bulk !== null}>
              <RefreshCw size={14} />
              Refresh
            </button>
          </>
        }
      />

      {bulkError && (
        <div className="alert-error" role="alert" style={{ marginBottom: 14 }}>
          {bulkError}
        </div>
      )}

      <div className="card">
        <div className="card-head" style={{ flexDirection: "column", alignItems: "flex-start", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", width: "100%", gap: 12 }}>
            <h3>Documents</h3>
            <span className="sub" style={{ marginLeft: "auto" }}>
              {visibleRows.length} result{visibleRows.length !== 1 ? "s" : ""}
            </span>
          </div>
          <div className="tabs" role="tablist" aria-label="Document status">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "pending"}
              className={`tab ${tab === "pending" ? "active" : ""}`}
              onClick={() => setTab("pending")}
            >
              Pending ({pendingRows.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "completed"}
              className={`tab ${tab === "completed" ? "active" : ""}`}
              onClick={() => setTab("completed")}
            >
              Completed ({completedRows.length})
            </button>
          </div>
        </div>

        {loading ? (
          <div className="loading-state">
            <div className="spinner" /> Loading...
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="empty-state">
            {rows.length === 0
              ? "No generated documents yet."
              : tab === "pending"
                ? "Nothing pending — every document has been generated."
                : "No completed documents yet."}
          </div>
        ) : (
          <div className="grid-wrap">
            <table className="grid" style={{ width: "100%", minWidth: 900, borderCollapse: "collapse" }}>
              <thead>
                <tr>
                  <th style={{ width: 170 }}>Date</th>
                  <th>Student Name</th>
                  <th>School Name</th>
                  <th>Course Title</th>
                  <th>Phase I Result</th>
                  <th>Submission</th>
                  <th>Folder</th>
                  <th>Document</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((d) => {
                  const b = docStatusBadge(d.status);
                  const docId = d.document_id;
                  return (
                    <tr
                      key={d.id}
                      className={selected?.id === d.id ? "grid-row selected" : "grid-row"}
                      onClick={() => openPanel(d)}
                    >
                      <td className="cell-mono" data-label="Date">{formatDate(d.created_at)}</td>
                      <td className="cell-strong" data-label="Student Name">
                        {d.student_name || "Unnamed submission"}
                      </td>
                      <td data-label="School Name">{d.school_name ?? "—"}</td>
                      <td data-label="Course Title">{d.course_title ?? "—"}</td>
                      <td data-label="Phase I Result">{d.phase1_result ?? "—"}</td>
                      <td data-label="Submission">
                        {/* The way back to the submission this document came
                            from — the row's own public id is the label, so the
                            table reads as a list of submissions, not of ids. */}
                        <a
                          className="link-name"
                          href={submissionHref(d.public_id)}
                          onClick={(e) => e.stopPropagation()}
                          title={`Open submission ${d.public_id}`}
                        >
                          {d.public_id}
                        </a>
                      </td>
                      <td data-label="Folder">
                        {/* The last path segment (the school), with the full
                            path in `title` — a column cannot hold
                            "WCPSS/Documents/Broughton High School", and the
                            school is the part a person scans for
                            (docs/plans/document-naming.md §4.2c). */}
                        {d.folder_path ? (
                          <span title={d.folder_path}>{d.folder_path.split("/").pop()}</span>
                        ) : (
                          <span className="cell-mono">—</span>
                        )}
                      </td>
                      <td data-label="Document">
                        {docId ? (
                          <>
                            <span style={{ display: "inline-flex", gap: 8, alignItems: "center" }}>
                              <a
                                className="link-name"
                                href={`https://docs.google.com/document/d/${docId}/edit`}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                              >
                                Open
                              </a>
                              <button
                                className="link-name"
                                style={{ background: "none", border: "none", cursor: "pointer", padding: 0 }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openPanel(d);
                                }}
                              >
                                View PDF
                              </button>
                            </span>
                            {/* The file's real name (docs/plans/document-naming.md
                                §4.2c). Muted second line so the actions stay the
                                first thing read. */}
                            {d.file_name && (
                              <div className="doc-file-name" style={{ marginLeft: 0 }} title={d.file_name}>
                                {d.file_name}
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="cell-mono">—</span>
                        )}
                      </td>
                      <td data-label="Status">
                        <span className={`badge ${b.cls}`}>{b.label}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Right slide-out document detail panel */}
      {selected && (
        <div className="drawer-overlay open" onClick={closePanel}>
          <div className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <h2>Document Details</h2>
              <button className="icon-button close" onClick={closePanel}>
                <X size={18} />
              </button>
            </div>

            <div className="drawer-body">
              <div className="field-list" style={{ gridTemplateColumns: "1fr", gap: "10px 0" }}>
                <div className="field">
                  <span className="f-label">Submission ID</span>
                  <a className="link-name cell-mono" href={submissionHref(selected.public_id)}>
                    {selected.public_id}
                  </a>
                </div>
                {/* Where it is saved (docs/plans/document-naming.md §4.2d). This
                    is the "I need to tell someone where it is" surface, so it is
                    the one that must be complete — full path, plus Copy. */}
                <div className="field">
                  <span className="f-label">Folder</span>
                  {selected.folder_path ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className="cell-mono" style={{ wordBreak: "break-all" }}>
                        {selected.folder_path}
                      </span>
                      <CopyPathButton value={selected.folder_path} label="Copy folder path" />
                    </span>
                  ) : (
                    <span className="muted-note" style={{ marginLeft: 0 }}>
                      Not recorded — open the document to see it
                    </span>
                  )}
                </div>
                <div className="field">
                  <span className="f-label">File name</span>
                  {selected.file_name ? (
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span className="cell-mono" style={{ wordBreak: "break-all" }}>
                        {selected.file_name}
                      </span>
                      <CopyPathButton value={selected.file_name} label="Copy file name" />
                    </span>
                  ) : (
                    <span className="muted-note" style={{ marginLeft: 0 }}>
                      Not recorded — open the document to see it
                    </span>
                  )}
                </div>
                <div className="field">
                  <span className="f-label">Student Name</span>
                  <span>{selected.student_name || "Unnamed submission"}</span>
                </div>
                <div className="field">
                  <span className="f-label">School Name</span>
                  <span>{selected.school_name ?? "—"}</span>
                </div>
                <div className="field">
                  <span className="f-label">Course Title</span>
                  <span>{selected.course_title ?? "—"}</span>
                </div>
                <div className="field">
                  <span className="f-label">Phase I Result</span>
                  <span>{selected.phase1_result ?? "—"}</span>
                </div>
                <div className="field">
                  <span className="f-label">Generated</span>
                  <span>{formatDate(selected.created_at)}</span>
                </div>
                <div className="field">
                  <span className="f-label">Status</span>
                  <span className={`badge ${docStatusBadge(selected.status).cls}`}>
                    {docStatusBadge(selected.status).label}
                  </span>
                </div>
                {selected.document_id ? (
                  <div className="field">
                    <span className="f-label">Document</span>
                    <a
                      className="link-name"
                      href={`https://docs.google.com/document/d/${selected.document_id}/edit`}
                      target="_blank"
                      rel="noopener noreferrer"
                      // .link-name is a plain inline link used in a dozen places, so
                      // the icon alignment lives here rather than in the shared rule.
                      style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                    >
                      <ExternalLink size={15} />
                      <span>Open in Google Docs</span>
                    </a>
                  </div>
                ) : null}
                {selected.error ? (
                  <div className="field">
                    <span className="f-label">Error</span>
                    <span style={{ color: "var(--danger, #ba3040)" }}>{selected.error}</span>
                  </div>
                ) : null}
              </div>

              {selected.status === "Completed" && selected.document_id && (
                <div className="pdf-drawer-section">
                  <div className="pdf-drawer-heading">Preview</div>
                  <PdfViewer documentRowId={selected.id} refreshKey={pdfRefreshKey} />
                </div>
              )}

              {panelError && (
                <div
                  style={{
                    background: "rgb(255,232,234)",
                    color: "rgb(186,48,64)",
                    padding: "10px 12px",
                    borderRadius: "var(--radius)",
                    fontSize: "0.8125rem",
                    marginTop: 14,
                  }}
                >
                  {panelError}
                </div>
              )}
            </div>

            <div className="drawer-foot">
              <span className="file-note" style={{ marginTop: 0 }}>
                Regenerate re-reads the submission&apos;s current values.
              </span>
              <div className="spacer" />
              <button className="secondary-button" onClick={closePanel}>
                Close
              </button>
              <button
                className="primary-button"
                onClick={handleRegenerate}
                disabled={regenerating || selected.status === "Pending"}
              >
                {regenerating ? "Regenerating..." : "Regenerate"}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Print All — the Completed tab's documents on one printable sheet. */}
      {printOpen && (
        <PrintAllSheet documents={printableRows} onClose={() => setPrintOpen(false)} />
      )}
    </div>
  );
}

function formatDate(v: string): string {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return v;
  return d.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}
