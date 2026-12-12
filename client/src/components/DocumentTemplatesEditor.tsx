import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import type { DocOption, FormDocumentTemplate } from "../types";

// -----------------------------------------------------------------------------
// Document setup for ONE form (docs/plans/per-form-document-options.md,
// docs/plans/document-variants.md).
//
// Two things live here because they are read together:
//
//   - the TEMPLATES this form can generate from, each claiming one or more
//     Status values (Gov School: Selected / Not Selected);
//   - the OPTIONS the Generate Document panel asks for, which is also where the
//     Status values come from — so the template rows and the Status list cannot
//     drift apart.
//
// Kept out of AdminFormDesigner.tsx so that file does not grow another few
// hundred lines. Purely presentational: the designer owns the state and saves it
// with the rest of the form.
// -----------------------------------------------------------------------------

export interface TemplateDraft {
  label: string;
  template_id: string;
  statuses: string[];
}

interface Props {
  options: DocOption[];
  templates: TemplateDraft[];
  onOptionsChange: (next: DocOption[]) => void;
  onTemplatesChange: (next: TemplateDraft[]) => void;
}

/** The saved server rows → the editable draft shape. */
export function toTemplateDrafts(rows: FormDocumentTemplate[]): TemplateDraft[] {
  return rows.map((r) => ({ label: r.label, template_id: r.template_id, statuses: r.statuses }));
}

