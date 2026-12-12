# Document Variants (Selected / Not Selected) — Implementation Plan

> **Status:** PROPOSAL (not implemented)
> **Date:** 2026-12-11
> **Question it answers:** *The Gov School Form needs two letters with different
> text — Selected and Not Selected. Is it better to keep two templates, or one
> template with the text filled in from a large database field?*
> **Answer:** **Two templates, chosen by the row's Status.** Details in §1.
>
> **Confirmed 2026-12-11:** up to **3** variants; statuses are exactly
> `Selected` / `Not Selected`; template ids
> `1oklPOrirpRDkk2-yMKCDHjqc15l-nxR9GMym2-9-Iv0` (*Selected*) and
> `1fajUHYbBA0_0T7HPoZk_nhbJOUmnwGDe88b63WqDPjo` (*Not Selected*); staff **should**
> see which letter went out.
>
> ⚠ **Both templates were read on 2026-12-11 and neither contains a single
> `Label:` line** (§2.1). They are fixed letters — the only variable is the
> salutation, `Dear ` — so today's generator would copy them and fill nothing.
> That makes the two-template approach *more* clearly right (there is no text to
> substitute), and it adds one small piece of work: the salutation.
>
> **Implemented 2026-12-11.** Two things surfaced during the build and are now
> part of the design:
> - `replacePlaceholders` only matched `Label:` **with a colon**. A bare `Dear `
>   matched nothing, so the salutation stayed empty. It now also accepts a bare
>   `Label ` when nothing else follows on the line (V8).
> - The Gov form has **no "Student Name" field** — it asks for First Name and Last
>   Name separately, so `Dear` fell back to empty. It now uses Student Name when
>   present, else First + Last (V8).
>
> **Updated 2026-12-12 — `[Token]` is now the standard placeholder syntax.**
> The Gov templates were changed to `[Date]` and `Dear [Name],`, which the
> generator did not understand. It now supports two syntaxes:
>
> | Syntax | Behaviour | Use |
> | --- | --- | --- |
> | **`[Name]`, `[Date]`, `[Course Title]`** | Replaced **in place** — text around the token survives, so `Dear [Name],` keeps its comma. Several tokens per paragraph are fine. | **Standard for every new template.** |
> | `Label:` / bare `Label ` | The value goes after the colon and the rest of the line is dropped. | Legacy; the CDM templates still use it. |
>
> `[Date]` renders as a letter dateline (`December 12, 2026`); `Date:` keeps the
> short `M/D/YY h:MMAM` stamp the CDM templates use beside other metadata. The
> CDM form can be migrated to brackets at leisure — both keep working, and a
> template never has to be edited before it generates correctly.
>
> **`[SchoolName]` accepts either answer label.** Forms do not agree on what to
> call the school: the CDM form's field is **"School"**, the Gov School form's is
> **"School Name"**. A single-label map rendered the Gov letters' `[SchoolName]`
> blank while the same token worked on CDM. The label map is now a list tried in
> order (`["School Name", "School"]`), so neither form needs renaming — which
> matters, because the label is what parents see on the form.

---

## 1. Recommendation

**Keep two Google Doc templates. Do not store letter body text in the database.**

The deciding fact is how this app fills a template today. `replacePlaceholders`
(`server/src/google/docs.ts:372`) walks the copied document **one paragraph at a
time** and, for each paragraph containing `Label:`, deletes the rest of *that
paragraph* and inserts a value. It has no concept of a block, a range, or text
that spans paragraphs.

So a "large text field" holding a whole letter would be inserted as one run of
text into one paragraph. Every blank line, heading, bold phrase, bullet, and
signature block in that letter would be flattened into a single plain paragraph.
To keep the formatting you would have to teach the generator to parse
Markdown/rich text into Docs requests — a formatting engine, built and
maintained here, to reproduce what a Google Doc already does natively.

