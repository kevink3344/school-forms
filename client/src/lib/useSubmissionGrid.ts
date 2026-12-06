import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api";
import type { ExportColumn, ExportPreview, FormField } from "../types";
import type { PickerColumn } from "../components/ColumnsPicker";
import {
  GRID_BASE_COLUMNS,
  GRID_PINNED_COLUMN,
  type CellEditApi,
} from "../components/SubmissionsGrid";
import { useCellEdit } from "./useCellEdit";
import { useColumnEdit, type ColumnEditApi } from "./useColumnEdit";

// ---------------------------------------------------------------------------
// Shared Submissions-grid behaviour: which columns the grid shows, the column
// picker's selection, and inline editing of staff-only fields.
//
// Extracted from AdminDashboard when the same grid was given to staff and School
// Contacts. Two pages now drive it, and the parts that must not diverge are
// exactly the ones here: which columns are available, how a selection is seeded
// and persisted, and how a cell edit is saved.
//
// One selection set covers every column, standard ones included — `checked`
// means "shown" for both, so there is no second flag to keep in step. Standard
// columns are why the default is worth two separate notes: absent from a saved
// config they default to shown, and the pinned first column is in the set but is
// never toggled.
//
// `formId` 0 means "no single form selected" (the "All forms" / "All reports"
// case). Then there are no field columns at all, and the picker lists only the
// standard ones — a choice there is remembered across every form, since it is
// not tied to any one of them.
// ---------------------------------------------------------------------------

// Keys that survive a reseed whatever form is loaded. The standard columns are
// not form data, so unlike a field key they can never be "missing" from the form
// the user just selected.
const STATIC_KEYS = new Set<string>([
  GRID_PINNED_COLUMN.key,
  ...GRID_BASE_COLUMNS.map((c) => c.key),
]);

// Standard columns are per form, so with "All forms" selected there is no form
// config to hold a choice. It is kept here instead, per user and per browser, so
// the standard columns stay as the user left them while they browse every form.
const ALL_FORMS_HIDDEN_KEY = "school-forms.grid.allFormsHiddenBase";