export function DocumentTemplatesEditor({
  options,
  templates,
  onOptionsChange,
  onTemplatesChange,
}: Props) {
  const statusOption = options.find((o) => o.key === "report_status");
  const titleOption = options.find((o) => o.key === "course_title");
  const statusValues = statusOption?.options ?? [];

  // The raw text of the comma-separated Status field. See the note on the input:
  // deriving it from `statusValues` on every render makes a comma untypeable.
  const [statusText, setStatusText] = useState(statusValues.join(", "));
  // Re-sync when the stored values change from OUTSIDE this field — a form load,
  // or a template row that dropped a status. Compared on the parsed list, so
  // typing "Met," (which parses back to ["Met"]) does not clobber the text.
  const storedKey = statusValues.join("\u0000");
  useEffect(() => {
    setStatusText(statusValues.join(", "));
    // Deliberately keyed on the stored list only; `statusValues` is a new array
    // each render and would reset the field on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storedKey]);

  const patchOption = (key: DocOption["key"], patch: Partial<DocOption>) => {
    onOptionsChange(options.map((o) => (o.key === key ? { ...o, ...patch } : o)));
  };

  const patchTemplate = (index: number, patch: Partial<TemplateDraft>) => {
    onTemplatesChange(templates.map((t, i) => (i === index ? { ...t, ...patch } : t)));
  };

  // A status claimed by two templates is an admin mistake, not a preference —
  // resolution would silently pick the first and the other letter would never be
  // used (docs/plans/document-variants.md V7).
  const claimed = new Map<string, number>();
  for (const t of templates) {
    for (const s of t.statuses) claimed.set(s, (claimed.get(s) ?? 0) + 1);
  }
  const duplicates = [...claimed].filter(([, n]) => n > 1).map(([s]) => s);
  const unclaimed = statusValues.filter((s) => !claimed.has(s));

  return (
    <div className="doc-setup">
      <h4 className="doc-setup-title">Generate Document panel</h4>
      <p className="doc-setup-help">
        What staff fill in for each document, and the template label each value fills.
      </p>

      <div className="doc-setup-grid">
        <label className="doc-setup-field">
          <span>First column label</span>
          <input
            type="text"
            maxLength={40}
            value={titleOption?.label ?? ""}
            onChange={(e) => patchOption("course_title", { label: e.target.value })}
          />
        </label>
        <label className="doc-setup-field">
          <span>Fills template label</span>
          <input
            type="text"
            maxLength={60}
            value={titleOption?.doc_label ?? ""}
            onChange={(e) => patchOption("course_title", { doc_label: e.target.value })}
          />
        </label>
        <label className="doc-setup-field">
          <span>Status column label</span>
          <input
            type="text"
            maxLength={40}
            value={statusOption?.label ?? ""}
            onChange={(e) => patchOption("report_status", { label: e.target.value })}
          />
        </label>
        <label className="doc-setup-field">
          <span>Status values (comma separated)</span>
          {/* ★ Controlled by LOCAL text, not by `statusValues.join(", ")`.
              Re-deriving the value from the parsed list on every keystroke threw
              away the separator the moment it was typed — you could not enter a
              comma at all, because "Met," parses back to ["Met"] and re-renders
              as "Met". The raw string is kept here and parsed on change; the
              field only re-syncs from the stored values when they change from
              somewhere else (a form load, or a template row removing a status). */}
          <input
            type="text"
            value={statusText}
            placeholder="Met, Not Met"
            onChange={(e) => {
              const raw = e.target.value;
              setStatusText(raw);
              const next = raw
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
              patchOption("report_status", {
                options: next,
                // Keep the default valid; a stale default would be refused on save.
                default: next.includes(statusOption?.default ?? "") ? statusOption?.default : next[0],
              });
            }}
            onBlur={() => setStatusText(statusValues.join(", "))}
          />
        </label>
      </div>

      <h4 className="doc-setup-title" style={{ marginTop: 18 }}>
        Templates
      </h4>
      <p className="doc-setup-help">
        One row per letter. A row is used when the document&rsquo;s Status is one of the values it
        claims; otherwise the form&rsquo;s default template is used. Leave empty to use a single
        template.
      </p>

      {templates.map((t, i) => {
        // ★ The reason a save is refused, shown ON the row that causes it.
        // The server rejects a template with no statuses ("A template must claim
        // at least one status") and the designer's error banner sits at the very
        // top of a 6000px page — 500px above this editor — so a failed save
        // looked like nothing happened at all. A row that is filled in but claims
        // no status is the likeliest mistake: "+ Add template" creates exactly
        // that shape.
        const missingStatuses = t.label.trim() && t.template_id.trim() && t.statuses.length === 0;
        return (
          <div key={i}>
            <div className="doc-setup-template">
              <label className="doc-setup-field">
                <span>Label</span>
                <input
                  type="text"
                  maxLength={60}
                  placeholder="Selected"
                  value={t.label}
                  onChange={(e) => patchTemplate(i, { label: e.target.value })}
                />
              </label>
              <label className="doc-setup-field" style={{ flex: 2 }}>
                <span>Google Doc ID</span>
                <input
                  type="text"
                  maxLength={255}
                  placeholder="1oklPOrirpRDkk2-…"
                  value={t.template_id}
                  onChange={(e) => patchTemplate(i, { template_id: e.target.value })}
                />
              </label>
              <label className="doc-setup-field">
                <span>
                  Statuses{" "}
                  {missingStatuses && (
                    <span style={{ color: "var(--danger, #b93040)", fontWeight: 700 }}>*</span>
                  )}
                </span>
                <select
                  multiple
                  aria-invalid={missingStatuses ? true : undefined}
                  title="Select at least one status (Ctrl/Cmd-click for more)"
                  value={t.statuses}
                  onChange={(e) =>
                    patchTemplate(i, {
                      statuses: [...e.target.selectedOptions].map((o) => o.value),
                    })
                  }
                  style={{
                    minHeight: 34,
                    ...(missingStatuses ? { borderColor: "var(--danger, #b93040)" } : {}),
                  }}
                >
                  {statusValues.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="icon-btn"
                aria-label={`Remove the ${t.label || "unnamed"} template`}
                title="Remove this template"
                onClick={() => onTemplatesChange(templates.filter((_, j) => j !== i))}
              >
                <Trash2 size={14} />
              </button>
            </div>
            {missingStatuses && (
              <div className="doc-setup-row-error" role="alert">
                Choose at least one status for &ldquo;{t.label}&rdquo; — a template with no status
                is never used, and the form cannot be saved while it has one.
              </div>
            )}
          </div>
        );
      })}

      <button
        type="button"
        className="secondary-button"
        onClick={() =>
          onTemplatesChange([...templates, { label: "", template_id: "", statuses: [] }])
        }
      >
        <Plus size={14} />
        Add template
      </button>

      {duplicates.length > 0 && (
        <div className="alert-error" role="alert" style={{ marginTop: 10 }}>
          {duplicates.join(", ")} {duplicates.length === 1 ? "is" : "are"} claimed by more than one
          template. Each status can only select one letter.
        </div>
      )}
      {unclaimed.length > 0 && templates.length > 0 && (
        <div className="muted-note" style={{ marginLeft: 0, marginTop: 8 }}>
          No template claims {unclaimed.join(", ")} — those documents will use the form&rsquo;s
          default template.
        </div>
      )}
    </div>
  );
}
