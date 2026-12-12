# Per-Form Document Templates & Generate-Options — Implementation Plan

> **Status:** PROPOSAL (not implemented)
> **Date:** 2026-12-05
> **Goal:** Let each form define its **own** document setup:
> - which **Google Doc template** it generates from (Gov School Form ≠ CDM Form),
> - what the **Generate Document** panel asks for (labelled options, e.g.
>   *Discipline* as free text instead of *Course Title*, and a *Status* list of
>   `Yes`/`No` instead of `Met`/`Not Met`),
> - which **template label** each option fills.
>
> Today every one of those is hard-coded for one form family (CDM / Phase I).

---

## 0. What exists today (the facts this plan is built on)

| Concern | Today | Where |
| --- | --- | --- |
| Template | **One global** `GOOGLE_DOC_TEMPLATE_ID` for every form | `server/src/config/env.ts:166`, `google/docs.ts:250` (`copyTemplate`) |
| Drive folder | Per form (`forms.doc_folder_id`) → org → env | `google/docs.ts` `resolveParentFolderId` |
| File name | Per form (`forms.doc_name_template`) with tokens, server-rendered preview | `google/document-name.ts`, `components/DocumentNamePanel.tsx` |
| Panel inputs | **Two fixed columns**: `Course Title` (free text, required) + `Status` (enum `Met`/`Not Met`) | `components/GenerateDocumentsCard.tsx`, `components/DocumentEditDrawer.tsx` |
| Input storage | `documents.course_title NVARCHAR(200)`, `documents.report_status NVARCHAR(20)` (no CHECK) | `db/schema.ts:2259-2263` |
| Template label mapping | Hard-coded: `Student Name:`→answer *Student Name*, `School Name:`→answer *School*, `Course Title:`→row title, `Phase 1 Result:`→row status, `Date:`→now | `google/docs.ts` `buildLabelMappings` |
| Status enum | `REPORT_STATUSES = ["Met","Not Met"]` duplicated in server `db/schema.ts:502` **and** client `types/index.ts:546`; enforced by `createDocumentSchema` | `schemas.ts:523` |
| Fallbacks | `LEGACY_LABEL_TO_FIELD` reads answers *Next Course in Sequence* / *Did Student meet criteria?*; `db/documents.ts` list SQL hard-codes those same two labels for the grid columns | `google/docs.ts`, `db/documents.ts:33-35` |
| Settings screen | `documents_link` capability matrix only — **no** template field anywhere | `AdminSettings.tsx`, `settings-roles.ts` |
| Docs list / bulk | `StaffDocuments.tsx` shows fixed columns *Course Title* / *Phase I Result*; `Generate all` bulk run | `pages/staff/StaffDocuments.tsx` |

**Conclusion:** "add the template ID to Form Settings" is *necessary but not
sufficient*. The template ID alone cannot make the panel ask for *Discipline* or
offer `Yes`/`No`, and it cannot tell the generator which template label to fill.
The three things must move together.

---

## 1. Design decisions (please confirm or overrule)

