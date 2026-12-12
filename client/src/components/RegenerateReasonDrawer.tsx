import { useEffect, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import { useBodyScrollLock } from "../lib/useBodyScrollLock";
import type { DocumentRow } from "../types";

// -----------------------------------------------------------------------------
// "Why are you regenerating this document?" (docs/plans/regenerate-reason.md)
//
// Regenerating replaces a letter a family may already hold — a student appealed
// and won, a name was corrected — so it is not a one-click act. This drawer is
// both the explanation and the confirmation: there is no separate "are you sure?"
// because the reason IS the deliberate step.
//
// ★ The drawer is a convenience, never the gate. The server refuses a regenerate
// with no reason (400), so a hand-crafted request cannot skip this.
//
// The row's file name is shown because that is the evidence being replaced;
// naming it makes the act concrete rather than abstract.
// -----------------------------------------------------------------------------

/** Matches the server's rule (schemas.ts `regenerateDocumentSchema`). */
const MIN_REASON = 5;
const MAX_REASON = 500;

interface Props {
  doc: DocumentRow;
  onCancel: () => void;
  /** Called with a valid reason; the caller performs the regenerate. */
  onConfirm: (reason: string) => void;
}

export function RegenerateReasonDrawer({ doc, onCancel, onConfirm }: Props) {
  useBodyScrollLock(true);
  const [reason, setReason] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onCancel]);

  const trimmed = reason.trim();
  const tooShort = trimmed.length < MIN_REASON;
  const label = doc.course_title || "this document";

  return (
    <div className="drawer-overlay open" onClick={onCancel}>
      <div
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="regen-reason-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-head">
          <h2 id="regen-reason-title">Regenerate document</h2>
          <button className="icon-button close" onClick={onCancel} aria-label="Close">
            <X size={18} />
          </button>
        </div>

        <div className="drawer-body">
          <div className="alert-info" role="note" style={{ marginBottom: 14 }}>
            <strong>This replaces a document that may already have been sent.</strong>{" "}
            The current letter is kept in Drive, but the row will point at the new one.
          </div>

          <p style={{ marginTop: 0, marginBottom: 6, fontSize: "0.875rem" }}>
            <strong>{label}</strong>
            {doc.file_name && (
              <span className="muted-note" style={{ display: "block", marginLeft: 0 }}>
                Currently: {doc.file_name}
              </span>
            )}
          </p>

          <label style={{ display: "block", marginTop: 14 }}>
            <span
              className="muted-note"
              style={{ display: "block", marginLeft: 0, marginBottom: 4 }}
            >
              Please enter the reason for regenerating this document below
            </span>
            <textarea
              ref={textareaRef}
              value={reason}
              rows={4}
              maxLength={MAX_REASON}
              aria-label="Reason for regenerating this document"
              aria-invalid={tooShort && trimmed.length > 0 ? true : undefined}
              placeholder="e.g. Student appealed and the committee reversed the decision"
              onChange={(e) => setReason(e.target.value)}
              style={{ width: "100%" }}
            />
          </label>
          <div
            className="muted-note"
            style={{ marginLeft: 0, marginTop: 4, display: "flex", gap: 8 }}
          >
            <span>
              {tooShort
                ? `At least ${MIN_REASON} characters — this is recorded with your name.`
                : "Recorded with your name in this document's history."}
            </span>
            <span style={{ marginLeft: "auto" }}>
              {trimmed.length}/{MAX_REASON}
            </span>
          </div>
        </div>

        <div className="drawer-foot">
          <span className="muted-note" style={{ marginLeft: 0, display: "flex", gap: 6 }}>
            <AlertTriangle size={13} aria-hidden="true" />
            Regenerating cannot be undone from here.
          </span>
          <div className="spacer" />
          <button className="secondary-button" onClick={onCancel}>
            Cancel
          </button>
          <button
            className="primary-button"
            disabled={tooShort}
            title={tooShort ? `Enter at least ${MIN_REASON} characters` : "Regenerate this document"}
            onClick={() => onConfirm(trimmed)}
          >
            Regenerate
          </button>
        </div>
      </div>
    </div>
  );
}