| | **Two templates** (recommended) | **One template + text field** |
| --- | --- | --- |
| Formatting (bold, lists, spacing, signature) | Native — authored in Docs | Flattened; needs a rich-text parser |
| Who edits the wording | Whoever owns the letter, in Google Docs | Whoever owns the DB field, in this app |
| Preview before sending | Full fidelity (it is the real letter) | Approximate at best |
| Work to build | Resolve which template to copy | Resolve template **+** build a rich-text renderer |
| Failure mode | Wrong template selected | Letter renders as a wall of text |
| Storage | Two Drive file ids (no schema change) | `NVARCHAR(MAX)` per form **and** per variant |
| Fits existing design | Yes — `doc_template_id` is already planned (D7) | No — the generator has no block model |

The second option is only better if the letter text has to be **generated or
composed per submission** (e.g. assembled from many answers), or if the people
who maintain the wording must not have access to Google Docs. Neither is true
here: the text is fixed, and it differs only by Selected / Not Selected.

**What the "large field" idea is still good for.** If the letter ever needs a
short variable line inside fixed text — "Congratulations, {Student Name}" — that
is already supported by the `Label:` mechanism and needs no new storage.

---

## 2. What exists today (the facts this plan is built on)

| Concern | Today | Where |
| --- | --- | --- |
| Template | **One global** `GOOGLE_DOC_TEMPLATE_ID` for every form | `config/env.ts:170`, `google/docs.ts:244` (`copyTemplate`) |
| Per-form template | **Planned, not built** — `forms.doc_template_id` | `docs/plans/per-form-document-options.md` D7 |
| Panel inputs | Two fixed columns: `Course Title` (text) + `Status` (`Met`/`Not Met`) | `GenerateDocumentsCard.tsx`, `DocumentEditDrawer.tsx` |
| Input storage | `documents.course_title NVARCHAR(200)`, `documents.report_status NVARCHAR(20)` | `db/schema.ts:2259` |
| Template fill | Paragraph-by-paragraph `Label:` replacement | `google/docs.ts:372` `replacePlaceholders` |
| Label mapping | `Student Name`, `School Name`, `Course Title`, `Phase 1 Result`, `Date` | `google/docs.ts:336` `buildLabelMappings` |
| One-shot rule | Staff generate once; admin may overwrite (R11) | `google-doc.md` §16.2 |

### 2.1 The two Gov templates, as they exist today

Read from the Docs API on 2026-12-11:

| Template | Title | Paragraphs | `Label:` lines |
| --- | --- | --- | --- |
| **Selected** | `_Selected Template` | 9 | **none** |
| **Not Selected** | `_Not Selected Template` | 9 | **none** |

Both are fixed letters:

```
December 2026            ← hard-coded date (Not Selected still says 2025)
High School
Dear                     ← the salutation, with nothing after it
Congratulations on being selected … / Due to the high quality of candidates …
Sincerely,
La' Kesha Spruill Roberts, Director of Advanced Learning Services
```

Two consequences:

1. **There is no body text to substitute.** The letters differ entirely, which is
   exactly why two templates beat one template plus a large text field — the
   text is already authored, formatted, and owned in Docs.
2. **`Dear ` has no value after it.** Today's generator only fills text after a
   `Label:` that it recognises, and `Dear ` is not one. Every generated letter
   would be addressed to nobody. §3.1 (V8) fixes this with a `Dear:` label, or a
   built-in `Dear` mapping.

The hard-coded `December 2026` / `December 2025` is also worth fixing at the same
time: a `Date:` label would make it the generation date, as the CDM template
already does.

**Dependency:** this plan builds directly on
[per-form-document-options.md](./per-form-document-options.md). That plan gives
each form its own template id and its own option list; this one adds *more than
one template per form* and a rule for choosing between them.

