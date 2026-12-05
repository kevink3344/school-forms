# Document Naming & "Where is it saved?" — Plan

> **Status:** ✅ **Implemented** (2026-11-08). All six decisions applied (§9). Server typecheck,
> client typecheck and build clean; `server npm test` → **21 files, 448 tests**. Verified live:
> the designer previews a template, the submission panel shows the folder, and the Documents
> list and drawer show the recorded path (or "not recorded" on pre-existing rows).
> **Date:** 2026-11-08
> **Area:** Form designer · Submission detail (Generate Document panel) · Google Drive
> **Related:** [`google-doc.md`](./google-doc.md) — the generation feature this extends (§4.1
> file naming, §16 the panel). [`staff-attachments.md`](./staff-attachments.md) — shares the
> same Drive parent and the same `sanitizeFileName`.

---

## 1. What was asked

> *"Staff asked 'where is it saved?', and it is saved in the Google drive with a folder based
> on the school. But they need a way to configure the name of the document as well. So maybe
> `[Suze Smith][Met/Not Met][Date]`. However, how do we show that? Looking for ideas and a
> plan."*

Two separate problems are bundled in that question, and they need different answers:

| # | Problem | Nature |
| --- | --- | --- |
| **P1** | Staff do not know **where** a document landed. | A **visibility** gap — the information exists, nothing shows it. |
| **P2** | Staff cannot **control what the file is called**. | A **configuration** gap — the name is hardcoded. |

The `[Suze Smith][Met/Not Met][Date]` example is a *naming template*, and the "how do we show
that?" is really *"how does an admin compose it, and how does a staff member trust it?"* — so
this plan treats the template as something the admin builds and the staff member **previews**.

---

## 2. Current behaviour (measured)

### 2.1 Where a file actually goes

`server/src/google/docs.ts`, `runGeneration()`:

```
form.doc_folder_id  (or env GOOGLE_DOC_FOLDER_ID)
        └── <School Name>/          ← ensureSchoolFolder(), created on first use
                └── <file name>     ← copyTemplate()
```

- The **parent** is the form's `doc_folder_id`, falling back to the global
  `env.google.docFolderId` (§4.1 of `google-doc.md`).
- The **school subfolder** is the school's canonical `schools.name`, created if missing and
  matched case-insensitively thereafter (`findFolderByName`).
- If the submission has **no school**, the file goes straight into the parent — no subfolder.
- **Attachments** (`google/drive-upload.ts`) resolve the *same* parent through
  `resolveFormFolderId()`, so a form's documents and its attachments already share a root.

### 2.2 What the file is called today

`buildDocumentName()` in the same file:

```
<Submission ID>-<Student Name>-<Course Title>-<Status>
e.g.  CDM2-00001-Amy Anderson-Math I-Met
```

Then `sanitizeFileName()` strips `/ \ " < > : | ? *` and collapses whitespace. **Nothing about
this is configurable**, and the only place it is described is a code comment.

### 2.3 What staff can see today

| Surface | Shows the folder? | Shows the file name? |
| --- | --- | --- |
| Generate Document panel (submission page) | ❌ | ❌ |
| Documents list (`/admin/documents`) | ❌ | ❌ |
| Document drawer | ❌ | ❌ — only "Open in Google Docs" |

So the answer to "where is it saved?" is currently *"somewhere in Google Drive"*. The app knows
the folder id and the file name at the moment it creates them, and then throws both away.

> **Note:** the Drive **file id** is stored (`documents.document_id`), so the file can always be
> opened. What is missing is the human-readable *path* — and that is exactly what staff are asking
> for.

---

## 3. Design goals

| # | Goal |
| --- | --- |
| **G1** | A staff member can answer "where is it saved?" **without leaving the app** — and can copy the answer to paste into an email. |
| **G2** | An admin can change the **file name pattern** per form, without a code change or a deploy. |
| **G3** | The admin **sees the result before saving** — a naming template the admin cannot preview is a template that will produce `Amy Anderson--` in production. |
| **G4** | Existing documents keep working. Nothing is renamed retroactively, and no stored value changes meaning. |
| **G5** | A bad token never produces a broken file name — it degrades to something readable. |

---

## 4. P1 — "Where is it saved?"

### 4.1 The idea: record the path, don't recompute it

The folder is resolved **once**, at generation time, and then forgotten. Recomputing it later is
wrong: an admin can change the form's `doc_folder_id`, a school can be renamed, and the school
subfolder is created lazily — so a recomputation would print a path the file is **not** in.

So: **store the path on the row, as it was at the moment of creation.**

```sql
-- dbo.documents, two new nullable columns
folder_path  NVARCHAR(500) NULL   -- "WCPSS/Documents/Broughton High School"
file_name    NVARCHAR(300) NULL   -- "Amy Anderson-Met-2026-11-08"
```

- `folder_path` is the **human path** relative to the configured parent (the parent's own name
  is looked up once, at generation, so the string reads as a full path a person can follow).
