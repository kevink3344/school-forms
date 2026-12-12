import { useEffect, useRef, useState } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { api, ApiError } from "../lib/api";

// -----------------------------------------------------------------------------
// Document name panel for the form designer
// (docs/plans/document-naming.md §5.3).
//
// The admin composes a token template; the chips insert tokens at the caret so
// nobody has to remember the brace syntax, and the PREVIEW is rendered
// server-side by the same function the generator uses — a client-side
// reimplementation would be a second source of the naming rule, and the first
// thing to disagree.
//
// ★ The preview is the feature. A template the admin cannot see the output of is
// a template that will produce `Amy Anderson--` in production.
// -----------------------------------------------------------------------------

const TOKENS = [
  "Student Name",
  // The two halves, for forms that ask for them separately (the Gov School form
  // has First Name / Last Name and no combined field).
  "First Name",
  "Last Name",
  "Status",
  "Course Title",
  "Date",
  "Generated",
  "School",
  "Submission ID",
  "Form",
  "Year",
] as const;

interface DocumentNamePanelProps {
  formId: number;
  /** The saved template, or null for the built-in name. */
  template: string | null;
  /** The unsaved value from the designer's form state. */
  value: string;
  onChange: (next: string) => void;
}

interface Preview {
  file_name: string;
  folder_path: string | null;
  unknown_tokens: string[];
  using_sample: boolean;
  sample: { submission_id: string; student_name: string; school_name: string } | null;
}

export function DocumentNamePanel({ formId, template, value, onChange }: DocumentNamePanelProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");

  // Debounced preview — the same pattern the Drive Folder ID validator uses, so
  // typing a template does not fire a request per keystroke.
  useEffect(() => {
    let cancelled = false;
    const timer = window.setTimeout(() => {
      api
        .previewDocumentName(formId, value.trim() || null)
        .then((p) => {
          if (!cancelled) {
            setPreview(p);
            setError("");
          }
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not preview");
        });
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [formId, value]);

  /** Insert a token at the caret, keeping the cursor after it. */
  const insertToken = (token: string) => {
    const el = inputRef.current;
    const snippet = `{${token}}`;
    if (!el) {
      onChange(value + snippet);
      return;
    }
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    const next = value.slice(0, start) + snippet + value.slice(end);
    onChange(next);
    // Restore focus and put the caret after the inserted token.
    window.requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + snippet.length, start + snippet.length);
    });
  };

  return (
    <div className="filter-group" style={{ minWidth: 0 }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8 }}>
        Document name
        {template !== null && template !== undefined && (
          <button
            type="button"
            className="doc-copy-btn"
            title="Clear the template and use the built-in name"
            onClick={() => onChange("")}
          >
            <RotateCcw size={11} aria-hidden="true" />
            Reset to default
          </button>
        )}
      </label>

      <div className="doc-token-chips">
        {TOKENS.map((t) => (
          <button
            key={t}
            type="button"
            className="doc-token-chip"
            onClick={() => insertToken(t)}
            title={`Insert {${t}}`}
          >
            {`{${t}}`}
          </button>
        ))}
      </div>

      <input
        ref={inputRef}
        type="text"
        value={value}
        maxLength={300}
        placeholder="Leave blank for the built-in name"
        onChange={(e) => onChange(e.target.value)}
      />

      {error ? (
        <div className="muted-note" style={{ marginLeft: 0, marginTop: 4, color: "var(--danger, #b93040)" }}>
          {error}
        </div>
      ) : preview ? (
        <div className="doc-name-preview">
          <div>
            <span className="doc-name-preview-label">Preview</span>{" "}
            <code>{preview.file_name || "—"}</code>
          </div>
          {/* Say WHICH data the preview used — a preview that does not name its
              sample is a preview the admin will misread. */}
          <div className="doc-name-preview-sample">
            {preview.using_sample && preview.sample
              ? `using ${preview.sample.submission_id} (${preview.sample.student_name})`
              : "using placeholder values — this form has no submissions yet"}
          </div>
          {preview.folder_path && (
            <div className="doc-name-preview-sample">Saved in: {preview.folder_path}</div>
          )}
          {preview.unknown_tokens.length > 0 && (
            <div className="doc-name-preview-warn">
              <AlertTriangle size={12} aria-hidden="true" />
              {preview.unknown_tokens.map((t) => `{${t}}`).join(", ")}{" "}
              {preview.unknown_tokens.length === 1 ? "is" : "are"} not a token and will be written
              literally.
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