**★ That plan is a prerequisite for the Gov form, not an optional extra.**
Checked in the code on 2026-12-11: `forms.doc_template_id` and `forms.doc_options`
do not exist yet, and `REPORT_STATUSES` is still hard-coded to `Met` / `Not Met`
in `db/schema.ts:502` and `schemas.ts:530`. Until the option list is per-form,
the Gov panel has no way to offer `Selected` / `Not Selected` — and the variant
matching in §4.3 keys on exactly those values.

If the sibling plan is not built, §4 below still works for *choosing* a
template, but there is nothing to choose between until the Status list can hold
the Gov values. The two should ship together.

---

## 3. Design decisions (please confirm or overrule)

| # | Decision | Recommendation | Why |
| --- | --- | --- | --- |
| V1 | **How are variants chosen?** | By the row's **Status** value (`documents.report_status`), matched against a per-variant list of statuses. | Status is already what staff pick per row, already drives the file name, and is already the thing that differs between the two letters. No new input for staff. |
| V2 | **Where do variants live?** | A child table `dbo.form_document_templates` (one row per variant per form). | Confirmed: up to **3** variants, so a fixed pair of columns would need a migration for the third. A child table costs one join and makes "add a variant" a row, not a schema change. |
| V3 | **What happens when no variant matches?** | Fall back to the form's single `doc_template_id`, then to the global `GOOGLE_DOC_TEMPLATE_ID`. | A form that never configures variants behaves exactly as today. A misconfigured variant must not block generation. |
| V4 | **Is the choice recorded?** | Yes — `documents.doc_template_id` stores **which** template the row used. | The letter is evidence. "Which version did we send this family?" must be answerable after the config changes. |
| V5 | **Can the template change after generation?** | No. Regenerate reuses the **stored** template id. | Regenerating must reproduce the same letter, not silently switch variants because an admin edited the mapping. |
| V6 | **Where is it configured?** | Form Designer → Document section, next to the existing folder / name template. | Same reasoning as D1 in the sibling plan: one place describes how a form makes documents. |
| V7 | **Validation** | Extend the planned *Check template* to check **every** variant, and warn when two variants claim the same status. | The failure mode is a status that matches no variant, or two that match the same one. |
| V8 | **The salutation** | Add `Dear` to the built-in label map, filled from the submission's *Student Name* answer (the same value `Student Name:` uses). Templates may keep the bare `Dear ` or change it to `Dear:`. | Both Gov templates end the salutation with `Dear ` and nothing after it — today that letter would be addressed to nobody. A built-in keeps the templates editable by the letter owner without teaching them token syntax. |
| V9 | **Variant visible to staff** | Yes — the variant's label is shown read-only beside the file name on a generated row, and in the edit drawer. | Confirmed. When a family calls, whoever answers needs to know which letter went out. |
| V10 | **Three variants** | The child table (§4.1) is required, not optional. | Confirmed: "there could be 3". Two nullable columns would need a migration for the third. |

---

## 4. Data model

### 4.1 New table

```sql
-- Idempotent, appended to DDL_STATEMENTS (db/schema.ts), same IF OBJECT_ID pattern
IF OBJECT_ID('dbo.form_document_templates', 'U') IS NULL
  CREATE TABLE dbo.form_document_templates (
    id            INT IDENTITY PRIMARY KEY,
    form_id       INT NOT NULL REFERENCES dbo.forms(id),
    label         NVARCHAR(60)  NOT NULL,   -- "Selected" — shown to admins only
    template_id   NVARCHAR(255) NOT NULL,   -- the Google Doc to copy
    statuses      NVARCHAR(MAX) NOT NULL,   -- JSON array, e.g. ["Selected"]
    sort_order    INT NOT NULL DEFAULT 0,
    created_at    DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME(),
    updated_at    DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()
  );
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_form_doc_templates_form')
  CREATE INDEX IX_form_doc_templates_form ON dbo.form_document_templates(form_id, sort_order);
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = 'CK_form_doc_templates_statuses')
  ALTER TABLE dbo.form_document_templates
    ADD CONSTRAINT CK_form_doc_templates_statuses CHECK (ISJSON(statuses) = 1);
```

