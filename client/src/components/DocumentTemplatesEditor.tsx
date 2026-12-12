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
          <input
            type="text"
            value={statusValues.join(", ")}
            placeholder="Met, Not Met"
            onChange={(e) => {
              const next = e.target.value
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);
              patchOption("report_status", {
                options: next,
                // Keep the default valid; a stale default would be refused on save.
                default: next.includes(statusOption?.default ?? "") ? statusOption?.default : next[0],
              });
            }}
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

      {templates.map((t, i) => (
        <div className="doc-setup-template" key={i}>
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
            <span>Statuses</span>
            <select
              multiple
              value={t.statuses}
              onChange={(e) =>
                patchTemplate(i, {
                  statuses: [...e.target.selectedOptions].map((o) => o.value),
                })
              }
              style={{ minHeight: 34 }}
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
      ))}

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
