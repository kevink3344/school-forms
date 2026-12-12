import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useBodyScrollLock } from "../lib/useBodyScrollLock";
import { GenerateDocumentsCard } from "./GenerateDocumentsCard";
import { PdfViewerDrawer } from "./PdfViewer";
import { documentSummary } from "../lib/documents";
import type { DocumentRow, SubmissionDetail } from "../types";
import type { DocumentCapability } from "../lib/settings";

// -----------------------------------------------------------------------------
// Documents drawer — the Generate Document panel, opened from a grid row.
//
// The dashboard and the staff queue used to offer only "Review", which left the
// page for the submission detail view just to look at (or add) a document. This
// drawer puts the SAME panel — GenerateDocumentsCard, unchanged — beside the
// grid, so a staff member can read and generate documents without losing their
// place in the filtered list.
//
// It re-reads the submission when it opens rather than taking the grid's row:
// the row carries no documents, and the drawer needs the server's verdict on
// `documents_enabled`, the viewer's capabilities and the save folder — the same
// three things the detail page renders from, so the two cannot disagree.
//
// Rendered through a portal on <body>, like the grid's own popovers: the grid
// lives inside a scrolling container, and a fixed overlay nested in one is
// clipped by it.
// -----------------------------------------------------------------------------

interface DocumentsDrawerProps {
  /** The submission to show, or null when the drawer is closed. */
  publicId: string | null;
  onClose: () => void;
}

export function DocumentsDrawer({ publicId, onClose }: DocumentsDrawerProps) {
  useBodyScrollLock(!!publicId);

  const [detail, setDetail] = useState<SubmissionDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // The document open in the PDF preview.
  const [previewDoc, setPreviewDoc] = useState<DocumentRow | null>(null);

  useEffect(() => {
    if (!publicId) {
      setDetail(null);
      setError("");
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    api
      .getSubmission(publicId)
      .then((d) => {
        if (!cancelled) setDetail(d);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load this submission");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [publicId]);

  // While a document row is still Pending, poll quietly so the drawer advances to
  // the final state (Completed / Failed) on its own.
  //
  // ★ Without this the drawer showed "Generating…" forever. The detail page has
  // the same poll, but the drawer is opened from the GRID, not from that page —
  // and the card only re-reads once, when the generate call returns. Generation
  // is fire-and-forget, so that single read always sees `Pending` and nothing
  // ever read it again. Same interval and same reasoning as
  // StaffSubmissionDetail's poll: a transient error must not strand the spinner.
  const anyPendingDocument = detail?.documents?.some((d) => d.status === "Pending") ?? false;
  useEffect(() => {
    if (!publicId || !anyPendingDocument) return;
    const timer = window.setInterval(() => {
      api
        .getSubmission(publicId)
        .then(setDetail)
        .catch(() => {
          // Keep polling; the next tick may succeed.
        });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [publicId, anyPendingDocument]);

  // The card calls this after every write (add / generate / regenerate / edit /
  // remove). Re-reading the whole submission is what the detail page does, and it
  // keeps the folder path and capabilities in step with the rows.
  const refresh = useCallback(() => {
    if (!publicId) return;
    api
      .getSubmission(publicId)
      .then(setDetail)
      .catch(() => {
        // The rows already on screen stay; the next open re-reads.
      });
  }, [publicId]);

  useEffect(() => {
    if (!publicId) return;
    const onKey = (e: KeyboardEvent) => {
      // The PDF preview owns Esc while it is open.
      if (e.key === "Escape" && !previewDoc) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [publicId, onClose, previewDoc]);

  if (!publicId) return null;

  const documents = detail?.documents ?? [];
  const capabilities: DocumentCapability[] = detail?.document_capabilities ?? [];

  return createPortal(
    <>
      <div className="drawer-overlay open" onClick={onClose}>
        <div
          className="drawer drawer-documents"
          role="dialog"
          aria-modal="true"
          aria-labelledby="documents-drawer-title"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="drawer-head">
            <div className="drawer-head-text">
              <h2 id="documents-drawer-title">Documents</h2>
              <span className="drawer-sub">
                {detail ? detail.student_name || "Unnamed submission" : "Loading…"}
                {detail?.form_name ? ` · ${detail.form_name}` : ""}
              </span>
            </div>
            <button className="icon-button close" onClick={onClose} aria-label="Close">
              <X size={18} />
            </button>
          </div>

          <div className="drawer-body">
            {loading && !detail ? (
              <div className="loading-state">
                <div className="spinner" /> Loading documents…
              </div>
            ) : error ? (
              <div className="alert-error" role="alert">
                {error}
              </div>
            ) : detail && !detail.documents_enabled ? (
              <div className="muted-note" style={{ marginLeft: 0 }}>
                Documents are turned off for your role. Ask an administrator to enable them in
                Settings.
              </div>
            ) : detail ? (
              <>
                <GenerateDocumentsCard
                  submissionId={detail.id}
                  documents={documents}
                  capabilities={capabilities}
                  folderPath={detail.document_folder_path ?? null}
            options={detail.document_options}
            templates={detail.document_templates}
                  onChanged={refresh}
                  onViewPdf={setPreviewDoc}
                />
                {documents.length > 0 && (
                  <p className="documents-drawer-summary">
                    <FileText size={12} aria-hidden="true" />
                    {documentSummary(documents)}
                  </p>
                )}
              </>
            ) : null}
          </div>

          <div className="drawer-foot">
            <div className="spacer" />
            <button type="button" className="secondary-button" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      </div>

      {previewDoc && (
        <PdfViewerDrawer
          title="Document Preview"
          documentRowId={previewDoc.id}
          onClose={() => setPreviewDoc(null)}
        />
      )}
    </>,
    document.body
  );
}