`statuses` is a JSON array rather than a single value so one template can serve
several statuses (`["Selected"]`, or `["Not Selected","Waitlisted"]`) without a
second row that copies the same file id.

### 4.2 `dbo.documents` — one nullable column

```sql
IF COL_LENGTH('dbo.documents', 'doc_template_id') IS NULL
  ALTER TABLE dbo.documents ADD doc_template_id NVARCHAR(255) NULL;
```

Records which template produced this row (V4). NULL on every existing row and on
any row generated from the form/global fallback — the UI says "default template"
rather than inventing a value.

### 4.3 Resolution helper (one place, server-side)

```ts
/**
 * Which template this row should copy.
 * 1. A variant whose `statuses` contains the row's status (first by sort_order).
 * 2. The form's single template (per-form-document-options D7).
 * 3. The global GOOGLE_DOC_TEMPLATE_ID.
 */
export async function resolveTemplateForRow(
  formId: number,
  status: string | null
): Promise<{ templateId: string; source: "variant" | "form" | "global" }>;
```

Called from `runGeneration` **before** `copyTemplate`, and its `templateId` is
written to `documents.doc_template_id` alongside `markDocumentCompleted`.

---

## 5. Server changes

| File | Change |
| --- | --- |
| `db/schema.ts` | DDL above; `FormDocumentTemplate` type; `statuses` parse/serialize helpers |
| `db/queries.ts` | CRUD for `form_document_templates`; include variants in `getForm` / `getFormWithFields`; add `doc_template_id` to the documents SELECT lists |
| `google/docs.ts` | `copyTemplate(name, parentId, templateId)` — take the id as an argument instead of reading env; `runGeneration` calls `resolveTemplateForRow` |
| `routes/forms.ts` | `PUT /:id` accepts `document_templates: [...]` (null-vs-absent rule, as `doc_folder_id`); `POST /:id/template-validate` checks every variant + reports duplicate statuses |
| `routes/documents.ts` | No change to the one-shot rule. Generation records the resolved template id |
| `schemas.ts` | Zod for a variant: `label` 1–60, `template_id` 1–255, `statuses` 1–10 non-empty strings |
| `swagger.ts` | `Form.document_templates`, `Document.doc_template_id`, updated template-validate |

---

## 6. Client changes

| File | Change |
| --- | --- |
| `pages/admin/AdminFormDesigner.tsx` | Document section gains a **Templates** list: rows of *Label · Template id · Statuses · Check · Remove*, plus *Add template*. Blank list = today's single-template behaviour |
| `components/GenerateDocumentsCard.tsx` | No new input for staff. Optionally show which variant a row used (muted, next to the file name) |
| `components/DocumentEditDrawer.tsx` | Show the variant label read-only on a generated row |
| `lib/api.ts` | `document_templates` on form save; `validateTemplate` takes a list |

---

## 7. Behaviour rules

1. **Unconfigured form → today.** No variants and no `doc_template_id` → global
   template, byte-identical output.
2. **Status is the switch.** Staff pick `Selected` / `Not Selected` exactly as
   they pick `Met` / `Not Met` today. No new column, no new step.
3. **No match → fallback, never a failure.** A status that matches no variant
   uses the form template, then the global one. Generation must not 500 because
   an admin forgot a mapping.
4. **The choice is sticky.** `documents.doc_template_id` is written at
   generation and reused by Regenerate (V5). Changing the mapping later affects
   only new rows.
5. **Duplicate statuses are refused at save**, not silently resolved — two
   templates claiming `Selected` is an admin mistake, and picking one by
   sort order would hide it.
6. **One-shot, overwrite, bulk run, PDF preview, Slack alerts, folder chain,
   file naming** — all unchanged.