| # | Decision | Recommendation | Why |
| --- | --- | --- | --- |
| D1 | **Where do options live?** | **Per form, in the Form Designer's Document section** — *not* a new global admin Settings page. | The template, folder and file-name template are already per form and configured in one place (`AdminFormDesigner.tsx`). A second place for "how this form makes documents" is the classic two-sources-of-truth bug. |
| D2 | **Who edits them?** | **Admins only** (the designer is admin-only today). Staff never configure templates. | Matches the existing `/api/forms/:id` admin gate. |
| D3 | **Option model** | **Ordered list of 2 options per form** (not 1, not N). | The panel is a table whose row = one document; 2 columns keeps that table readable and keeps `documents` a flat row. N columns would need a child table + dynamic grid; 1 column can't express *Discipline + Status*. If a form ever needs 3, the JSON column already supports it — only the UI/table work grows. |
| D4 | **Option kinds** | `text` (free text, e.g. Discipline) and `select` (fixed list, e.g. `Yes`/`No`, `Met`/`Not Met`). | Covers both examples the request gives. A `date` kind is a trivial later addition. |
| D5 | **Storage** | **One JSON column** `forms.doc_options NVARCHAR(MAX) NULL` holding the ordered option definitions. | No new tables, no join, one migration, and the whole list is read/written with the form. SQL Server 2019+ has `ISJSON` for a guard. |
| D6 | **Row storage** | **Keep `course_title` / `report_status` as the two physical columns**; relabel them in the UI. | Zero data migration for existing rows, no change to the one-shot / regenerate / bulk logic, and the generated-document record stays queryable. A generic `option_values` JSON is the cleaner long-term model but costs a migration of every existing row for no user-visible gain now. |
| D7 | **Template ID** | New `forms.doc_template_id NVARCHAR(255) NULL`; blank → global `GOOGLE_DOC_TEMPLATE_ID`. | Same null-vs-absent rule as `doc_folder_id`; existing forms keep working untouched. |
| D7b | **Template variants** | Out of scope here — see [document-variants.md](./document-variants.md) for two templates per form (Selected / Not Selected) chosen by the row's Status. | This plan gives a form ONE template; variants add a child table and a selection rule that build on it. |
| D8 | **Which template label does an option fill?** | Each option carries a **`doc_label`** (e.g. `Discipline`, `Status`). The generator fills *that* label. | `Student Name:` / `School Name:` / `Date:` stay built-in (they come from the submission, not the panel). |
| D9 | **Unconfigured forms** | **Fall back to today's exact behaviour**: template = env, options = *Course Title* (text) + *Status* (`Met`/`Not Met`), labels = `Course Title:` / `Phase 1 Result:`, plus the legacy answer fallbacks. | A form with no configuration must produce byte-identical documents to today. |
| D10 | **Status enum** | Delete the hard-coded `REPORT_STATUSES`; validate `select` values against **the form's own option list** in the API. | The enum is the thing that blocks `Yes`/`No`. |
| D11 | **Template validation** | Add a "Check template" action (like the existing Drive-folder checkmark) that reads the doc and lists which `Label:` placeholders it found and which configured labels are **missing**. | The #1 failure mode of a per-form template is a label typo — the document silently renders `Discipline:` with nothing after it. |

### Proposed default option list (what a new form gets)

```jsonc
[
  { "key": "course_title", "kind": "text",   "label": "Course Title", "doc_label": "Course Title", "required": true,  "max_length": 200 },
  { "key": "report_status", "kind": "select", "label": "Status",       "doc_label": "Phase 1 Result",
    "options": ["Met", "Not Met"], "default": "Met" }
]
```

`key` is stable (`course_title` / `report_status`) so it maps to the physical
column. Only `label`, `options`, `default`, `doc_label`, `required` are editable.

Example for the Gov School Form:

```jsonc
[
  { "key": "course_title", "kind": "text",   "label": "Discipline", "doc_label": "Discipline", "required": true, "max_length": 200 },
  { "key": "report_status", "kind": "select", "label": "Status",     "doc_label": "Status", "options": ["Yes", "No"], "default": "Yes" }
]
```

---

## 2. Data model

### 2.1 `dbo.forms` — two nullable columns

```sql
-- Idempotent, appended to DDL_STATEMENTS (db/schema.ts), same IF COL_LENGTH pattern
IF COL_LENGTH('dbo.forms', 'doc_template_id') IS NULL
  ALTER TABLE dbo.forms ADD doc_template_id NVARCHAR(255) NULL;
IF COL_LENGTH('dbo.forms', 'doc_options') IS NULL
  ALTER TABLE dbo.forms ADD doc_options NVARCHAR(MAX) NULL;
```

- `doc_template_id` — Google Doc id the form copies. NULL → `env.google.docTemplateId`.
- `doc_options` — JSON array of option definitions (§1). NULL → the built-in
  default list. Validated by Zod on write; `ISJSON(doc_options) = 1` guard in DDL.

### 2.2 Typed shape (server `db/schema.ts`, mirrored in `client/src/types/index.ts`)

```ts
export type DocOptionKind = "text" | "select";

export interface DocOption {
  key: "course_title" | "report_status";   // maps to the physical column
  kind: DocOptionKind;
  label: string;        // shown in the panel header + edit drawer
  doc_label: string;    // the template's `Label:` this fills
  required: boolean;
  max_length?: number;  // text only
  options?: string[];   // select only, 2..20 values
  default?: string;     // select only, must be one of `options`
}

export const DEFAULT_DOC_OPTIONS: DocOption[] = [ /* §1 */ ];
```

Helper (one place, both sides agree):

```ts
export function resolveDocOptions(form: { doc_options: string | null }): DocOption[] {
  // parse + validate; on NULL or malformed → DEFAULT_DOC_OPTIONS
}
```

### 2.3 `dbo.documents` — unchanged