- `file_name` is the sanitized name actually sent to Drive — *not* the template output, so what
  is shown is what exists.
- Both are `NULL` on every row generated before this ships, and the UI says so rather than
  guessing (§4.4).

> **Why not store the full Drive URL?** Because it is derivable from `document_id`, which we
> already have, and a stored URL goes stale if the file is moved. The *path* is the part that
> cannot be derived.

### 4.2 Where it is shown

Three places, in increasing order of detail:

**(a) The Generate Document panel — a one-line answer under the card title.**

```
Generate Document
Each row produces its own Google Doc. Saved to: WCPSS/Documents/Broughton High School   [Copy]
```

- Rendered only when the form has a folder configured. When it does not, the line reads
  *"Saved to the default Google Drive folder"* — which is still a true answer, and better than
  silence.
- The school name is **this submission's** school, so the line is specific to the student the
  staff member is looking at.

**(b) The row, after generation — the file name as a tooltip/second line.**

```
Course Title   Status    Generate
Math I         Met       [View PDF]   Amy Anderson-Met-2026-11-08
                                       ↳ Broughton High School
```

The name is muted, truncating with an ellipsis, with the full path in `title`. It is **not** a
link: the Document column's "Open" is the link, and two links to the same place invites the
wrong click.

**(c) The Documents list — a new "Folder" column and the file name beside "Open".**

| … | Document | Folder | Status |
| --- | --- | --- | --- |
| … | Open · View PDF<br>`Amy Anderson-Met-2026-11-08` | Broughton High School | Completed |

The column shows the **last** segment of `folder_path` (the school), with the full path in
`title` — a 500px column cannot hold `WCPSS/Documents/Broughton High School`, and the school is
the part a person scans for.

**(d) The drawer** gets a `Folder` field and a `File name` field, both with a copy button. This is
the "I need to tell someone where it is" surface, so it is the one that must be complete.

### 4.3 The copy affordance

A single **Copy** button that copies the **full path including the file name**
(`WCPSS/Documents/Broughton High School/Amy Anderson-Met-2026-11-08`). One button, one string —
a menu of "copy folder" / "copy name" / "copy link" is three decisions for a task staff do once
per student.

`navigator.clipboard.writeText` with a fallback to a hidden textarea for non-secure contexts;
the button flips to "Copied" for 2s, which is the only confirmation needed.

### 4.4 Rows generated before this ships

`folder_path` is `NULL`. The UI must **not** recompute it (see §4.1) — it shows
*"Folder not recorded — open the document to see it"* and keeps the existing Open link. This is
honest and costs nothing; a backfill is impossible because the folder at the time is unknowable.

> **Revised 2026-11-08 — the NAME can be recovered, the folder cannot.** The paragraph above is
> right about the folder and wrong about the name. Drive still holds the file, and
> `files.get(id, fields=name)` returns its real name, so a legacy row's name is knowable from the
> source of truth rather than guessable.
>
> `getSubmissionDetail` therefore backfills lazily: for any row with a `document_id` and no
> `file_name`, it reads the name from Drive once and stores it
> (`recordDocumentPlacement`, which only writes when the column is still NULL). The cost is one
> `files.get` per legacy row, **once ever** — after that the stored value is used.
>
> `folder_path` stays `NULL` on those rows, deliberately: the form's folder may have been
> repointed and the school renamed since, so a recomputed path could name a folder the file is not
> in, and a wrong path is worse than none. The drawer says "Not recorded" for the folder and shows
> the real file name beside it.
>
> If the Drive read fails, the card says **"name not recorded"** rather than rendering a silent
> blank — a blank cell reads as a broken feature, which is exactly how this was reported.

---

## 5. P2 — Configuring the file name

### 5.1 The shape: a token template, per form

```
{Student Name}-{Status}-{Date}
```

- Stored on `dbo.forms` as `doc_name_template NVARCHAR(300) NULL`.
- `NULL` means **the current hardcoded name** — so every existing form behaves exactly as it does
  today, and this ships with zero behaviour change until an admin opts in.
- Tokens are `{Name}` with **case-insensitive** matching, so `{student name}` works.
- Anything that is not a known token is **literal text** — an admin can type
  `CDM {Student Name} ({Status})` and get exactly that.

### 5.2 The token set

Deliberately small. Every token is something the generator already has in hand at the moment it
names the file; a token that needs a new query is a token that can fail mid-generation.

| Token | Value | Example | Source |
| --- | --- | --- | --- |
| `{Student Name}` | The student's name | `Amy Anderson` | submission answer |
| `{Status}` | The row's Status | `Met` / `Not Met` | the document row |
| `{Course Title}` | The row's Course Title | `Math I` | the document row |
| `{Date}` | **Submission date** | `2026-11-08` | `submissions.submitted_at` |

