import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Printer, X } from "lucide-react";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { api, ApiError } from "../lib/api";
import { documentPackets, type DocumentPacket } from "../lib/documents";
import type { DocumentRow } from "../types";

// pdf.js does its parsing off the main thread; without a worker it falls back to
// a fake one and renders slowly or not at all. Vite hands us the worker's URL.
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// -----------------------------------------------------------------------------
// Print All — every completed document, one printable packet per student.
//
// The documents are Google Docs owned by the app's Drive account, so the only
// way to see them here is the scoped /api/documents/:id/pdf export. Each export
// is fetched once and shown in an <iframe>, and the browser's own print dialog
// turns the set into one job — which is also what lets the operator choose
// "Save as PDF" instead of a printer.
//
// ★ The sheet is built in the page rather than in a popup. A popup opened from
// an async continuation is blocked by the popup blocker, and a blob: URL in a
// new tab is often refused outright. Everything the print dialog needs is
// already loaded by the time the button is enabled, so `window.print()` runs
// synchronously inside the click.
// -----------------------------------------------------------------------------

interface PrintAllSheetProps {
  /** The rows to print — the Completed tab's rows, all of them. */
  documents: DocumentRow[];
  onClose: () => void;
}

interface PageState {
  /** An object URL for the PDF bytes, once fetched. */
  url: string | null;
  /** The rendered document, once the bytes are drawn. */
  image: string | null;
  error: string | null;
}

export function PrintAllSheet({ documents, onClose }: PrintAllSheetProps) {
  const packets = documentPackets(documents);
  // One entry per document row, so a page that fails to load says so in place
  // rather than leaving a blank sheet in the middle of a student's packet.
  const [pages, setPages] = useState<Record<number, PageState>>({});
  const [loaded, setLoaded] = useState(0);
  const [printing, setPrinting] = useState(false);
  // The object URLs are revoked when the sheet unmounts, so the PDF bytes are
  // not held for the life of the page.
  const urlsRef = useRef<string[]>([]);

  const total = packets.reduce((n, p) => n + p.documents.length, 0);

  useEffect(() => {
    let cancelled = false;
    for (const packet of packets) {
      for (const doc of packet.documents) {
        // Fetch the PDF bytes and draw the FIRST page of each document.
        //
        // ★ Not an <iframe>. Chrome's PDF viewer is a plugin with its own
        // toolbar (zoom, page box, search), and that toolbar is part of the
        // frame — so it showed above every document in the sheet and printed
        // as part of the page. A canvas of the rendered page has no chrome at
        // all, and the sheet's own toolbar is the only one left on screen.
        api
          .getDocumentPdf(doc.id)
          .then(async (blob) => {
            if (cancelled) return;
            const url = URL.createObjectURL(blob);
            urlsRef.current.push(url);
            const image = await renderFirstPage(url);
            if (cancelled) return;
            setPages((prev) => ({ ...prev, [doc.id]: { url, image, error: null } }));
          })
          .catch((err: unknown) => {
            if (cancelled) return;
            setPages((prev) => ({
              ...prev,
              [doc.id]: {
                url: null,
                image: null,
                error:
                  err instanceof ApiError ? err.message : "This document could not be loaded for printing.",
              },
            }));
          })
          .finally(() => {
            if (!cancelled) setLoaded((n) => n + 1);
          });
      }
    }
    return () => {
      cancelled = true;
      for (const url of urlsRef.current) URL.revokeObjectURL(url);
      urlsRef.current = [];
    };
    // `packets` is derived from `documents`, which the caller holds still while
    // the sheet is open — keying on the rows keeps this from re-running.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !printing) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, printing]);

  const allLoaded = loaded >= total;

  const print = () => {
    if (!allLoaded || printing) return;
    setPrinting(true);
    // The sheet is already on screen and every frame has loaded, so this runs
    // inside the click and the browser treats it as a user-initiated print.
    window.print();
    setPrinting(false);
  };

  return createPortal(
    <div className="print-sheet-overlay" role="dialog" aria-modal="true" aria-labelledby="print-all-title">
      <div className="print-sheet-toolbar">
        <div className="print-sheet-toolbar-text">
          <h2 id="print-all-title">Print all documents</h2>
          <span>
            {packets.length} student{packets.length === 1 ? "" : "s"} · {total} document
            {total === 1 ? "" : "s"}
            {!allLoaded && ` · preparing ${loaded} of ${total}…`}
          </span>
        </div>
        <div className="spacer" />
        <button
          type="button"
          className="primary-button"
          onClick={print}
          disabled={!allLoaded || printing || total === 0}
          title={allLoaded ? "Open the print dialog" : "Waiting for the documents to finish loading"}
        >
          <Printer size={14} />
          {allLoaded ? "Print" : "Preparing…"}
        </button>
        <button type="button" className="secondary-button" onClick={onClose} disabled={printing}>
          <X size={14} />
          Close
        </button>
      </div>

      <div className="print-sheet-scroll">
        {total === 0 ? (
          <div className="empty-state">No completed documents to print.</div>
        ) : (
          packets.map((packet) => (
            <Packet key={packet.publicId} packet={packet} pages={pages} />
          ))
        )}
      </div>
    </div>,
    document.body
  );
}

function Packet({
  packet,
  pages,
}: {
  packet: DocumentPacket;
  pages: Record<number, PageState>;
}) {  return (
    <section className="print-packet">
      <header className="print-packet-head">
        <h3>{packet.studentName}</h3>
        <span>{packet.schoolName ?? "—"}</span>
        <span className="cell-mono">{packet.publicId}</span>
      </header>
      {packet.documents.map((doc) => {
        const page = pages[doc.id];
        return (
          <figure className="print-page" key={doc.id}>
            {page?.image ? (
              <PrintPageCanvas
                src={page.image}
                alt={`${doc.course_title || "Document"} for ${packet.studentName}`}
              />
            ) : page?.error ? (
              <div className="print-page-error">
                {page.error}
                {doc.file_name && ` (${doc.file_name})`}
              </div>
            ) : (
              <div className="print-page-loading">
                <span className="spinner spinner-sm" aria-hidden="true" /> Loading…
              </div>
            )}
          </figure>
        );
      })}
    </section>
  );
}

// The page is drawn at this width and scaled to fit its container, so the
// canvas stays crisp on screen and on paper without re-rendering on resize.
const PAGE_RENDER_WIDTH = 1240;

/**
 * Draw the FIRST page of a PDF to a data URL.
 *
 * The sheet shows one page per document, so only page 1 is rendered — that is
 * what the print sheet has always presented, and it keeps twenty documents from
 * costing twenty full-document renders.
 */
async function renderFirstPage(objectUrl: string): Promise<string> {
  // `isEvalSupported: false` keeps pdf.js from compiling its font/colour
  // functions with `new Function()`. The app's Content-Security-Policy has no
  // `'unsafe-eval'`, so that compile throws and the whole document fails to
  // load; the interpreted path renders the same page.
  const pdf = await pdfjsLib.getDocument({ url: objectUrl, isEvalSupported: false }).promise;
  const page = await pdf.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: PAGE_RENDER_WIDTH / base.width });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser cannot render the document for printing.");
  // PDFs are transparent where they have no ink; without this the page prints
  // as black-on-transparent and comes out unreadable.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas.toDataURL("image/png");
}

// The rendered page, scaled to the width of its figure. An <img> rather than a
// live <canvas> so it reflows with the sheet and prints at the paper's width.
function PrintPageCanvas({ src, alt }: { src: string; alt: string }) {
  return <img className="print-page-img" src={src} alt={alt} />;
}