`course_title` / `report_status` keep their names and types. Their **meaning** is
now "option with key `course_title` / `report_status`". No migration, no backfill.

> Deliberately *not* doing: renaming the columns, or a generic
> `documents.option_values` JSON. Both are real cleanups, both break the
> list/bulk/regenerate paths for zero user-visible benefit in this phase.

---

## 3. Server changes

### 3.1 `google/docs.ts`

| Function | Change |
| --- | --- |
| `copyTemplate(name, parentId)` | Add a `templateId` argument; `runGeneration` resolves `form.doc_template_id \|\| env.google.docTemplateId` and passes it. |
| `buildLabelMappings(submission, values, row)` | Take `options: DocOption[]`. Always emit `Student Name`, `School Name`, `Date`. Then for each option emit `{ label: opt.doc_label, value: row[key] }`. **Keep** `LEGACY_LABEL_TO_FIELD` as the fallback only when the row's column is NULL. |
| `runGeneration` | Load the form **before** building mappings (it already does for the name), `resolveDocOptions(form)`, pass template id to `copyTemplate`. |
| New `inspectTemplate(templateId)` | `docs.documents.get` → return `{ title, labels: string[] }` (paragraph text before each `:`), for §3.4 validation. |

File naming is **unchanged**: `{Course Title}` / `{Status}` tokens keep working
because the physical columns keep their names. Optionally add `{Discipline}`-style
aliases later; not required.

### 3.2 `schemas.ts`

```ts
export const docOptionSchema = z.object({
  key: z.enum(["course_title", "report_status"]),
  kind: z.enum(["text", "select"]),
  label: z.string().trim().min(1).max(40),
  doc_label: z.string().trim().min(1).max(60),
  required: z.boolean(),
  max_length: z.number().int().min(1).max(500).optional(),
  options: z.array(z.string().trim().min(1).max(40)).min(2).max(20).optional(),
  default: z.string().optional(),
}).superRefine(/* select needs options+default∈options; text must not have options */);

export const docOptionsSchema = z.array(docOptionSchema)
  .length(2)
  .refine(o => o[0].key === "course_title" && o[1].key === "report_status",
          "Options must be [course_title, report_status]");
```

`updateFormSchema`: add `doc_template_id?: string | null`, `doc_options?: DocOption[] | null`.

`createDocumentSchema` / `updateDocumentSchema` **cannot** validate the enum
statically any more (the list is per form). Change to:

```ts
course_title: z.string().trim().min(1).max(200),   // max_length from the option is enforced in the route
report_status: z.string().trim().min(1).max(20),   // was z.enum(REPORT_STATUSES)
```

and add a route-level check (§3.3) against `resolveDocOptions(form)`.

### 3.3 `routes/documents.ts`

- `POST /` and `PUT /:id`: after loading the submission's form, call a new
  `validateDocumentInputs(options, body)` → 400 with a field-specific message
  when `report_status` is not in the form's `select.options`, or the text is over
  `max_length`, or a `required` option is blank. (This is the same place the
  one-shot rule already lives.)
- `GET /` unchanged; the enriched row still returns `course_title` /
  `phase1_result` (now "the row's own option values"). Add
  `form_id` + `options` (or let the client fetch the form) so the list can label
  its columns — see §4.3.

### 3.4 `routes/forms.ts`

- `POST /:id/drive-validate` already exists — mirror it with
  `POST /:id/template-validate` `{ template_id }` → `{ valid, title?, labels?, missing: string[] }`
  where `missing` = the form's `doc_label`s not found in the template.
- `PUT /:id` already has the null-vs-absent pattern for `doc_folder_id`; copy it
  verbatim for `doc_template_id` and `doc_options` (absent = leave alone;
  explicit `null` = clear to defaults).

### 3.5 `db/queries.ts`

- `getForm`, `getFormWithFields`, the forms list, `createForm`, `updateForm`:
  add `doc_template_id`, `doc_options` to SELECT lists / INSERT / UPDATE / types.
- `getSubmissionDetail`: add `document_options: DocOption[]` (resolved) so the
  card renders labels without a second request. Keep `document_folder_path`.

### 3.6 `db/documents.ts`

- `STUDENT_NAME_LABEL` stays.
- `COURSE_TITLE_LABEL` / `PHASE1_RESULT_LABEL` (the hard-coded answer fallbacks)
  stay for **legacy rows only**, but the grid column headers become form-driven
  in the client (§4.3). No SQL change required in this phase.
- `createDocument` / `updateDocumentInputs`: signatures unchanged.