> **`{Date}` is the SUBMISSION date, not the generation date** (decision D3, 2026-11-08), and it
> is formatted `YYYY-MM-DD`: a file name sorts, and `2026-11-08` sorts chronologically where
> `11/8/26` does not.
>
> ⚠ **This differs from the `Date:` label printed INSIDE the document**, which is the
> **generation** time (`M/D/YY h:MMAM`) — see `google-doc.md` §5.2. The two are deliberately
> different jobs: the body records *when this document was produced*, the file name records
> *which submission it belongs to*. A staff member regenerating a document in December will
> therefore see the November submission date on the file and the December generation date
> inside it. That is the intended reading, but it is worth saying out loud in the admin panel's
> help text so it is not reported as a bug.
>
> `submitted_at` is `NULL` for a submission that has not been submitted yet (a draft). `{Date}`
> then renders as empty and the segment is dropped by the empty-segment rule (§5.1), rather than
> printing "Invalid Date".
| `{School}` | The school's name | `Broughton High School` | `schools.name` |
| `{Submission ID}` | The public id | `CDM2-00001` | submission |
| `{Form}` | The form's title | `CDM Google Form` | `forms.title` |
| `{Year}` | School year | `2026-2027` | submission |

> **The token table above is the whole set.** Every token comes from data the generator already
> holds, so `renderDocumentName()` stays a pure function of its `NameContext` — which is what lets
> the preview endpoint (§5.4) call it with sample data and get byte-identical output.

### 5.3 How the admin composes it — the part the question is really about

Three candidate UIs. I recommend **B**.

| | **A. Plain text box** | **B. Token chips + live preview** ⭐ | **C. Drag-and-drop builder** |
| --- | --- | --- | --- |
| What it looks like | `{Student Name}-{Status}` in a text input, with a legend underneath | The same input, plus a row of clickable chips that insert the token at the caret, and a **live preview** line below | A list of draggable blocks + separators |
| Effort | ~1h | ~4h | ~2 days |
| Failure mode | Admin types `{Studnet Name}` and silently gets a literal `{Studnet Name}` in every file name | Same, but the preview shows it **immediately**, before Save | None — but separators become a second concept to learn |
| Verdict | Too easy to get wrong | **Right balance** | Over-engineered for 8 tokens |

**B, in detail** — this is the whole design:

```
┌ Document name ────────────────────────────────────────────────────────────┐
│  [ {Student Name} ] [ {Status} ] [ {Course Title} ] [ {Date} ] [ {School} ]│
│  [ {Submission ID} ] [ {Form} ] [ {Year} ]                                 │
│                                                                            │
│  ┌──────────────────────────────────────────────────────────────────────┐ │
│  │ {Student Name}-{Status}-{Date}                                       │ │
│  └──────────────────────────────────────────────────────────────────────┘˜ │
│                                                                            │
│  Preview, using this form's most recent submission:                        │
│    Amy Anderson-Met-2026-11-08                                             │
│                                                                            │
│  Saved in: WCPSS/Documents/Broughton High School                           │
│  [ Reset to default ]                                                      │
└────────────────────────────────────────────────────────────────────────────┘˜
```

Why each piece earns its place:

- **Chips, not a syntax to memorise.** The admin never types a brace. Clicking inserts at the
  caret, so `CDM {Student Name}` is still possible.
- **The preview is the feature.** It is rendered **server-side** from a real submission, through
  the *same* `buildDocumentName()` the generator uses — so it cannot drift from the truth the way
  a client-side reimplementation would. This is the single most important decision in §5.
- **"using this form's most recent submission"** is stated, not implied: a preview that does not
  say which data it used is a preview the admin will misread.
- **`Saved in:`** in the same panel answers P1 at the moment the admin is thinking about it — the
  admin is the person who gets asked "where is it saved?", so the answer belongs here too.
- **Reset to default** restores `NULL` (the built-in name) rather than materialising today's
  default string, so a future change to the default reaches every form that never overrode it.

### 5.4 Server-side preview endpoint

```
POST /api/forms/:id/document-name-preview
  body: { template: string }
  200:  { file_name: "Amy Anderson-Met-2026-11-08",
          folder_path: "WCPSS/Documents/Broughton High School",
          sample: { submission_id: "CDM2-00001", student_name: "Amy Anderson", … },
          unknown_tokens: ["Studnet Name"] }
```

- Admin-only, debounced ~400ms by the client (the same pattern the Drive Folder ID validator
  already uses).
- `unknown_tokens` is what turns a silent mistake into a visible warning:
  *"`{Studnet Name}` is not a token and will be written literally."*
- Returns `sample: null` when the form has no submissions yet, and the UI then previews with
  placeholder text (`Sample Student`) rather than showing nothing.

### 5.5 Validation rules

| Rule | Why | Where |
| --- | --- | --- |
| Max 300 chars | Column width; Drive's own limit is 255 **bytes**, so this is generous | schema + `zod` |
| At least one token | A constant name means every doc in a folder collides — Drive will happily create `Document`, `Document (1)`, `Document (2)`… | warning, not an error (§5.6) |
| `{Student Name}` strongly recommended | It is the only token that distinguishes two students | warning |
| Unknown tokens | Written literally | warning, listed by name |
| No `/` `\` `"` `<` `>` `:` `\|` `?` `*` | Drive refuses them | stripped by `sanitizeFileName`, same as today |

