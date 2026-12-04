import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Printer, X } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { documentPackets, type DocumentPacket } from "../lib/documents";
import type { DocumentRow } from "../types";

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
        // ★ The PDF BYTES, not the endpoint URL. An <iframe> pointed at the
        // endpoint renders Chrome's built-in PDF viewer, and that viewer is a
        // plugin: printing the page prints the viewer's own chrome, not the
        // document. An object URL of the same bytes is rendered as a document
        // frame, which the print dialog prints as the page.
        api
          .getDocumentPdf(doc.id)
          .then((blob) => {
            if (cancelled) return null;
            const url = URL.createObjectURL(blob);
            urlsRef.current.push(url);
            setPages((prev) => ({ ...prev, [doc.id]: { url, error: null } }));
            setLoaded((n) => n + 1);
            return url;
          })
          .catch((err: unknown) => {
            if (cancelled) return;
            setPages((prev) => ({
              ...prev,
              [doc.id]: {
                url: null,
                error:
                  err instanceof ApiError ? err.message : "This document could not be loaded for printing.",
              },
            }));
            setLoaded((n) => n + 1);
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
}) {
  return (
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
            <figcaption>
              {doc.course_title || "Untitled"}
              {(doc.report_status ?? doc.phase1_result) && ` — ${doc.report_status ?? doc.phase1_result}`}
            </figcaption>
            {page?.url ? (
              <iframe src={page.url} title={`${doc.course_title || "Document"} for ${packet.studentName}`} />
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