### 3.7 `swagger.ts`

- `Form` schema: `doc_template_id`, `doc_options`.
- `Document` schema: reword `course_title` / `phase1_result` descriptions
  ("the row's own option values, labelled by the form's options").
- `POST/PUT /api/forms/:id`: document the two new fields.
- New `POST /api/forms/:id/template-validate`.

---

## 4. Client changes

### 4.1 Form Designer → Document section (`AdminFormDesigner.tsx`)

Add, above the existing **Drive Folder ID** / **Document name** controls:

1. **Template ID** text input + a **Check template** button (debounced like the
   folder check). Green check + template title when valid; a list of
   `missing: Discipline, Status` when the configured labels aren't in the doc.
   Helper: *"Blank uses the default template."*
2. **Generate options** editor — a small 2-row card:

   | | Label | Type | Template label | Values | Required |
   |---|---|---|---|---|---|
   | 1 | `Course Title` | Text ▾ | `Course Title` | — | ☑ |
   | 2 | `Status` | Select ▾ | `Phase 1 Result` | `Met, Not Met` | ☑ |

   - *Label* → what staff see; *Template label* → the `doc_label`.
   - *Values* is a comma-separated chip input, enabled only for `Select`; the
     first value is the default (or a separate "Default" picker).
   - A **Reset to defaults** link.
   - Live preview line: *"Staff will see **Discipline** (text) and **Status**
     (Yes / No)."*
3. Save sends `doc_template_id` and `doc_options` with the existing form PUT.

### 4.2 Generate Document card (`GenerateDocumentsCard.tsx`) + `DocumentEditDrawer.tsx`

- Read `document_options` from the submission detail.
- Table headers come from `options[].label` (was the literal `Course Title` /
  `Status`).
- Draft row renders per `kind`: `text` → `<input maxLength={max_length}>`,
  `select` → `<select>` over `options`. Default from `option.default`.