### 5.6 Duplicate names — the one real hazard

Two documents can legitimately want the same name: same student, same status, same day, two
different courses — if the template omits `{Course Title}`.

**Drive does not fail on a duplicate; it silently appends `(1)`.** That is the worst outcome: the
file exists, the row points at the right id, and nothing anywhere says the name was changed.

So:

1. **The preview warns** when the template cannot distinguish two rows of the same submission
   (*"Two documents for one student on the same day would both be named …"*).
2. **`copyTemplate` keeps a row-level suffix**: when the resolved name already exists in the
   target folder, append `-2`, `-3`… and **store the final name** in `documents.file_name`.
   The row therefore always shows the name that actually exists.

> **D4 resolved: `-2` / `-3`** (see §9.1). It sorts next to the original, which ` (2)` does not.

---

## 6. Data model

### 6.1 `dbo.forms`

```sql
IF COL_LENGTH('dbo.forms', 'doc_name_template') IS NULL
  ALTER TABLE dbo.forms ADD doc_name_template NVARCHAR(300) NULL;
```

`NULL` = the built-in name (`<Submission ID>-<Student Name>-<Course Title>-<Status>`).

### 6.2 `dbo.documents`

```sql
IF COL_LENGTH('dbo.documents', 'folder_path') IS NULL
  ALTER TABLE dbo.documents ADD folder_path NVARCHAR(500) NULL;
IF COL_LENGTH('dbo.documents', 'file_name') IS NULL
  ALTER TABLE dbo.documents ADD file_name NVARCHAR(300) NULL;
```

Both nullable, no backfill (§4.4). No index — they are display-only and always read by row id.

### 6.3 Types

```ts
// server/src/db/schema.ts
export interface Form { … doc_name_template: string | null; }
export interface Document { … folder_path: string | null; file_name: string | null; }
```

`ListDocumentRow` already joins the submission; it gains `folder_path` / `file_name` straight
through (no subquery — they are columns on `d`).

---

## 7. Server changes

### 7.1 `google/docs.ts`

```ts
/** The tokens a template may use. One list, read by the renderer and by the UI. */
export const DOC_NAME_TOKENS = [
  "Student Name", "Status", "Course Title", "Date", "School", "Submission ID", "Form", "Year",
] as const;

export interface NameContext {
  studentName: string; status: string; courseTitle: string;
  schoolName: string; submissionId: string; formTitle: string; schoolYear: string;
  /** The SUBMISSION date (D3) — `submissions.submitted_at`, not "now".
   *  `null` for a submission that has not been submitted yet; `{Date}` then
   *  renders empty and the segment is dropped. */
  submittedAt: Date | null;
}

/** `YYYY-MM-DD` in UTC — the same clock `submitted_at` is stored in. */
function formatNameDate(d: Date | null): string {
  return d ? d.toISOString().slice(0, 10) : "";
}

/** Render a template against a context. Unknown tokens are left LITERAL and reported. */
export function renderDocumentName(
  template: string | null,
  ctx: NameContext
): { name: string; unknown: string[] } {
  if (!template?.trim()) return { name: legacyDocumentName(ctx), unknown: [] };
  const unknown: string[] = [];
  const filled = template.replace(/\{([^{}]+)\}/g, (whole, raw: string) => {
    const key = DOC_NAME_TOKENS.find((t) => t.toLowerCase() === raw.trim().toLowerCase());
    if (!key) { unknown.push(raw.trim()); return whole; }
    return tokenValue(key, ctx);
  });
  return { name: sanitizeFileName(filled), unknown };
}

/** The built-in name (D2) — today's `buildDocumentName()`, unchanged. */
function legacyDocumentName(ctx: NameContext): string {
  return [ctx.submissionId, ctx.studentName, ctx.courseTitle, ctx.status]
    .map((p) => sanitizeFileName(p)).filter(Boolean).join("-");
}
```

- `legacyDocumentName()` is today's `buildDocumentName()`, unchanged — so `NULL` is a true
  no-op.
- `runGeneration()` calls `renderDocumentName(form.doc_name_template, ctx)`, then
  `copyTemplate()` with duplicate-suffix handling (§5.6), then stores `file_name` and
  `folder_path` on the row.

### 7.2 Folder path resolution

```ts
/** "<parent name>/<school>" — the human path, resolved once at generation. */
async function resolveFolderPath(
  drive, parentId: string | null, schoolName: string | null
): Promise<string | null> {
  if (!parentId) return null;
  const parent = await drive.files.get({ fileId: parentId, fields: "name", supportsAllDrives });
  return [parent.data.name, schoolName].filter(Boolean).join("/");
}
```

One extra `files.get` per generation — the same order of cost as the folder lookup that already
happens, and it runs in the background job.

### 7.3 Routes

