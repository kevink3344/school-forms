import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  FileText,
  ListChecks,
  Printer,
  RefreshCw,
  Square,
  X,
} from "lucide-react";
import { api, ApiError } from "../../lib/api";
import type { DocumentRow } from "../../types";
import { PageHead } from "../../components/layout";
import { PdfViewer } from "../../components/PdfViewer";
import { PrintAllSheet } from "../../components/PrintAllSheet";
import { CopyPathButton } from "../../components/CopyPathButton";
import { RegenerateReasonDrawer } from "../../components/RegenerateReasonDrawer";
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
  // Which form's documents to show. "" = all forms, the default: the page is
  // "every document in the organization" until the reader narrows it.
  //
  // ★ Applied BEFORE the tab split, so the tab counts describe the filtered
  // list. Filtering after would leave "Completed (39)" claiming rows the reader
  // can no longer see, and Print All would print a set the tabs disagree with.
  const [formFilter, setFormFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<DocumentRow | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const [panelError, setPanelError] = useState("");
  // Bulk generation (docs/plans/document-naming.md §14). `bulk` holds the live
  // progress so the button can say what it is doing; `bulkError` is kept apart
  // from `panelError` because a bulk run has no drawer open.
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const [bulkError, setBulkError] = useState("");
  // The confirmation shown before a bulk run starts, and the Status panel that
  // reports on the run in flight (and on the one that just finished).
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  // What the run has produced so far, keyed by document row id. The list is
  // polled while a run is in flight because each `generate` is fire-and-forget
  // server-side: a row goes Pending → Completed/Failed on the server, and the
  // only way the page learns that is to ask again.
  const [outcomes, setOutcomes] = useState<Record<number, BulkOutcome>>({});
  // Set when the operator stops the run, so the panel can say "cancelled" rather
  // than "finished". The row already in flight is NOT aborted server-side — it
  // finishes on its own — but no further rows are started.
  const [cancelled, setCancelled] = useState(false);
  // ★ The loop reads this ref, not `bulk`: `generateAll` closes over the state
  // from the render that started it, so a state read inside the loop would never
  // see the Stop click. A ref is the one value both the loop and the button share.
  const cancelRef = useRef(false);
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
  //
  // The form filter narrows the list FIRST, so everything below (tab counts,
  // Generate All, Print All) describes exactly what is on screen.
  const formFilteredRows = formFilter
    ? rows.filter((d) => String(d.form_id) === formFilter)
    : rows;
  // Every form that has at least one document, for the dropdown. Derived from
  // the rows rather than from the form list: a form with no documents would be
  // an option that always selects nothing.
  const formOptions = [...new Map(
    rows.map((d) => [d.form_id, d.form_title ?? `Form #${d.form_id}`])
  )].sort((a, b) => a[1].localeCompare(b[1]));

  const pendingRows = formFilteredRows.filter((d) => d.status !== "Completed");
  const completedRows = formFilteredRows.filter((d) => d.status === "Completed");
  const visibleRows = tab === "pending" ? pendingRows : completedRows;

  // Only rows that have NOT been attempted yet can be generated: a `Failed` row
  // has used up its one shot (docs/plans/google-doc.md §16.2 R11), and asking the
  // server for it would just collect a 403 per row.
  const generatableRows = pendingRows.filter((d) => !d.document_id && d.status === "Pending");
  // What Print All prints: every completed row that actually has a Drive file.
  // A Completed row without one has nothing to print, and including it would
  // put an empty page in the middle of the packet.
  const printableRows = completedRows.filter((d) => !!d.document_id);
  // The Status button only exists once there is a run to report on — before the
  // first one it would open an empty panel.
  const hasBulkReport = bulk !== null || Object.keys(outcomes).length > 0;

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
   *
   * ★ Cancellable. `cancelRef` is checked before each row, so Stop takes effect
   * after the row already in flight — that row cannot be aborted server-side, and
   * the panel says so rather than pretending it did not finish.
   */
  const generateAll = async () => {
    if (generatableRows.length === 0) return;
    const queue = generatableRows;
    cancelRef.current = false;
    setCancelled(false);
    setBulkError("");
    setOutcomes(Object.fromEntries(queue.map((r) => [r.id, { kind: "queued" as const }])));
    setBulk({ done: 0, total: queue.length });

    const failures: string[] = [];
    let started = 0;
    for (let i = 0; i < queue.length; i++) {
      if (cancelRef.current) break;
      const row = queue[i];
      try {
        await api.generateDocument(row.id);
        started++;
        // The POST answers as soon as the server has queued the work, so the row
        // is "running" from here — the poll decides how it ends.
        setOutcomes((prev) => ({ ...prev, [row.id]: { kind: "running" } }));
      } catch (err) {
        const message = err instanceof ApiError ? err.message : "failed";
        failures.push(
          `${row.public_id}${row.course_title ? ` (${row.course_title})` : ""}: ${message}`
        );
        setOutcomes((prev) => ({ ...prev, [row.id]: { kind: "failed", error: message } }));
      }
      setBulk({ done: i + 1, total: queue.length });
      // ★ A pause between rows. The server throttles its Google writes too, but
      // spacing the POSTs keeps a large run from piling generations up at once
      // and is what makes the progress count move at a readable pace. Skipped
      // after the last row and when the operator has asked to stop.
      if (i < queue.length - 1 && !cancelRef.current) {
        await new Promise((resolve) => window.setTimeout(resolve, BULK_ROW_GAP_MS));
      }
    }

    if (failures.length > 0) {
      setBulkError(
        `${failures.length} of ${queue.length} could not be started: ${failures.join("; ")}`
      );
    }
    // The list reloads either way; the poll below then follows the rows the
    // server is still working on to their final status.
    load();
    setBulk(null);
    if (cancelRef.current) setCancelled(true);
  };

  const stopBulk = () => {
    cancelRef.current = true;
  };

  // What the Status panel may still be waiting on: rows the server has accepted
  // but not yet finished. A row that errored on the POST is already settled.
  const bulkWaiting = Object.entries(outcomes).filter(([, o]) => o.kind === "running").length;
  // Poll only while a run is in flight or rows it started are still generating.
  const bulkPolling = bulk !== null || bulkWaiting > 0;

  /**
   * Follow the run to completion. Each tick re-reads the list and folds the
   * server's status into `outcomes`, so the panel and the row badges move
   * together. Stops itself when nothing is left running and no loop is active.
   */
  useEffect(() => {
    if (!bulkPolling) return;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const fresh = await api.listDocuments();
        if (cancelled) return;
        setRows(fresh);
        setOutcomes((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const [key, outcome] of Object.entries(prev)) {
            if (outcome.kind !== "running") continue;
            const match = fresh.find((d) => d.id === Number(key));
            if (!match) continue;
            if (match.status === "Completed") {
              next[Number(key)] = { kind: "completed" };
              changed = true;
            } else if (match.status === "Failed") {
              next[Number(key)] = { kind: "failed", error: match.error ?? "Generation failed" };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      } catch {
        // A failed poll is not a failed run — the next tick asks again.
      }
      // Re-armed from the tick rather than from a state dependency, so a slow
      // request can never stack two polls on top of each other.
      if (!cancelled) timer = window.setTimeout(tick, BULK_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [bulkPolling]);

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
  //
  // ★ The REASON is collected first (docs/plans/regenerate-reason.md). This page
  // has its own Regenerate button, so it needs the same gate as the submission
  // card — one rule, one drawer, rather than two paths that could drift.
  const [reasonFor, setReasonFor] = useState<DocumentRow | null>(null);

  const handleRegenerate = async (reason: string) => {
    if (!selected) return;
    setRegenerating(true);
    setPanelError("");
    try {
      const refreshed = await api.regenerateDocument(selected.id, reason);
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
                looks live and then does nothing. It opens a confirmation rather
                than starting: a run copies real files into Drive. */}
            {tab === "pending" && (
              <button
                className="secondary-button"
                onClick={() => setConfirmBulk(true)}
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
                Generate all
              </button>
            )}
            {/* Status — the run's progress and per-row outcome. Shown on both
                tabs, because a run started on Pending is still worth watching
                after the operator switches to Completed. */}
            {hasBulkReport && (
              <button
                className="secondary-button"
                onClick={() => setStatusOpen(true)}
                title="Show the progress and outcome of the bulk generation run"
              >
                <ListChecks size={14} />
                Status
                {bulkWaiting > 0 && (
                  <span className="bulk-badge" aria-label={`${bulkWaiting} still generating`}>
                    {bulkWaiting}
                  </span>
                )}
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
            {/* Form filter. Sits beside the result count so "39 results" always
                describes the list under the chosen form. Hidden when only one
                form has documents — a one-item dropdown is not a choice. */}
            {formOptions.length > 1 && (
              <label
                className="doc-form-filter"
                style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}
              >
                <span className="muted-note" style={{ marginLeft: 0 }}>
                  Form
                </span>
                <select
                  value={formFilter}
                  onChange={(e) => setFormFilter(e.target.value)}
                  aria-label="Filter documents by form"
                >
                  <option value="">All forms</option>
                  {formOptions.map(([id, title]) => (
                    <option key={id} value={String(id)}>
                      {title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <span
              className="sub"
              style={{ marginLeft: formOptions.length > 1 ? undefined : "auto" }}
            >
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
                onClick={() => setReasonFor(selected)}
                disabled={regenerating || selected.status === "Pending"}
              >
                {regenerating ? "Regenerating..." : "Regenerate"}
              </button>
            </div>
          </div>
        </div>
      )}
      {reasonFor && (
        <RegenerateReasonDrawer
          doc={reasonFor}
          onCancel={() => setReasonFor(null)}
          onConfirm={(reason) => {
            setReasonFor(null);
            void handleRegenerate(reason);
          }}
        />
      )}
      {/* Print All — the Completed tab's documents on one printable sheet. */}
      {printOpen && (
        <PrintAllSheet documents={printableRows} onClose={() => setPrintOpen(false)} />
      )}

      {/* Generate all — confirmation. A run copies real files into Drive, so it
          is never one click away, and the operator is told up front that it can
          be stopped. */}
      {confirmBulk && (
        <div className="modal-overlay open" onClick={() => setConfirmBulk(false)}>
          <div
            className="modal"
            style={{ width: "min(460px, 92vw)" }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="bulk-confirm-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <h2 id="bulk-confirm-title">Generate all documents?</h2>
              <button
                className="icon-button close"
                onClick={() => setConfirmBulk(false)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ margin: 0 }}>
                Are you sure? This will generate{" "}
                <strong>
                  {generatableRows.length} pending document
                  {generatableRows.length === 1 ? "" : "s"}
                </strong>{" "}
                one at a time. However, you can cancel at any time during the run.
              </p>
              <p className="bulk-modal-hint">
                Each document is copied from the form&apos;s template into the school&apos;s
                Drive folder. Documents that fail are listed in the Status panel and can be
                retried by an administrator.
              </p>
            </div>
            <div className="modal-foot">
              <div className="spacer" />
              <button className="secondary-button" onClick={() => setConfirmBulk(false)}>
                Cancel
              </button>
              <button
                className="primary-button"
                onClick={() => {
                  setConfirmBulk(false);
                  setStatusOpen(true);
                  void generateAll();
                }}
              >
                <FileText size={14} />
                Generate all
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Status — the run in flight, or the one that just finished. */}
      {statusOpen && (
        <div className="modal-overlay open" onClick={() => setStatusOpen(false)}>
          <div
            className="modal"
            style={{ width: "min(620px, 94vw)" }}
            role="dialog"
            aria-modal="true"
            aria-labelledby="bulk-status-title"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <h2 id="bulk-status-title">Bulk generation status</h2>
              <button
                className="icon-button close"
                onClick={() => setStatusOpen(false)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>
            <div className="modal-body">
              <BulkStatusSummary
                bulk={bulk}
                outcomes={outcomes}
                waiting={bulkWaiting}
                cancelled={cancelled}
              />
              <div className="bulk-status-list">
                {Object.entries(outcomes).map(([key, outcome]) => {
                  const row = rows.find((d) => d.id === Number(key));
                  return (
                    <div className="bulk-status-row" key={key}>
                      <BulkOutcomeIcon outcome={outcome} />
                      <div className="bulk-status-main">
                        <span className="bulk-status-label">
                          {row?.public_id ?? `#${key}`}
                          {row?.course_title ? ` · ${row.course_title}` : ""}
                        </span>
                        <span className="bulk-status-sub">
                          {row?.student_name || "Unnamed submission"}
                          {row?.school_name ? ` — ${row.school_name}` : ""}
                        </span>
                        {outcome.kind === "failed" && outcome.error && (
                          <span className="bulk-status-error">{outcome.error}</span>
                        )}
                      </div>
                      <span className="bulk-status-state">{BULK_OUTCOME_LABEL[outcome.kind]}</span>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="modal-foot">
              <span className="file-note" style={{ marginTop: 0 }}>
                {bulk !== null
                  ? "Documents are generated one at a time."
                  : bulkWaiting > 0
                    ? "Still generating — this panel updates on its own."
                    : "This run is finished."}
              </span>
              <div className="spacer" />
              <button className="secondary-button" onClick={() => setStatusOpen(false)}>
                Close
              </button>
              {bulk !== null && (
                <button className="secondary-button bulk-stop-button" onClick={stopBulk}>
                  <Square size={14} />
                  Stop
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// How often the run is polled, in ms. A generation copies a template and edits a
// Doc, so it takes seconds, not milliseconds — asking more often would only add
// load without making the panel any fresher.
const BULK_POLL_MS = 2000;

// Pause between rows in a bulk run, in ms. Each generation makes several Google
// WRITE calls, and Google's per-user write quota is per minute — firing a large
// group back-to-back trips "Quota group for write operations per minute per
// user exceeded". The server throttles and retries its own writes as well; this
// gap is the client half that keeps the queue itself from bursting.
const BULK_ROW_GAP_MS = 1500;

// One document row's place in the run. `running` is set when the server has
// accepted the row; the poll moves it to `completed` or `failed`.
type BulkOutcome =
  | { kind: "queued" }
  | { kind: "running" }
  | { kind: "completed" }
  | { kind: "failed"; error?: string };

const BULK_OUTCOME_LABEL: Record<BulkOutcome["kind"], string> = {
  queued: "Queued",
  running: "Generating…",
  completed: "Done",
  failed: "Failed",
};

function BulkOutcomeIcon({ outcome }: { outcome: BulkOutcome }) {
  switch (outcome.kind) {
    case "completed":
      return <CheckCircle2 size={16} className="bulk-icon bulk-icon-done" />;
    case "failed":
      return <AlertTriangle size={16} className="bulk-icon bulk-icon-failed" />;
    case "running":
      return <span className="spinner spinner-sm bulk-icon" />;
    default:
      return <span className="bulk-icon bulk-icon-queued" />;
  }
}

function BulkStatusSummary({
  bulk,
  outcomes,
  waiting,
  cancelled,
}: {
  bulk: { done: number; total: number } | null;
  outcomes: Record<number, BulkOutcome>;
  waiting: number;
  cancelled: boolean;
}) {
  const all = Object.values(outcomes);
  const completed = all.filter((o) => o.kind === "completed").length;
  const failed = all.filter((o) => o.kind === "failed").length;
  const done = completed + failed;
  const total = all.length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);

  let headline: string;
  if (bulk) {
    headline = cancelled
      ? `Stopped — ${bulk.done} of ${bulk.total} started`
      : `Generating ${bulk.done} of ${bulk.total}…`;
  } else if (waiting > 0) {
    headline = `${waiting} document${waiting === 1 ? "" : "s"} still generating…`;
  } else if (cancelled) {
    headline = `Stopped — ${completed} of ${total} generated`;
  } else {
    headline = `Finished — ${completed} of ${total} generated`;
  }

  return (
    <div className="bulk-status-summary">
      <div className="bulk-status-headline">
        {waiting > 0 && !bulk && <span className="spinner spinner-sm" />}
        <span>{headline}</span>
      </div>
      <div
        className="bulk-progress"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        aria-label="Documents generated"
      >
        <div className="bulk-progress-fill" style={{ width: `${pct}%` }} />
      </div>
      <div className="bulk-status-counts">
        <span>
          <CheckCircle2 size={13} /> {completed} done
        </span>
        <span className={failed > 0 ? "bulk-count-bad" : undefined}>
          <AlertTriangle size={13} /> {failed} failed
        </span>
        <span>{total - done} remaining</span>
      </div>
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