- `EMPTY_DRAFT` becomes `{ course_title: "", report_status: options[1].default ?? "" }`.
- Edit drawer: same, and it must accept a `report_status` that is **not** in the
  old enum (today it silently coerces to `"Met"` — remove that coercion; fall
  back to the option's default only when the stored value is empty).
- Delete `REPORT_STATUSES` / `ReportStatus` from `client/src/types/index.ts`
  (and the server copy in `db/schema.ts`) once nothing imports them.

### 4.3 Documents list (`StaffDocuments.tsx`)

- Column headers become the form's option labels. Because the list spans **many
  forms**, either (a) keep generic headers *Course Title* / *Phase I Result* but
  add a **Form** column, or (b) label columns per row from a `form_options` map
  the API returns. **Recommendation: (a)** — one generic header + a Form column
  is honest and cheap; per-row headers are not possible in a table.
- Rename the visible header *Phase I Result* → *Status* (it already is the row's
  own status; the old name is a leftover).
- Bulk "Generate all" is unaffected (it calls the same per-row endpoint).

### 4.4 `lib/api.ts`

- `updateForm` input: `doc_template_id`, `doc_options`.
- `validateTemplate(formId, templateId)`.
- `createDocument` / `updateDocument`: `report_status: string` (drop the enum type).

---

## 5. Behaviour rules (unchanged or newly explicit)

1. **Fallback = today.** No `doc_template_id` → env template. No `doc_options` →
   *Course Title* + *Status (Met/Not Met)* and the legacy answer fallbacks.
2. **One-shot generation, admin overwrite, bulk run, PDF preview, Slack alerts,
   folder chain, file naming** — all unchanged.
3. **Changing options after documents exist** is allowed and only affects *new*
   rows and *regenerations*; existing rows keep their stored strings. The edit
   drawer must still display a stored value that is no longer in the list (show
   it as the current selection, flagged "no longer an option").
4. **Changing the template** only affects future generations; completed rows keep
   pointing at their Drive file.
5. **Validation is server-side** against the form's options — the client is a
   convenience, never the gate.

---

## 6. Migration / rollout

| Step | Action | Risk |
| --- | --- | --- |
| 1 | DDL: two nullable columns (auto-applied on boot via `DDL_STATEMENTS`) | none — nullable |
| 2 | Code reads with fallbacks (D9) | none — behaviour identical until configured |
| 3 | Backfill (optional): set `doc_options` explicitly on CDM / Gov forms so the config is visible to admins rather than implicit | low |
| 4 | Admin configures the Gov School Form: template id + Discipline/Status options | low |
| 5 | Remove `REPORT_STATUSES` constants | compile-time only |

No backfill of `documents` rows. No downtime.

### 6.1 Deploying to an existing database (staging / production)

**★ A `CREATE TABLE` must not declare its foreign key inline.** Staging's
database was not created by this ladder and declares its ids as `BIGINT`; a
foreign key between an `INT` and a `BIGINT` column is refused outright (error
1750), and that refusal fails the whole `CREATE TABLE`. The table then never
appears, and every query naming it answers
`Invalid object name 'dbo.form_document_templates'` — which is exactly what
happened on staging for both `test_assignments` and `form_document_templates`.

The rule, enforced by a test in `schema-ladder.test.ts`: declare the table with
plain columns, then add each FK in its own batch behind `fkGuard` +
`isSameTypeAs`, so a database whose key types differ gets the TABLE and simply
skips the constraint.

**The Gov form's document configuration is DATA, not code.** Deploying the code
does not carry `doc_options` or the template variants with it. They are
configured per environment in the Form Designer — the Gov School form's
**Generate Document panel** section — by setting the first column label to
`Title`, the Status values to `Selected, Not Selected`, and adding one template
row per letter (Selected / Not Selected) with its Google Doc id and status.

★ Deliberately manual, not scripted. An earlier revision shipped a
`copy-gov-doc-config.ts` helper to copy this configuration between databases; it
was removed once the configuration had been entered directly on each
environment. A one-off migration script is a second way to write the same rows,
and it has to be kept in step with the designer's validation — the designer is
the supported path, and it validates what it writes.

---

## 7. Files to create / modify

**Modify — server**
- `db/schema.ts` — DDL ×2, `DocOption` types, `DEFAULT_DOC_OPTIONS`, `resolveDocOptions`, drop `REPORT_STATUSES`
- `db/queries.ts` — form CRUD columns, `getSubmissionDetail.document_options`
- `schemas.ts` — `docOptionSchema`, `docOptionsSchema`, relax `createDocumentSchema`
- `routes/forms.ts` — `template-validate`, PUT fields
- `routes/documents.ts` — per-form input validation
- `google/docs.ts` — template id arg, options-driven mappings, `inspectTemplate`
- `swagger.ts` — schemas + new endpoint
- `schemas.test.ts` — new cases (see §9)

**Modify — client**
- `types/index.ts` — `DocOption`, drop `REPORT_STATUSES`
- `lib/api.ts` — form fields, `validateTemplate`, relaxed document input
- `pages/admin/AdminFormDesigner.tsx` — Template ID + options editor
- `components/GenerateDocumentsCard.tsx`, `components/DocumentEditDrawer.tsx` — dynamic options
- `pages/staff/StaffDocuments.tsx` — headers + Form column
- `components/DocumentNamePanel.tsx` — (optional) token chips reflect option labels

**Create**
- (none required) — optionally `components/DocOptionsEditor.tsx` to keep the
  designer file from growing further.

---

## 8. Open questions for you

1. **Scope of options:** 2 fixed slots (recommended, §D3) or an arbitrary list
   with a child table? The Gov example needs 2; is a third ever likely?
2. **Where:** Form Designer (recommended) or a new global *Settings → Documents
   defaults* page that forms inherit?
3. **Status source:** should *Status* ever be **auto-derived from a form answer**
   (e.g. the parent's answer) instead of picked by staff? Today it is always
   staff-picked.
4. **Template labels:** are you happy that `Student Name:` / `School Name:` /
   `Date:` stay built-in and every other label is configured per form?
5. **Gov School Form template:** do you already have its Google Doc id and its
   actual `Label:` lines? If so, paste them and I'll confirm the default option
   list against them.

---

## 9. Verification

- `npm run typecheck` (server + client) — no remaining `REPORT_STATUSES` imports.
- `schemas.test.ts`: default options accepted; `select` without `options` refused;
  `default` outside `options` refused; wrong key order refused; a `Yes`/`No` form
  accepts `report_status: "Yes"` and refuses `"Met"`.
- Manual: Gov form configured with Discipline + Yes/No → panel shows those
  labels, generating fills `Discipline:` / `Status:` in the copy, file name
  template still works.
- Manual: CDM form untouched → generated doc identical to today.
- Manual: switch a form's template → *Check template* reports missing labels.
- Manual: edit a Pending row whose stored status was removed from the list →
  drawer shows it, flagged, and saving forces a valid choice.