---

## 8. Open questions for you

**Answered 2026-12-11:**

1. ~~How many variants?~~ **Up to 3** → the child table (§4.1) is required.
2. ~~Gov form's Status values?~~ **`Selected` / `Not Selected`.** The panel's
   status list must offer exactly these — today it offers `Met` / `Not Met`
   (`REPORT_STATUSES`), so the sibling plan's per-form option list (D10) is a
   prerequisite for the Gov form, not a nicety.
3. ~~Template ids?~~ **Selected** `1oklPOrirpRDkk2-yMKCDHjqc15l-nxR9GMym2-9-Iv0`,
   **Not Selected** `1fajUHYbBA0_0T7HPoZk_nhbJOUmnwGDe88b63WqDPjo`.
4. ~~Should staff see the variant?~~ **Yes** (V9).

**Still open:**

5. **The salutation.** Both templates read `Dear ` with nothing after it. Do you
   want it filled from the submission's *Student Name* (V8), or will the letter
   owner edit the templates to read `Dear: {name}`? I recommend the built-in
   `Dear` mapping — it needs no template edit and no new field.
6. **The date.** Both templates hard-code a month (`December 2026` and, still,
   `December 2025`). Should it become the generation date via a `Date:` label, as
   the CDM template does? I recommend yes — otherwise the wrong month ships
   silently each year.
7. **The third variant.** If you already know what it is (e.g. *Waitlisted*),
   name it and I will seed all three in the rollout below.

### The Gov configuration this plan produces

```jsonc
// forms.doc_options — the panel's Status list (sibling plan D10)
{ "key": "report_status", "kind": "select", "label": "Status",
  "doc_label": "Status", "options": ["Selected", "Not Selected"], "default": "Selected" }

// form_document_templates — one row per letter
[
  { "label": "Selected",     "template_id": "1oklPOrirpRDkk2-yMKCDHjqc15l-nxR9GMym2-9-Iv0", "statuses": ["Selected"] },
  { "label": "Not Selected", "template_id": "1fajUHYbBA0_0T7HPoZk_nhbJOUmnwGDe88b63WqDPjo", "statuses": ["Not Selected"] }
]
```

---

## 9. Verification

- `npm run typecheck` (server + client).
- Unit: `resolveTemplateForRow` — variant match; no match → form → global;
  duplicate statuses refused at save; three variants resolve by sort order.
- Unit: `runGeneration` writes `documents.doc_template_id`; Regenerate reuses the
  stored id after the mapping is changed.
- Unit: `buildLabelMappings` emits `Dear` from the *Student Name* answer (V8).
- Manual: Gov form with two variants → a `Selected` row copies the Selected
  template; a `Not Selected` row copies the other. **Check the salutation is
  filled** — that is the one thing these templates need and do not have.
- Manual: CDM form untouched → generated doc identical to today.
- Manual: remove one variant → its status falls back to the form template and
  generation still succeeds.
- Manual: *Check template* on the Gov templates reports **no** `Label:` lines
  found — expected for these fixed letters, and the reason V8/V9 matter.

---

## 10. Files to create / modify

**Modify — server**
- `db/schema.ts` — DDL ×2, types, status helpers
- `db/queries.ts` — variant CRUD, form reads, documents columns
- `google/docs.ts` — `copyTemplate` signature, `resolveTemplateForRow`, `runGeneration`
- `routes/forms.ts` — save + validate variants
- `schemas.ts`, `swagger.ts`

**Modify — client**
- `pages/admin/AdminFormDesigner.tsx` — Templates editor
- `lib/api.ts`, `types/index.ts`
- `components/GenerateDocumentsCard.tsx`, `components/DocumentEditDrawer.tsx` — variant label (optional)

**Create**
- `components/DocumentTemplatesEditor.tsx` — keeps the designer file from growing further
- `server/src/google/template-variants.test.ts`