function readAllFormsHidden(): Set<string> {
  try {
    const raw = localStorage.getItem(ALL_FORMS_HIDDEN_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const base = new Set(GRID_BASE_COLUMNS.map((c) => c.key));
    return new Set(parsed.filter((k): k is string => typeof k === "string" && base.has(k)));
  } catch {
    return new Set();
  }
}

function writeAllFormsHidden(hidden: Set<string>) {
  try {
    localStorage.setItem(ALL_FORMS_HIDDEN_KEY, JSON.stringify([...hidden]));
  } catch {
    // Storage unavailable (private mode, quota). The choice still applies for
    // this session; it just will not be remembered.
  }
}

/**
 * Field definitions for one form, built from its export columns.
 *
 * The preview carries `type`/`options` on every column, so this is the only
 * source needed — GET /api/forms/:id is admin-only and staff need the grid too.
 * Shared by the single-form path and the per-form "All forms" path so a value
 * renders identically whichever one supplied it.
 */
export function fieldMetaFromColumns(
  columns: Pick<ExportColumn, "key" | "label" | "type" | "options" | "staff_only" | "roles">[],
  formId: number
): Map<number, FormField> {
  const meta = new Map<number, FormField>();
  for (const c of columns) {
    const m = /^field_(\d+)$/.exec(c.key);
    if (!m) continue;
    const id = Number(m[1]);
    meta.set(id, {
      id,
      form_id: formId,
      label: c.label,
      type: c.type ?? "text",
      options: c.options ?? null,
      required: false,
      staff_only: c.staff_only,
      roles: c.roles,
      sort_order: 0,
      placeholder: null,
    });
  }
  return meta;
}

export interface SubmissionGridOptions {
  /** The selected form, or 0 for "all forms". */
  formId: number;
  /**
   * Every form the "all forms" view can show. Only read when `formId` is 0: the
   * grid loads each one's values so a per-row-form column can render.
   */
  formIds?: number[];
  /** Status filter, forwarded to the preview so the values match the row list. */
  status?: string;
  /** Optional school filter. Ignored by the server for school-scoped roles. */
  schoolId?: number;
  /**
   * The page's search term, so the preview carries the same rows the list does.
   * Without it a searched grid would render values for rows it is no longer
   * showing, and the row count and the grid would disagree.
   */
  q?: string;
  /** The form field the search is narrowed to, or undefined for any field. */
  qFieldId?: number;
  /** Exact-answer filter: the field it applies to (`field_N`'s id). */
  answerFieldId?: number;
  /**
   * With "all forms": the exact-answer field id per form, so each row is matched
   * against its OWN form's Course Choice #1 column. A single `answerFieldId`
   * names one form's field and would drop every other form's rows.
   */
  answerFieldIdByForm?: Record<number, number>;
  /** Exact-answer filter: the answer a row must hold. */
  answerValue?: string;
}

export interface SubmissionGridState {
  /** Every field column this form exposes to *this* user, in server order. */
  availableColumns: ExportColumn[];
  /** The subset the user has chosen to display. */
  visibleColumns: ExportColumn[];
  /** Everything the Columns drawer lists: pinned, standard, then the fields. */
  pickerColumns: PickerColumn[];
  /** The standard columns the grid should hide, as `base_*` keys. */
  hiddenBase: Set<string>;
  /** Field values keyed by submission public id, then by `field_N`. */
  valuesByPublicId: Map<string, Record<string, unknown>>;
  /** Field definitions by id — what makes a value renderable and editable. */
  fieldMeta: Map<number, FormField>;
  /**
   * With "All forms" the rows come from several forms, so the single-form
   * `valuesByPublicId` above is empty. These carry the same values per form, so a
   * column that is resolved per row's own form (Course Choice #1) can read them.
   */
  valuesByFormId: Map<number, Map<string, Record<string, unknown>>>;
  /** Field definitions per form, the companion to `valuesByFormId`. */
  fieldMetaByFormId: Map<number, Map<number, FormField>>;
  /** True while the extras for the selected form are still in flight. */
  extrasLoading: boolean;
  pickerOpen: boolean;
  openPicker: () => void;
  closePicker: () => void;
  checked: Set<string>;
  toggleColumn: (key: string) => void;
  toggleAll: () => void;
  selectedCount: number;
  edit: CellEditApi;
  /** The bulk staff-only column editor (docs/plans/column-bulk-edit.md). */
  columnEdit: ColumnEditApi;
}

export function useSubmissionGrid({
  formId,
  formIds = [],
  status,
  schoolId,
  q,
  qFieldId,
  answerFieldId,
  answerFieldIdByForm,
  answerValue,
}: SubmissionGridOptions): SubmissionGridState {
  const [preview, setPreview] = useState<ExportPreview | null>(null);
  const [fieldMeta, setFieldMeta] = useState<Map<number, FormField>>(new Map());
  const [valuesByPublicId, setValuesByPublicId] = useState<Map<string, Record<string, unknown>>>(
    new Map()
  );
  // Per-form values for the "All forms" view. Kept apart from the single-form
  // map above so the two never have to agree: with a form selected the grid
  // reads `valuesByPublicId`, and with none it reads this.
  const [valuesByFormId, setValuesByFormId] = useState<
    Map<number, Map<string, Record<string, unknown>>>
  >(new Map());
  // Field definitions per form, for the same "All forms" view. The values above
  // are only renderable with the field's type in hand, and with no single form
  // selected there is no single `fieldMeta` to look it up in.
  const [fieldMetaByFormId, setFieldMetaByFormId] = useState<Map<number, Map<number, FormField>>>(
    new Map()
  );
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [pickerOpen, setPickerOpen] = useState(false);

  // Which form the loaded extras belong to. Comparing it against the selected
  // form is what lets the grid be held back on the frame where the form changes,
  // instead of flashing the previous form's columns before the spinner appears.
  const [extrasFormId, setExtrasFormId] = useState(0);

  // Which form the selection in `checked` belongs to, so a refetch of the SAME
  // form (status/school change) preserves the user's choice instead of reseeding
  // over the top of it.
  const selectionFormRef = useRef(0);
  // Only a deliberate change is persisted, so merely opening the picker and
  // closing it again never writes a config for a form nobody configured.
  const pickerDirtyRef = useRef(false);

  useEffect(() => {
    if (!formId) {
      selectionFormRef.current = 0;
      setPreview(null);
      setFieldMeta(new Map());
      setValuesByPublicId(new Map());
      // The standard columns minus whatever the user hid under "All forms".
      // Seeded from storage rather than always showing every one, so the picker
      // is meaningful here: it is the only place that choice can be made, and it
      // has to survive a reload. The pinned column is always in the set — it is
      // what names the row, and it is never toggled.
      const hidden = readAllFormsHidden();
      setChecked(
        new Set([
          GRID_PINNED_COLUMN.key,
          ...GRID_BASE_COLUMNS.map((c) => c.key).filter((k) => !hidden.has(k)),
        ])
      );
      pickerDirtyRef.current = false;
      setExtrasFormId(0);
      return;
    }

    let cancelled = false;
    Promise.all([
      api.getFormViewColumns(formId),
      api.exportPreview({
        form_id: formId,
        status,
        school_id: schoolId,
        q,
        q_field_id: qFieldId,
        answer_field_id: answerFieldId,
        answer_value: answerValue,
      }),
    ])
      .then(([cfg, prev]) => {
        if (cancelled) return;
        setPreview(prev);
        // The preview carries `type`/`options` on every column, so the two calls
        // above are enough. This used to also call `api.getForm(formId)`, which
        // is admin-only — staff and School Contacts need the grid just as much,
        // and the metadata now travels with the columns instead.
        setFieldMeta(fieldMetaFromColumns(prev.columns, formId));

        const byPublicId = new Map<string, Record<string, unknown>>();
        for (const row of prev.rows) {
          const pid = row.submission_public_id;
          if (typeof pid === "string") byPublicId.set(pid, row);
        }
        setValuesByPublicId(byPublicId);

        const available = new Set(prev.columns.map((c) => c.key));
        // A standard column is never dropped for being absent from this form.
        const keep = (k: string) => available.has(k) || STATIC_KEYS.has(k);
        if (selectionFormRef.current === formId) {
          // Same form refetched — keep the selection, dropping only keys that no
          // longer exist.
          setChecked((cur) => new Set([...cur].filter(keep)));
        } else {
          selectionFormRef.current = formId;
          // First load for this form. `configured` is the whole reason the
          // distinction exists: a saved empty selection means "show no extra
          // fields", which is NOT the same as "never configured". An
          // unconfigured form defaults to its staff-only fields, since those are
          // the ones a reviewer works through on this screen.
          //
          // The standard columns come from `hiddenBase` in *both* cases, which
          // is why it is stored negated: an unconfigured form and a config saved
          // before these were hideable both carry an empty list, so both show
          // every standard column without a special case.
          const hidden = new Set(cfg.hiddenBase);
          const seed = [
            GRID_PINNED_COLUMN.key,
            ...GRID_BASE_COLUMNS.map((c) => c.key).filter((k) => !hidden.has(k)),
            ...(cfg.configured
              ? cfg.viewKeys
              : prev.columns.filter((c) => c.staff_only).map((c) => c.key)),
          ];
          setChecked(new Set(seed.filter(keep)));
          pickerDirtyRef.current = false;
        }
      })
      .catch(() => {
        if (cancelled) return;
        setPreview(null);
        setFieldMeta(new Map());
        setValuesByPublicId(new Map());
      })
      .finally(() => {
        if (!cancelled) setExtrasFormId(formId);
      });

    return () => {
      cancelled = true;
    };
  }, [formId, status, schoolId, q, qFieldId, answerFieldId, answerValue]);

  // "All forms": the rows come from several forms, so there is no single
  // preview. The per-form previews are read instead, under the same filters, so a
  // column resolved per row's own form (Course Choice #1) has a value to show.
  // Keyed on the ids themselves — the caller rebuilds the array on every render.
  const allFormsKey = formId ? "" : formIds.join(",");
  useEffect(() => {
    const ids = allFormsKey ? allFormsKey.split(",").map(Number) : [];
    if (!ids.length) {
      setValuesByFormId(new Map());
      setFieldMetaByFormId(new Map());
      return;
    }
    let cancelled = false;
    Promise.all(
      ids.map((id) =>
        api
          .exportPreview({
            form_id: id,
            status,
            school_id: schoolId,
            q,
            q_field_id: qFieldId,
            // Each form is narrowed by ITS OWN field id; the single-id form would
            // ask form B about form A's column and return nothing.
            answer_field_id: answerFieldIdByForm?.[id] ?? answerFieldId,
            answer_value: answerValue,
          })
          .then(
            (prev): [number, Map<string, Record<string, unknown>>, Map<number, FormField>] => {
              const byPublicId = new Map<string, Record<string, unknown>>();
              for (const row of prev.rows) {
                const pid = row.submission_public_id;
                if (typeof pid === "string") byPublicId.set(pid, row);
              }
              return [id, byPublicId, fieldMetaFromColumns(prev.columns, id)];
            }
          )
          // One unreadable form must not blank the column for the others.
          .catch(
            (): [number, Map<string, Record<string, unknown>>, Map<number, FormField>] => [
              id,
              new Map(),
              new Map(),
            ]
          )
      )
    ).then((triples) => {
      if (cancelled) return;
      setValuesByFormId(new Map(triples.map(([id, values]) => [id, values])));
      setFieldMetaByFormId(new Map(triples.map(([id, , meta]) => [id, meta])));
    });
    return () => {
      cancelled = true;
    };
  }, [allFormsKey, status, schoolId, q, qFieldId, answerFieldId, answerFieldIdByForm, answerValue]);

  const availableColumns = useMemo<ExportColumn[]>(() => preview?.columns ?? [], [preview]);
  const visibleColumns = useMemo(
    () => availableColumns.filter((c) => checked.has(c.key)),
    [availableColumns, checked]
  );

  // The negation of `checked`, derived rather than stored: one set to keep
  // coherent instead of two that can disagree. The pinned column is not in
  // GRID_BASE_COLUMNS, so it can never end up in here and be hidden.
  const hiddenBase = useMemo(
    () => new Set(GRID_BASE_COLUMNS.map((c) => c.key).filter((k) => !checked.has(k))),
    [checked]
  );

  // Everything the drawer lists: the pinned column first (locked), then the
  // standard columns, then the form's fields — the order the grid renders them
  // in, so the picker reads as a picture of the table.
  const pickerColumns = useMemo<PickerColumn[]>(() => {
    const staticRows: PickerColumn[] = [
      { key: GRID_PINNED_COLUMN.key, label: GRID_PINNED_COLUMN.label, locked: true },
      ...GRID_BASE_COLUMNS,
    ];
    return [
      ...staticRows,
      ...availableColumns.map((c) => ({
        key: c.key,
        label: c.label,
        staff_only: c.staff_only,
      })),
    ];
  }, [availableColumns]);

  const toggleColumn = (key: string) => {
    // The pinned column is listed so that its locked state is visible, but it is
    // not a choice — and it must stay in `checked`, since that is what draws it.
    if (key === GRID_PINNED_COLUMN.key) return;
    pickerDirtyRef.current = true;
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = () => {
    pickerDirtyRef.current = true;
    setChecked((prev) => {
      // Over the removable columns only — the same set ColumnsPicker tests for
      // "all", so the tick and the label cannot disagree. The pinned column is
      // re-added rather than skipped so it survives a three-way toggle.
      const removable = [
        ...GRID_BASE_COLUMNS.map((c) => c.key),
        ...availableColumns.map((c) => c.key),
      ];
      const all = removable.length > 0 && removable.every((k) => prev.has(k));
      const next = new Set(prev);
      next.add(GRID_PINNED_COLUMN.key);
      for (const k of removable) {
        if (all) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  };

  // Saving happens once, on close, rather than on every tick: the grid is driven
  // by local state so toggling stays instant, and a drawer session that ends up
  // back where it started writes nothing at all.
  const closePicker = () => {
    setPickerOpen(false);
    if (!pickerDirtyRef.current) return;
    pickerDirtyRef.current = false;
    // Negated on the way out, to match how it is stored and read back.
    const hidden = GRID_BASE_COLUMNS.map((c) => c.key).filter((k) => !checked.has(k));
    if (!formId) {
      // No form to save against — the standard columns are all this picker
      // offers, so the choice is kept for every form instead.
      writeAllFormsHidden(new Set(hidden));
      return;
    }
    const keys = availableColumns.filter((c) => checked.has(c.key)).map((c) => c.key);
    api.setFormViewColumns(formId, keys, hidden).catch(() => {
      // The on-screen selection still applies for this session; it just will not
      // be remembered. Not worth interrupting the user over.
    });
  };

  // ---------------------------------------------------------------------------
  // Inline staff-only editing.
  //
  // The state machine lives in `useCellEdit`, shared with the Reports grid, which
  // edits these same staff-only fields over its own rows. What stays here is the
  // one part that page cannot share: where an accepted value is written.
  // ---------------------------------------------------------------------------
  const edit = useCellEdit({
    onSaved: (publicId, fieldId, value) =>
      setValuesByPublicId((prev) => {
        const next = new Map(prev);
        const row = { ...(next.get(publicId) ?? {}) };
        row[`field_${fieldId}`] = value;
        next.set(publicId, row);
        return next;
      }),
  });

  // ---------------------------------------------------------------------------
  // Bulk staff-only column editing (docs/plans/column-bulk-edit.md).
  //
  // Scoped to the rows the preview returned — i.e. exactly what the grid is
  // showing under the current filters — so a bulk save never writes to a row the
  // user cannot see. The preview (not the page's row list) is the source, because
  // it is the one that carries the values each draft is compared against.
  // ---------------------------------------------------------------------------
  const columnRows = useMemo(
    () =>
      (preview?.rows ?? [])
        .filter((r) => typeof r.submission_public_id === "string")
        .map((r) => ({ public_id: r.submission_public_id as string, values: r })),
    [preview]
  );

  const columnEdit = useColumnEdit({
    rows: columnRows,
    onSaved: (publicId, fieldId, value) =>
      setValuesByPublicId((prev) => {
        const next = new Map(prev);
        const row = { ...(next.get(publicId) ?? {}) };
        row[`field_${fieldId}`] = value;
        next.set(publicId, row);
        return next;
      }),
    confirmDiscard: (count) =>
      window.confirm(
        `Discard ${count} unsaved ${count === 1 ? "change" : "changes"}? Nothing has been saved yet.`
      ),
  });

  return {
    availableColumns,
    visibleColumns,
    pickerColumns,
    hiddenBase,
    valuesByPublicId,
    fieldMeta,
    valuesByFormId,
    fieldMetaByFormId,
    extrasLoading: formId > 0 && extrasFormId !== formId,
    pickerOpen,
    openPicker: () => setPickerOpen(true),
    closePicker,
    checked,
    toggleColumn,
    toggleAll,
    // Counts every row the drawer lists, pinned column included, so it agrees
    // with the "N of M columns" the drawer footer shows.
    selectedCount: pickerColumns.filter((c) => checked.has(c.key)).length,
    edit,
    columnEdit,
  };
}
