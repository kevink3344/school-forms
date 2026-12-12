import { useEffect, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { api, ApiError } from "../lib/api";

// ---------------------------------------------------------------------------
// Inline PDF preview for a generated Google Doc.
//
// The doc is owned by the app's OAuth Drive account, so the only way a normal
// staff/admin account can view it is through the scoped /api/documents/:id/pdf
// endpoint (which streams a PDF export).
//
// ★ Rendered with pdf.js onto canvases, NOT in an <iframe>. Chrome's built-in
// viewer needs to inject its embedder as a plugin object inside the frame, and
// in some environments that embedder loads but paints nothing — a blank grey
// panel while "Open in new window" works, because a top-level PDF is not
// embedded. Rendering the bytes ourselves removes that dependency entirely and
// behaves the same in every browser.
//
// This is the same pdf.js setup PrintAllSheet uses, including
// `isEvalSupported: false`: the app's CSP has no 'unsafe-eval', so pdf.js's
// compiled font/colour functions would throw and fail the whole document.
// ---------------------------------------------------------------------------

interface PdfViewerProps {
  /** The DB row id of the document (used to call /api/documents/:id/pdf). */
  documentRowId: number | null;
  /** Bump this to force a re-fetch (e.g. after a regenerate). */
  refreshKey?: number;
}

export function PdfViewer({ documentRowId, refreshKey = 0 }: PdfViewerProps) {
  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [pageCount, setPageCount] = useState(0);
  const stageRef = useRef<HTMLDivElement | null>(null);

  // The "Open in new window" link still points at the endpoint: a top-level PDF
  // is the browser's own viewer, which is the right tool for printing/saving.
  useEffect(() => {
    if (!documentRowId) {
      setPdfUrl(null);
      setPageCount(0);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    setPdfUrl(null);
    setPageCount(0);
    api
      .getDocumentPdfSrc(documentRowId)
      .then((u) => {
        if (!cancelled) setPdfUrl(u);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load PDF");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [documentRowId, refreshKey]);

  // Draw every page into the stage. The PDF is fetched WITH the auth header
  // (pdf.js cannot send one), then handed to pdf.js as bytes.
  useEffect(() => {
    if (!pdfUrl || !documentRowId) return;
    const stage = stageRef.current;
    if (!stage) return;
    let cancelled = false;
    const task = pdfjsLib.GlobalWorkerOptions;
    task.workerSrc = pdfWorkerUrl;

    (async () => {
      try {
        const res = await fetch(pdfUrl);
        if (!res.ok) throw new Error(`Could not load the document (HTTP ${res.status}).`);
        const bytes = new Uint8Array(await res.arrayBuffer());
        const pdf = await pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise;
        if (cancelled) return;
        setPageCount(pdf.numPages);
        stage.replaceChildren();
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = await pdf.getPage(n);
          if (cancelled) return;
          // Render at the container's width so text stays crisp, capped so a
          // very wide drawer does not allocate an enormous canvas.
          const base = page.getViewport({ scale: 1 });
          const target = Math.min(stage.clientWidth || 720, 1000);
          const viewport = page.getViewport({ scale: target / base.width });
          const canvas = document.createElement("canvas");
          canvas.className = "pdf-page-canvas";
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const ctx = canvas.getContext("2d");
          if (!ctx) throw new Error("This browser cannot render PDF pages.");
          // PDFs are transparent where they have no ink; without this the page
          // renders as white-on-transparent and looks blank on a dark backdrop.
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport }).promise;
          if (cancelled) return;
          stage.appendChild(canvas);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error && err.message
              ? err.message
              : "Could not render this document."
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfUrl, documentRowId, refreshKey]);

  if (!documentRowId) {
    return (
      <div className="pdf-viewer-placeholder">
        This document doesn&apos;t have a PDF yet. It may still be generating.
      </div>
    );
  }

  return (
    <div className="pdf-viewer">
      {pdfUrl && (
        <div className="pdf-toolbar">
          <span className="muted-note" style={{ marginLeft: 0 }}>
            {pageCount > 0 ? `${pageCount} page${pageCount === 1 ? "" : "s"}` : ""}
          </span>
          <a
            className="pdf-toolbar-link"
            href={pdfUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open PDF in a new window"
          >
            <ExternalLink size={14} aria-hidden="true" />
            <span>Open in new window</span>
          </a>
        </div>
      )}
      <div className="pdf-stage" ref={stageRef}>
        {loading && (
          <div className="pdf-loading">
            <div className="spinner" /> Loading PDF...
          </div>
        )}
        {error && <div className="pdf-error">{error}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Slide-in drawer wrapper. Renders the overlay + drawer with a header and the
// PdfViewer inside. Used standalone from the submission detail page; the
// Documents list page embeds the PdfViewer in its own existing drawer instead.
// ---------------------------------------------------------------------------
interface PdfViewerDrawerProps {
  title?: string;
  documentRowId: number | null;
  refreshKey?: number;
  onClose: () => void;
}

export function PdfViewerDrawer({
  title = "Document Preview",
  documentRowId,
  refreshKey = 0,
  onClose,
}: PdfViewerDrawerProps) {
  return (
    <div className="drawer-overlay open" onClick={onClose}>
      <div className="drawer drawer-pdf" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <h2>{title}</h2>
          <button className="icon-button close" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        <div className="drawer-body drawer-body-pdf">
          <PdfViewer documentRowId={documentRowId} refreshKey={refreshKey} />
        </div>
        <div className="drawer-foot">
          <div className="spacer" />
          <button className="secondary-button" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