| Method | Route | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/forms/:id/document-name-preview` | admin | Render a template against the form's most recent submission (§5.4). |
| `PUT` | `/api/forms/:id` | admin | Existing route; accepts `doc_name_template` (validated, `null` clears it). |

`getSubmissionDetail` and `listDocuments` need no new routes — the two columns ride along.

---

## 8. Client changes

| File | Change |
| --- | --- |
| `pages/admin/AdminFormDesigner.tsx` | The naming panel (§5.3) next to **Drive Folder ID**, since that is the folder it names into. |
| `components/GenerateDocumentsCard.tsx` | The "Saved to:" line (§4.2a) and the per-row file name (§4.2b). |
| `pages/staff/StaffDocuments.tsx` | The **Folder** column and the file name beside Open (§4.2c), plus the drawer fields (§4.2d). |
| `lib/api.ts` | `previewDocumentName(formId, template)`. |
| `types/index.ts` | `doc_name_template`, `folder_path`, `file_name`. |

---

## 9. Decisions — RESOLVED (2026-11-08)

All six answered. The plan above already reflects them; this table is the record, so a later
reader does not have to reconstruct why the design looks the way it does.

| # | Question | **Decision** | Consequence |
| --- | --- | --- | --- |
| **D1** | Scope of the template | **Per form only.** No global default in Settings. | `doc_name_template` lives on `dbo.forms` and nowhere else. A new form starts `NULL` and must be configured individually if the admin wants anything other than the built-in name. **No `app_settings` row is added**, so there is no second place a name can come from. |
| **D2** | Default for a new form | **Keep today's name.** | `NULL` = `<Submission ID>-<Student Name>-<Course Title>-<Status>`. Every existing form is unaffected by the deploy, and `legacyDocumentName()` stays the fallback path. |
| **D3** | What `{Date}` means | **Submission date.** | `{Date}` reads `submissions.submitted_at`, **not** the generation time — see the warning in §5.2 about the `Date:` label inside the document being a different date on purpose. |
| **D4** | Duplicate suffix style | **`-2`, `-3`, …** | `Amy Anderson-Met-2026-11-08-2`. Chosen over Drive's own ` (2)` because it **sorts next to the original** — `…-2026-11-08`, `…-2026-11-08-2`, `…-2026-11-08-3` stay adjacent in a folder listing, where ` (2)` sorts after every other name. The cost is that a name the app creates looks slightly different from one a person creates by hand in Drive. |
| **D5** | Staff override per document | **No.** | The admin's template is the rule. No `name` column on `documents`, no field in the panel. Revisit only if staff ask. |
| **D6** | Show the folder to parents | **No.** | `folder_path` / `file_name` are returned only to staff/admin viewers — the same rule `attachments` and `links` already follow in `getSubmissionDetail`. |

### 9.1 What D4 changes in §5.6

The suffix is applied **before** the extension-free name is handed to Drive, and the suffixed
name is what gets stored in `documents.file_name`:

```
base   = renderDocumentName(template, ctx)        → "Amy Anderson-Met-2026-11-08"
try 1  = base                                     → taken? 
try 2  = `${base}-2`                              → free → use it, store "…-2026-11-08-2"
```

The existence check is a Drive `files.list` with `name = '<candidate>' and '<parent>' in parents
and trashed = false` — the same query shape `findFolderByName` already uses, so it is one
additional call only in the (rare) case where the first name is taken.

> **Still a warning, not a rule.** The preview keeps telling the admin that a template without
> `{Course Title}` cannot distinguish two rows of one submission — the suffix makes the outcome
> *safe*, not *intended*.

### 9.2 What D1 rules out

Because there is no global fallback, **`getSubmissionDetail` cannot report a name for a form that
has no template** beyond the built-in one. That is fine — the built-in name is well-defined
(§2.2) — but it means the admin panel's "Reset to default" must write `NULL`, never a copy of the
built-in string (§5.3). A materialised copy would freeze today's default into the form and
silently opt it out of any future change to the built-in name.

---

## 10. Verification

- `renderDocumentName()` unit tests: every token; case-insensitive matching; unknown tokens left
  literal **and** reported; empty template → legacy name; sanitization of `/` and `:`.
- A template of `{Student Name}-{Status}-{Date}` produces `Amy Anderson-Met-2026-11-08` for a
  real submission, and the **preview endpoint returns the same string** the generator produces
  (asserted by calling both with the same context).
- Two rows for one submission with a course-less template produce `…-2` on the second, and
  `documents.file_name` matches the file that exists in Drive.
- `{Date}` renders `submissions.submitted_at`, **not** the generation time — asserted with a
  submission dated in November and a generation run in December.
- A form with `doc_name_template = NULL` produces exactly today's name (the D2 no-op).
- A pre-existing row reads `folder_path = NULL` and the UI shows the "not recorded" text rather
  than a recomputed path.
- Live: generate a document, confirm the panel's "Saved to:" line names the school folder, the
  file in Drive carries the configured name, and Copy puts the full path on the clipboard.

---

## 11. Suggested build order

1. **P1 alone** (§4 + §6.2 + the four display surfaces). This answers staff's actual question and
   ships without any admin configuration — small, safe, and immediately useful.
2. **P2 read-only** — `doc_name_template` column, `renderDocumentName()`, used by the generator,
   with the admin editing it as a **plain text box** (UI option A). Includes the `-2` duplicate
   suffix (§9.1), because a template that collides must not silently produce `(1)`.
3. **P2 preview** — the endpoint and the live preview (the part that makes step 2 safe to hand to
   an admin).
4. **P2 chips** — the token buttons.

Steps 1 and 2 are independent; step 3 is what makes step 2 safe to hand to an admin.

> **Not in scope, by decision:** a global default in Settings (D1), a per-document name override
> (D5), and showing the folder to parents (D6).

---


## 12. What shipped (2026-11-08)

Implemented as designed, in the build order above. **21 files, 448 tests pass** (14 new, in
`google/document-name.test.ts`), server and client typecheck clean, client build clean.

**Files created**

- `server/src/google/document-name.ts` — the pure renderer: `DOC_NAME_TOKENS`,
  `renderDocumentName()`, `legacyDocumentName()`, `withDuplicateSuffix()`, `sanitizeFileName()`.
  No imports at all, which is what lets the preview endpoint reuse it verbatim.
- `client/src/components/DocumentNamePanel.tsx` — token chips, live preview, reset to default.
- `client/src/components/CopyPathButton.tsx` — one button, one string, with a textarea fallback
  for insecure origins where `navigator.clipboard` is unavailable.

**Files modified** — `db/schema.ts` (3 columns + 2 interface fields), `db/queries.ts` (read/write
paths, `document_folder_path`, `getLatestSubmissionForForm`), `google/docs.ts` (path recording,
template wiring, `uniqueDocumentName`), `routes/forms.ts` (preview endpoint + PUT forwarding),
`routes/inventory.ts`, `swagger.ts`, `schemas.ts`, and the four client surfaces.

### 12.1 Three bugs found during verification

Worth recording, because each was invisible until something checked it:

1. **The PUT route silently dropped `doc_name_template`.** It validated the field, then never
   forwarded it to `updateForm`. Saving appeared to succeed and stored nothing.
2. **`getForm` did not SELECT the column.** Even after (1) was fixed, the value read back as
   `undefined` — the write worked, the read did not. Found by probing the database directly and
   seeing the value was there all along.
3. **Two mojibake emoji (`📄`, `⚠ï¸`) in the Slack alerts** that the earlier encoding repair missed,
   because 4-byte emoji were not in its search set.

### 12.2 Guards that caught real problems

The repo's own tests rejected three things in the first pass, all correctly:

- `SELECT TOP 1` in shared SQL — libSQL cannot parse it. Now `dialect().selectFirstRow()`.
- An undeclared read of `dbo.submissions` — added to `READ_SITES` with its reason.
- A mounted route with no Swagger entry — documented.

### 12.3 Known limitation

`{Status}` and `{Course Title}` come from the document ROW, which does not exist yet when the
admin is composing a template. The **preview** therefore reads those two from the form's own
answers (`Did Student meet criteria?` / `Next Course in Sequence`), which is exactly what a legacy
row falls back to. For a form that has no such fields — the panel-driven CDM forms — the preview
shows those segments empty, and the real file will carry whatever staff typed. The preview says
which submission it used, so this is visible rather than surprising.

### 12.4 Follow-up: legacy rows showed no name (fixed 2026-11-08)

Reported from the submission page: the Generate Document card showed three completed rows with
**no file name at all**. All 15 documents in the database predate the feature (created 2026-08-30),
so every `file_name` was `NULL`.

The original §4.4 said a backfill was impossible. That was half right — the *folder* is
unknowable, but the *name* is not: Drive holds the file. `getSubmissionDetail` now reads it back
once per legacy row and stores it (§4.4, revised), and the card says **"name not recorded"**
instead of rendering nothing when the Drive read fails.

Verified live: the three rows on `CDM2-00013` now show `CDM2-00013-Brian Williams-Met`, which
matches the actual Drive file names. Their **Course Title stays `—`** — those rows genuinely have
no title stored (they were generated by the retired checkbox, which never captured one), and the
card correctly falls back to the submission's answer, which is also blank on that form.

### 12.5 Follow-up: "Invalid request" on Regenerate (fixed 2026-11-09)

Reported as *"When I click regenerate, it says Invalid request. So I think there needs to be a
default name even if the admin doesn't specify one for the form."*

**The naming default was not the problem** — `NULL` already falls back to the built-in name
(decision D2), and that path was working. The real error, read from `documents.error`:

```
Invalid requests[3].insertText: Insert text requests must specify text to insert.
```

`replacePlaceholders()` pushed an `insertText` request for **every** label, including ones whose
value was empty — and the Google Docs API rejects a batch containing `text: ""` **wholesale**, so
one blank answer failed the entire document.

The trigger was ordinary: a template label whose answer is blank. On these rows `Course Title:`
and `Phase 1 Result:` have no answer, so two of the five mappings were empty. The delete request
had already been guarded against a zero-length range; the insert had not.

Fixed by skipping the insert when the value is empty — the delete alone leaves the label as a
bare `Label:`, which is the intended rendering. Guarded by
`google/docs-placeholders.test.ts`.

**Verified live:** regenerating row 11 now completes, producing
`Brian Williams-Met-2026-08-29-3` — the form's `{Student Name}-{Status}-{Date}` template, with the
`-3` suffix from decision D4 because two files of that name already existed. The recorded
`file_name` matches the file in Drive exactly.

---

## 13. Removing a generated document (2026-11-09)

> *"For items before the change, how can I remove them?"*

**The gap.** Delete was deliberately restricted to rows that have not produced a
document (`status = 'Pending' AND document_id IS NULL`), because the row is the only thing
pointing at its Drive file. That left no way to tidy up a generated row — including the three
identical legacy rows on `CDM2-00013`, and the duplicates the `-2`/`-3` suffix creates by design.

**Shipped.** An admin-only **Remove** action, reached from the pencil on a generated row:

| | |
| --- | --- |
| **Route** | `POST /api/documents/:id/remove` |
| **Gate** | the **Overwrite** capability — the same grant that already means "may replace someone's document" |
| **Effect** | the Drive file is **trashed**, then the row is deleted |

**Decisions taken (confirmed with the user):**

| Question | Choice | Why |
| --- | --- | --- |
| What happens to the Drive file? | **Always trash it** | A row with no file is an orphan; a file with no row is invisible to the app. Trash keeps it recoverable in Drive for 30 days, so a mis-click is undoable. |
| Scope | **Per-row only** | No bulk cleanup. The duplicate-suffix behaviour makes duplicates rare and each one is a deliberate act. |

**Ordering matters.** The file is trashed *first*; the row is deleted only if that succeeds. A
Drive failure answers **502** and leaves the row (and its pointer) intact — keeping the pointer is
the lesser evil than orphaning the file.

**Why `trashDriveFile` and not `deleteDriveFile`.** The attachments path already has a hard-delete
helper, used when an upload succeeded but the row could not be written — there, nothing is
recoverable anyway. Here the file is the work product, so `files.update { trashed: true }` is the
right verb.

**Verified live:** removing row 9 on `CDM2-00013` returned 204, dropped the row count from 4 to 3,
and `files.get` on its Drive id returned `trashed: true` with the name intact.

The drawer also became read-only for generated rows — the inputs are disabled, Save is gone, and
Remove is the only action — because a generated row's inputs are the record of a file that exists.

---

## 14. "Generate all" on the Documents page (2026-11-17)

> *"On the Documents screen, can you add a button next to Refresh that reads
> 'Generate all'. This is only for Pending items and will generate all of the
> documents one by one."*

**Shipped** in `client/src/pages/staff/StaffDocuments.tsx` — no server change; it drives the
existing `POST /api/documents/:id/generate` per row.

| # | Requirement |
| --- | --- |
| **R20** | A **Generate all** button sits next to **Refresh**. |
| **R21** | It appears **only on the Pending tab** — not on Completed. |
| **R22** | It generates every eligible pending row, **one at a time**. |

Decisions taken:

| Question | Choice | Why |
| --- | --- | --- |
| Sequential or parallel? | **Sequential** | Each generation copies a template and edits a Google Doc. Twenty at once would hammer the Drive/Docs API, and a 429 partway through would leave no record of which rows went. One at a time also allows honest progress ("Generating 3 of 12…"). |
| Which rows count as "pending"? | `status = 'Pending' AND document_id IS NULL` | A `Failed` row has **used up its one shot** (google-doc.md §16.2 R11), so asking would collect a 403 per row. Those are left for the admin override. |
| What if one fails? | Record it, **continue** | One bad row must not strand the other eleven. The failures are listed by submission id and course after the run, and the list reloads either way. |
| Hidden or disabled on Completed? | **Hidden** | It acts on pending rows; offering it while looking at Completed would generate documents the operator cannot see. |

The button is also **disabled** when nothing is eligible, so it never looks live and then does
nothing, and it shows live progress while the run is in flight.

**Verified live:** on Pending the header reads `Generate all` + `Refresh`; on Completed only
`Refresh`; switching back restores it.

---

## 15. The grid marker means "has a generated document" (2026-11-17)

> *"Previously, where there was an attachment a paperclip icon shows up. However, I
> would like the paperclip icon to be linked to if a document is Generated, and not an
> Attachment."*

**Shipped.** The marker beside the student name in the Submissions grid now means **a document
has been generated**, not "has an attachment or a link".

| | Before | After |
| --- | --- | --- |
| Question | `submission_attachments` OR `submission_links` | `documents` with `document_id IS NOT NULL` |
| Icon | paperclip | document (`FileText`) |
| Field | `has_attachments` | `has_document` |
| Tooltip | "This submission has attachments or links" | "A document has been generated for this submission" |

**★ `document_id IS NOT NULL` is the load-bearing part.** A `Pending` row is a *request* for a
document, not a document — marking it would put the icon on a submission whose document does not
exist yet, which is the opposite of what the marker is for. A `Failed` row is likewise excluded,
because nothing was produced.

**Renamed rather than repurposed.** `has_attachments` → `has_document` throughout (dialect method,
`SubmissionRow`, the grid). Leaving the old name on a flag that now answers a different question is
exactly the kind of drift that makes a future reader trust the wrong field.

**Verified live:** 8 of 27 submissions carry the marker, and `GET /api/submissions` returns
`has_document: true` for exactly those 8. Rows with attachments but no generated document now
correctly show **no** marker.

> **Note:** the attachments feature still has its own marker semantics documented in
> `staff-attachments.md` §3.7. That section now describes history, not current behaviour — the
> marker it introduced has been re-pointed here.

---

## 16. Generate all: confirmation, Status panel, polling and Stop (2026-12-05)

> *"Yes, add a Status button and polling. Also, a confirmation such as 'Are you sure? This will
> generate all documents one at a time. However, you can cancel at any time during the run.'"*

**Shipped** in `client/src/pages/staff/StaffDocuments.tsx` — still no server change. It builds on
§14 and closes the three gaps that section left open: no confirmation, no way to stop, and no
progress beyond the button label.

| # | Requirement |
| --- | --- |
| **R23** | **Generate all** opens a confirmation before any work starts. |
| **R24** | A **Status** button reports the run — progress, and each row's outcome. |
| **R25** | The page **polls** while a run is in flight, so row badges and the panel move on their own. |
| **R26** | The run can be **stopped** at any time. |

Decisions taken:

| Question | Choice | Why |
| --- | --- | --- |
| What does the confirmation say? | *"Are you sure? This will generate N pending documents one at a time. However, you can cancel at any time during the run."* | A run copies real files into Drive, so it is never one click away — and the operator is told up front that it is reversible. |
| Where does Status appear? | **Both tabs**, once a run exists | A run started on Pending is still worth watching after the operator switches to Completed. Hidden before the first run, so it never opens an empty panel. |
| Poll or push? | **Poll** every 2s | Each `generate` is fire-and-forget server-side, so the row's final status only exists in the database. A poll is the smallest thing that can learn it, and 2s matches how long a generation actually takes. |
| How does Stop reach the loop? | A **ref**, not state | `generateAll` closes over the render that started it, so a state read inside the loop would never see the click. |
| What does Stop do to the row in flight? | **Nothing** — it finishes | The server cannot abort a copy already under way. Stop prevents the *next* row from starting, and the panel says "Stopped" rather than pretending the last row was cancelled. |
| What happens to rows never started? | Stay **Pending** | They are untouched, so the next run picks them up. |

**Verified live:** a 7-row run went Pending → all Completed with the panel and badges updating on
their own ("Finished — 7 of 7 generated"). A 6-row run stopped immediately after the first
dispatch ended "Stopped — 1 of 6 generated", with the other 5 still Pending and never sent.

> *"For items before the change, how can I remove them?"*

**The gap.** Delete was deliberately restricted to rows that have not produced a
document (`status = 'Pending' AND document_id IS NULL`), because the row is the only thing
pointing at its Drive file. That left no way to tidy up a generated row — including the three
identical legacy rows on `CDM2-00013`, and the duplicates the `-2`/`-3` suffix creates by design.

**Shipped.** An admin-only **Remove** action, reached from the pencil on a generated row:

| | |
| --- | --- |
| **Route** | `POST /api/documents/:id/remove` |
| **Gate** | the **Overwrite** capability — the same grant that already means "may replace someone's document" |
| **Effect** | the Drive file is **trashed**, then the row is deleted |

**Decisions taken (confirmed with the user):**

| Question | Choice | Why |
| --- | --- | --- |
| What happens to the Drive file? | **Always trash it** | A row with no file is an orphan; a file with no row is invisible to the app. Trash keeps it recoverable in Drive for 30 days, so a mis-click is undoable. |
| Scope | **Per-row only** | No bulk cleanup. The duplicate-suffix behaviour makes duplicates rare and each one is a deliberate act. |

**Ordering matters.** The file is trashed *first*; the row is deleted only if that succeeds. A
Drive failure answers **502** and leaves the row (and its pointer) intact — keeping the pointer is
the lesser evil than orphaning the file.

**Why `trashDriveFile` and not `deleteDriveFile`.** The attachments path already has a hard-delete
helper, used when an upload succeeded but the row could not be written — there, nothing is
recoverable anyway. Here the file is the work product, so `files.update { trashed: true }` is the
right verb.

**Verified live:** removing row 9 on `CDM2-00013` returned 204, dropped the row count from 4 to 3,
and `files.get` on its Drive id returned `trashed: true` with the name intact.

The drawer also became read-only for generated rows — the inputs are disabled, Save is gone, and
Remove is the only action — because a generated row's inputs are the record of a file that exists.

---
