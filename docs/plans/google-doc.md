# Google Document Generation — Implementation Plan

> **Status:** Implemented (2026-08-29) · **Revised 2026-11-06 — multi-document
> panel (§16) is IMPLEMENTED.** Generation is now an explicit, **one-shot** action
> on each row of a "Generate Document" panel; only an admin may generate a row
> again. Read §16 first; §1–§3, §6–§9 and §13 are marked where they are superseded.
> **Date:** 2026-08-29 (rev. 2026-11-06)
> **Goal:** A staff member opens a submission and works in a dedicated
> **"Generate Document"** panel. There they add **one row per document they
> need** (a **Course Title** they type, plus a **Status** such as `Met` /
> `Not Met`), and **Generate** any row on its own. Each generation creates a
> **Google Doc** from the existing template, fills its **inline `Label:`**
> placeholders, and records the result against that row in the **`Documents`**
> table.

> **★ Read §16 first if you are implementing.** Sections 1–15 describe the
> shipped single-document design (one staff-only "Generate document" checkbox →
> at most one doc per submission). §16 replaces the trigger, the data model and
> the panel UI with the multi-row design the brief in §16.1 asks for; everything
> that is *not* named in §16.4 (the Google plumbing in §4, the label mapping in
> §5, the PDF export, the settings gate) is unchanged and still authoritative.

---

## 0. What changed vs. the earlier draft

This plan supersedes `docs/features/create-doc.md`. Three decisions were made:

1. **Inline `Label:` placeholders**, NOT `{{FieldLabel}}` tokens. The template
   (`_Phase I Template (do not delete)`) is authored as plain paragraphs such as
   `Student Name:`, `School Name:`, `Course Title:`, `Phase 1 Result:`. The
   replacement logic appends the answer value **after** the matching `Label:`
   rather than swapping a `{{...}}` token.
2. **OAuth client + refresh-token grant**, NOT a service account. The app
   authenticates via `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` /
   `GOOGLE_REFRESH_TOKEN` (verified working against the live shared drive).
3. **Shared drive is on.** `GOOGLE_IS_SHARED_DRIVE=true` — every Drive call must
   pass `supportsAllDrives: true` and use the folder id in a shared drive.

### Verified credentials (already tested live)
- OAuth refresh token → access token ✅
- Read template doc (`1WWV6DZLxCmIsNVkLQD6rMhz3NJ-GS1-Pz0qkqaRyj8s`) ✅
- Read shared-drive folder (`0AMopBbRk6De5Uk9PVA`) ✅
- `drive.files.copy` into the folder ✅
- `documents.batchUpdate` (`replaceAllText`) ✅

---

## 1. Purpose

> **Superseded by §16 (2026-11-06).** The trigger described here — one staff-only
> checkbox per submission — is replaced by the multi-row **Generate Document**
> panel. This section is kept because §4, §5 and §10 still describe the Google
> side exactly as it runs today.

Staff reviewing a submission can tick a per-submission staff-only checkbox,
**"Generate document"**. On save, the app:

1. Creates a row in a new `dbo.documents` table (`Pending`).
2. Copies the Google Doc template into the target Drive folder.
3. Fills the **inline `Label:`** placeholders from the submission's answers.
4. Stores the Google Doc id and sets status to `Completed` (or `Failed` + error).

This keeps a permanent, auditable record of every generated document per
submission — who generated it, when, and the final Google Doc id.

---

## 2. New table: `dbo.documents`

Matches the existing SQL Server idioms in `server/src/db/schema.ts`.

### 2.1 Columns

| Column             | Type                                      | Notes                                          |
| ------------------ | ----------------------------------------- | ---------------------------------------------- |
| `id`               | `INT IDENTITY(1,1) PRIMARY KEY`           | Surrogate PK.                                  |
| `submission_id`    | `INT NOT NULL`                            | FK → `dbo.submissions(id)` `ON DELETE CASCADE`. |
| `document_id`      | `NVARCHAR(512) NULL`                      | Google Doc id. `NULL` while `Pending`.         |
| `status`           | `NVARCHAR(20) NOT NULL DEFAULT 'Pending'` | `CHECK (status IN ('Pending','Completed','Failed'))`. |
| `created_by`       | `INT NULL`                                | FK → `dbo.users(id)` `ON DELETE SET NULL`.     |
| `created_at`       | `DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()` | `DateCreated`.                              |
| `updated_at`       | `DATETIME2 NOT NULL DEFAULT SYSUTCDATETIME()` | Last change (for retries).                  |
| `error`            | `NVARCHAR(MAX) NULL`                      | Reason for `Failed`.                           |

### 2.2 DDL (idempotent — appends to `DDL_STATEMENTS`)

```sql
IF OBJECT_ID('dbo.documents', 'U') IS NULL
CREATE TABLE dbo.documents (
  id            INT IDENTITY(1,1) PRIMARY KEY,
  submission_id INT NOT NULL,
  document_id   NVARCHAR(512) NULL,
  status        NVARCHAR(20) NOT NULL CONSTRAINT DF_documents_status DEFAULT 'Pending'
                CHECK (status IN ('Pending','Completed','Failed')),
  created_by    INT NULL,
  created_at    DATETIME2 NOT NULL CONSTRAINT DF_documents_created_at DEFAULT SYSUTCDATETIME(),
  updated_at    DATETIME2 NOT NULL CONSTRAINT DF_documents_updated_at DEFAULT SYSUTCDATETIME(),
  error         NVARCHAR(MAX) NULL,
  CONSTRAINT FK_documents_submission FOREIGN KEY (submission_id) REFERENCES dbo.submissions(id) ON DELETE CASCADE
);
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name='FK_documents_creator')
  ALTER TABLE dbo.documents ADD CONSTRAINT FK_documents_creator
    FOREIGN KEY (created_by) REFERENCES dbo.users(id) ON DELETE SET NULL;
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_documents_submission')
  CREATE INDEX IX_documents_submission ON dbo.documents(submission_id);
```

> **Cascade note:** `documents → submissions` is the child side (documents depends
> on submissions), so no "multiple cascade paths" error arises. `documents → users`
> uses `SET NULL` to avoid blocking user deletes. `submission_values.field_id →
> form_fields` stays `NO ACTION` (unchanged).

### 2.3 Typed row interface + status enum (in `schema.ts`)

```ts
export const DOCUMENT_STATUS = ["Pending", "Completed", "Failed"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUS)[number];

export interface Document {
  id: number;
  submission_id: number;
  document_id: string | null;
  status: DocumentStatus;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
  error: string | null;
}
```

---

## 3. Trigger point

> **Superseded by §16.5–§16.6 (2026-11-06).** The trigger is now the per-row
> **Generate** button (`POST /api/documents/:id/generate`); `maybeGenerateDocument`
> and the staff-save hook are removed. What survives from this section is the
> *reason* the hook had to be tolerant (a fire-and-forget job must never break the
> save) and the `Number(...)` comparison lesson below, which still applies to any
> id comparison in the new routes.

The trigger is the **staff-only save** of the submission's answers — the existing
`PUT /api/submissions/:publicId/values` in `server/src/routes/submissions.ts`
(handler `handleSaveStaff` in the client).

The route already resolves the submission and enforces staff/admin + school
ownership. We hook generation **after** `updateSubmissionValues(...)` succeeds,
and only when the save was an explicit staff-only batch.

### 3.1 Idempotent guard (approach B)

Do **not** regenerate on every save. The documents service checks: if a
`Pending`/`Completed` row already exists for this submission, skip; otherwise
create one. This tolerates re-saves without duplicate docs and needs no extra
pre-read.

### 3.2 Locating the "Generate document" field

The checkbox is a **staff-only** field of `type = "checkbox"` whose label is
**"Generate document"**. Find it from the form's field list:

```ts
const fields = await listFormFields(submission.form_id);
const gen = fields.find(
  (f) => f.staff_only && f.type === "checkbox" && f.label.trim().toLowerCase() === "generate document"
);
```

### 3.3 Deciding whether to generate

Use the **submitted answer for that field_id** (fire the generation only if the
checkbox value is non-empty):

```ts
function readCheckbox(value: string | number | boolean | string[] | null): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value === null || value === undefined) return false;
  const s = String(value);
  return s !== "" && s !== "0" && s !== "false";
}
```

In the route handler, after `updateSubmissionValues`, call
`maybeGenerateDocument(submission, req.user!.id)`:
- If no `gen` field exists, no-op.
- If `readCheckbox` of the saved value is false, no-op.
- Otherwise, call `generateDocument(submission.id, req.user!.id)` (idempotent).

> The "Generate document" checkbox on form **CDM2** is field id **36**, options
> `["Yes"]`. Matching by **label** keeps the logic form-agnostic.

---

## 4. Google Docs integration — `server/src/google/docs.ts`

Authenticated as an **OAuth client using a refresh-token grant** (not a service
account). All Drive calls pass `supportsAllDrives: true`.

```ts
import { google } from "googleapis";
import { env } from "../config/env.js";

let authClient: ReturnType<typeof google.auth.OAuth2> | null = null;

export function getAuth() {
  if (!authClient) {
    authClient = new google.auth.OAuth2(
      env.google.clientId,
      env.google.clientSecret
    );
    authClient.setCredentials({ refresh_token: env.google.refreshToken });
  }
  return authClient;
}

const SCOPE = [
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/drive",
];
```

### 4.1 Copy the template

Documents are saved into a **per-school subfolder** of the configured Drive
parent (e.g. "WCPSS/Documents/Broughton High School"). The folder is created on
first use and reused thereafter. The file name follows the convention
`<Submission ID>-<Student Name>-<Did Student meet criteria?>`, e.g.
`CDM2-00001-Amy Anderson-Met`.

```ts
// Resolve (create if needed) a per-school folder under the Drive parent.
async function ensureSchoolFolder(drive, schoolName) {
  if (!env.google.docFolderId) return null;
  if (!schoolName) return env.google.docFolderId;
  const folderName = schoolName.trim();
  if (!folderName) return env.google.docFolderId;
  const existing = await findFolderByName(drive, folderName, env.google.docFolderId);
  if (existing) return existing;
  const res = await drive.files.create({
    requestBody: {
      name: folderName,
      mimeType: "application/vnd.google-apps.folder",
      parents: [env.google.docFolderId],
    },
    supportsAllDrives: env.google.isSharedDrive,
    fields: "id, name",
  });
  return res.data.id ?? null;
}

export async function copyTemplate(name: string, parentId: string | null): Promise<string> {
  const drive = google.drive({ version: "v3", auth: getAuth() });
  const res = await drive.files.copy({
    fileId: env.google.docTemplateId,
    requestBody: {
      name: sanitizeFileName(name),
      ...(parentId ? { parents: [parentId] } : {}),
    },
    supportsAllDrives: env.google.isSharedDrive,
  });
  return res.data.id!;
}
```

### 4.2 Fill inline `Label:` placeholders (the key logic)

The template uses **inline label-dot pairs**, e.g. `Student Name:`. We scan the
copy's paragraphs; for each paragraph whose text contains a known label, replace
the value **after** the colon with the answer.

```ts
export async function replacePlaceholders(
  docId: string,
  mappings: { label: string; value: string }[]
): Promise<void> {
  const docs = google.docs({ version: "v1", auth: getAuth() });
  const doc = await docs.documents.get({ documentId: docId });
  const requests = [];

  for (const el of doc.data.body?.content ?? []) {
    const para = el.paragraph;
    if (!para) continue;
    const text = (para.elements ?? [])
      .map((e) => e.textRun?.content ?? "")
      .join("");

    for (const m of mappings) {
      const idx = text.toLowerCase().indexOf(`${m.label.toLowerCase()}:`);
      if (idx === -1) continue;

      const valueStart = idx + m.label.length + 1; // after "Label:"
      // Replace from just after the colon to the end of the paragraph text.
      requests.push({
        deleteContentRange: {
          range: {
            startIndex: el.startIndex! + valueStart,
            endIndex: el.endIndex! - 1, // keep trailing newline
          },
        },
      });
      requests.push({
        insertText: {
          location: { index: el.startIndex! + valueStart },
          text: m.value,
        },
      });
      break; // one replacement per paragraph
    }
  }

  if (requests.length > 0) {
    await docs.documents.batchUpdate({
      documentId: docId,
      requestBody: { requests },
    });
  }
}
```

> **Important:** The simple `replaceAllText` approach from the earlier draft does
> **not** work with inline label-dot pairs — the value after the colon is variable
> text, not a fixed `{{token}}`. We must compute string ranges from the paragraph
> indices. The implementation should **trim** existing whitespace after `:`,
> preserve the trailing paragraph newline, and handle a label whose paragraph has
> already been edited.

### 4.3 Putting it together — `generateDocument`

```ts
export async function generateDocument(submission, values, createdBy) {
  const mappings = buildLabelMappings(submission, values); // see §5

  // Per-school folder + `<Submission ID>-<Student Name>-<Did Student meet criteria?>` name.
  const school = submission.school_id ? await getSchool(submission.school_id) : null;
  const schoolName = school?.name ?? null;
  const drive = google.drive({ version: "v3", auth: getAuth() });
  const parentId = await ensureSchoolFolder(drive, schoolName);
  const docName = buildDocumentName(submission.public_id, values);

  const docId = await copyTemplate(docName, parentId);
  await replacePlaceholders(docId, mappings);
  return docId;
}
```

---

## 5. Label → value mapping

> **Revised by §16.4 (2026-11-06).** `Course Title:` and `Phase 1 Result:` now
> read the **document row's own** `course_title` / `report_status` — the values
> staff typed in the Generate Document panel — instead of the form's
> `Next Course in Sequence` / `Did Student meet criteria?` fields. The table below
> is the fallback still used for rows created under the old checkbox design.

The template's inline labels and their **confirmed** answer sources are:

| Template label | Source | Notes |
| -------------- | ------ | ----- |
| `Date:` | **Generation time** (when the doc is created / the checkbox is checked) | Format `M/D/YY h:MMAM`, e.g. `8/29/26 3:00PM`. NOT the submission timestamp. |
| `Student Name:` | Submission answer — field labeled **`Student Name`** | Parent (non-staff) field. |
| `School Name:` | Submission answer — field labeled **`School`** | Parent (non-staff) field. |
| `Course Title:` | Staff-only field labeled **`Next Course in Sequence`** | E.g. `Math II`. |
| `Phase 1 Result:` | Staff-only field labeled **`Did Student meet criteria?`** | E.g. `Met` / `Not Met`. |

> The template also contains static paragraphs (`Definition of MET and NOT MET:`
> and the MET / NOT MET definitions) that are **not** replaced — they are boilerplate.

### 5.1 Mapping builder

Build `mappings` by matching the template label to the **field label** in the
submission's answers. Match case-insensitively and tolerantly:

```ts
const LABEL_TO_FIELD: Record<string, string> = {
  "Student Name": "Student Name",
  "School Name": "School",
  "Course Title": "Next Course in Sequence",
  "Phase 1 Result": "Did Student meet criteria?",
};

function buildLabelMappings(
  submission: SubmissionDetail,
  values: { field_id: number; field_label: string; value: string | number | boolean | string[] | null }[]
): { label: string; value: string }[] {
  const toText = (v: string | number | boolean | string[] | null): string =>
    Array.isArray(v) ? v.join(", ") :
    v === null || v === undefined ? "" :
    String(v);

  const byLabel = new Map(values.map((v) => [v.field_label.trim().toLowerCase(), v.value]));

  return Object.entries(LABEL_TO_FIELD).map(([label, field]) => {
    const value = byLabel.get(field.trim().toLowerCase());
    return { label, value: toText(value ?? null) };
  });
}
```

### 5.2 The `Date:` value

`Date:` is **not** an answer field. It's the generation time. Format the current
local time as `M/D/YY h:MMAM` (e.g. `8/29/26 3:00PM`), appended as an extra mapping:

```ts
const now = new Date();
const dateLabel = formatShortDate(now); // "8/29/26 3:00PM" — helper TBD
mappings.push({ label: "Date", value: dateLabel });
```

> The `date the document was created / when the user checks Generate document`
> semantics mean we use **generation time**, not `submission.submitted_at`.

---

## 6. New query helpers — `server/src/db/documents.ts`

Follows the `queries.ts` conventions (uses `execute`, `executeInTransaction`).

```ts
export async function createDocument(submissionId: number, createdBy: number): Promise<Document> {
  const rows = await execute<Document>(
    `INSERT INTO dbo.documents (submission_id, created_by)
     OUTPUT INSERTED.id, INSERTED.submission_id, INSERTED.document_id,
            INSERTED.status, INSERTED.created_by, INSERTED.created_at,
            INSERTED.updated_at, INSERTED.error
     VALUES (@submissionId, @createdBy)`,
    { submissionId, createdBy }
  );
  return rows[0];
}

export async function getDocumentBySubmission(submissionId: number): Promise<Document | null> {
  const rows = await execute<Document>(
    "SELECT * FROM dbo.documents WHERE submission_id = @submissionId",
    { submissionId }
  );
  return rows[0] ?? null;
}

export async function listDocuments(submissionId: number): Promise<Document[]> {
  return execute<Document>(
    "SELECT * FROM dbo.documents WHERE submission_id = @submissionId ORDER BY created_at DESC",
    { submissionId }
  );
}

export async function updateDocumentStatus(
  id: number, status: DocumentStatus, documentId: string | null, error: string | null
): Promise<Document> {
  const rows = await execute<Document>(
    `UPDATE dbo.documents
     SET status = @status, document_id = @documentId, error = @error, updated_at = SYSUTCDATETIME()
     OUTPUT INSERTED.id, INSERTED.submission_id, INSERTED.document_id,
            INSERTED.status, INSERTED.created_by, INSERTED.created_at,
            INSERTED.updated_at, INSERTED.error
     WHERE id = @id`,
    { id, status, documentId, error }
  );
  return rows[0];
}
```

---

## 7. Orchestrator

```ts
export async function maybeGenerateDocument(submissionId: number, createdBy: number): Promise<void> {
  // Idempotent: skip if a Pending/Completed row already exists.
  const existing = await getDocumentBySubmission(submissionId);
  if (existing && existing.status !== "Failed") return;

  let doc: Document;
  const pending = existing ?? await createDocument(submissionId, createdBy);
  doc = pending;

  try {
    const detail = await getSubmissionDetailForDoc(submissionId); // ids + values
    const docId = await copyTemplate(detail.public_id);
    await replacePlaceholders(docId, buildLabelMappings(detail));
    await updateDocumentStatus(doc.id, "Completed", docId, null);
  } catch (err) {
    await updateDocumentStatus(doc.id, "Failed", null, (err as Error).message);
    // Fire-and-forget: do NOT rethrow — the staff save already returned 200.
  }
}
```

---

## 8. API surface

> **Superseded by §16.6 (2026-11-06).** The staff-save trigger row is gone; the
> document routes are now `POST /api/documents`, `PUT /api/documents/:id` and
> `POST /api/documents/:id/generate`, alongside the retry/regenerate/PDF routes
> listed here.

| Method | Route | Auth | Purpose |
| ------ | ----- | ---- | ------- |
| `PUT` | `/api/submissions/:publicId/values` | staff/admin | Existing trigger — calls `maybeGenerateDocument` after a staff-only save. |
| `GET` | `/api/submissions/:publicId/documents` | staff/admin | List document rows for a submission. |
| `POST` | `/api/documents/:id/retry` | staff/admin | Re-attempt a `Failed`/`Pending` doc. |

### 8.1 New router — `server/src/routes/documents.ts`

```ts
export const documentsRouter = Router();
documentsRouter.post("/:id/retry", requireAuth, requireRoles("staff", "admin"), async (req, res, next) => {
  // resolve doc, validate ownership, set Pending, re-run orchestrator
});
```

Mount in `server/src/index.ts`:

```ts
app.use("/api/documents", documentsRouter);
```

---

## 9. Client UI

> **Superseded by §16.8 (2026-11-06).** The document lines no longer live inside
> the Staff-only fields card; they are the standalone **Generate Document** card
> between Staff-only fields and Attachments. The types and API helpers below are
> still the right shape and are extended in §16.10.

### 9.1 `client/src/types/index.ts`

```ts
export type DocumentStatus = "Pending" | "Completed" | "Failed";
export interface Document {
  id: number;
  submission_id: number;
  document_id: string | null;
  status: DocumentStatus;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  error: string | null;
}
```

### 9.2 `client/src/lib/api.ts`

```ts
export async function listDocuments(publicId: string): Promise<Document[]> {
  return apiRequest(`/api/submissions/${publicId}/documents`);
}
export async function retryDocument(id: number): Promise<Document> {
  return apiRequest(`/api/documents/${id}/retry`, { method: "POST", auth: true });
}
```

### 9.3 `StaffSubmissionDetail.tsx`

- After `handleSaveStaff`, call `listDocuments(publicId)` and render a small
  **status badge** next to the "Generate document" field (Pending / Completed /
  Failed).
- When `Completed`, render a link:
  `https://docs.google.com/document/d/{document_id}/edit`.
- When `Failed`, render a **Retry** button that calls `retryDocument(id)`.

---

## 10. `.env` / `env.ts`

Already implemented (verified working). No further changes needed.

```env
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REFRESH_TOKEN=...
GOOGLE_GRANT_TYPE=refresh_token
GOOGLE_DOC_TEMPLATE_ID=1WWV6DZLxCmIsNVkLQD6rMhz3NJ-GS1-Pz0qkqaRyj8s
GOOGLE_DOC_FOLDER_ID=0AMopBbRk6De5Uk9PVA
GOOGLE_IS_SHARED_DRIVE=true
```

`env.google` exposes `clientId`, `clientSecret`, `refreshToken`, `grantType`,
`docTemplateId`, `docFolderId`, `isSharedDrive`. The old `GOOGLE_SERVICE_ACCOUNT_*`
vars are now unused.

---

## 11. Files to create / modify

**Create**
- `server/src/google/docs.ts` — Google client + `copyTemplate` / `replacePlaceholders` / orchestrator.
- `server/src/db/documents.ts` — document row helpers.
- `server/src/routes/documents.ts` — `GET /documents`, `POST /:id/retry`.
- `docs/plans/google-doc.md` — **this plan**.

**Modify**
- `server/src/db/schema.ts` — `dbo.documents` DDL + `Document` interface + `DOCUMENT_STATUS`.
- `server/src/db/queries.ts` — any shared reads (e.g. `listSubmissionValues` used by orchestrator).
- `server/src/routes/submissions.ts` — hook `maybeGenerateDocument` into `PUT /values`; add `GET /:publicId/documents`.
- `server/src/index.ts` — mount `documentsRouter`.
- `server/src/config/env.ts` — already done.
- `server/src/schemas.ts` — any retry body schema.
- `server/src/swagger.ts` — document the new endpoints.
- `client/src/types/index.ts` — `Document`, `DocumentStatus`.
- `client/src/lib/api.ts` — `listDocuments`, `retryDocument`.
- `client/src/pages/staff/StaffSubmissionDetail.tsx` — status badge + link + retry.
- `client/package.json` / `server/package.json` — `googleapis` is already added.

---

## 12. Open questions (need user input)

✔ **Label → answer mapping — RESOLVED.** See §5 — `Date:` = generation time,
`Student Name:` = `Student Name`, `School Name:` = `School`, `Course Title:` =
`Next Course in Sequence`, `Phase 1 Result:` = `Did Student meet criteria?`.

1. **Failure UX.** On `Failed`, show a manual **Retry** button, or silently sweep in
   the background? Default for MVP: manual Retry.
2. **Access control on generated docs.** Keep them private to the authored OAuth
   Google account (staff open via the in-app link + a shared/anyone-with-link
   permission), or share with a school Drive? Default: copy is private to the
   account; set a "reader" sharing permission so the link works for staff.
3. **Blocking vs. fire-and-forget.** Default: **fire-and-forget** — the staff save
   returns `200` immediately, and the doc is `Pending` until the Google call
   completes.

---

## 13. Verification

> **Superseded by §16.11 (2026-11-06).** Kept as the baseline checks that still
> apply (typechecks, live-DB row, template filling, failure handling).

- Server + client typechecks pass.
- Against live Azure SQL: after a staff-only save with "Generate document"
  checked, `GET /api/submissions/:publicId/documents` returns a row; after the
  Google call, `document_id` is populated and `status = 'Completed'`.
- The generated Google Doc exists in the shared drive folder and contains the
  filled inline `Label:` values on a fresh copy.
- If Google creds are missing/invalid, the row is `Failed` with a message and the
  staff save still returns `200`.
- End-to-end on a browser: check "Generate document" → Save staff fields →
  badge shows `Pending` then `Completed`, and the doc link opens.

---

## 16. Revised design — the multi-document panel (2026-11-06)

> **Status:** Proposed — supersedes §1–§3, §6–§9 and §13 of this plan where they
> disagree. The Google plumbing (§4), the label mapping (§5), the PDF export and
> the `documents_link` gate survive unchanged.

### 16.1 What was asked

> *"Right now, one document is generated when staff selects generate document
> from a staff only field. However, staff need to be able to generate more than
> one document. What I propose is a new panel below Staff Fields but above
> Attachments titled 'Generate Document' (but only if enabled in Settings).
> Staff can click 'Add Pending' and can enter a Course Title such as 'Math I',
> and select a Status, such as 'Met/Not Met', and Save. Once saved a toggle
> button will appear to the right on that row with the column title 'Generate'.
> If they generate the document, the toggle will disappear and the 'View PDF'
> button will appear. They can do this for more than one document but each time
> the Title is whatever text they want to enter, like 'Spanish I'. Each toggle
> can generate the document for its own row only."*

> *"Staff can only generate the document once. Only an admin can override."*

Restated as requirements:

| # | Requirement |
| --- | --- |
| **R1** | A new card titled **"Generate Document"** sits **below Staff-only fields** and **above Attachments** on the submission detail page. |
| **R2** | The card is rendered **only when the feature is enabled in Settings**. |
| **R3** | **"Add Pending"** adds a new row to the panel. The row takes a **Course Title** (free text, e.g. `Math I`, `Spanish I`) and a **Status** (a `Met` / `Not Met` choice). |
| **R4** | The row is **saved** before it can be generated — a row that exists only in the browser has no **Generate** control. |
| **R5** | A saved, not-yet-generated row shows a **Generate** control in a column headed **"Generate"**, at the right-hand end of the row. |
| **R6** | Pressing **Generate** generates **only that row's** document. The **Generate** control then disappears and a **"View PDF"** control appears in its place. |
| **R7** | A submission may hold **any number of rows**, each producing its own document. |
| **R8** | The **Course Title** is whatever text staff type — it is **not** read from a form field. |
| **R9** | The **Status** feeds the template's `Phase 1 Result:` label (`Met` / `Not Met`). |
| **R10** | The old trigger — a staff-only checkbox labelled "Generate document" that generated one doc on save — **goes away**. |
| **R11** | A row is generated **once**. After that only an **admin** may generate it again (override); staff lose the control entirely. See §16.2. |

**Why the old design cannot simply be extended.** It is idempotent *by
submission*: `generateDocument()` returns early if any `Pending`/`Completed` row
exists (`server/src/google/docs.ts`, §7 of this plan), and `documents` has no
notion of *which* document a row is. Two rows would therefore be two rows for
one doc — the second Generate would silently do nothing. Both the table and the
orchestrator have to become row-scoped (§16.3, §16.5).

### 16.2 The states of a row

The panel is a small state machine per row. This is the whole UI contract:

| Row state | How it is reached | Course Title | Status | Right-hand control |
| --- | --- | --- | --- | --- |
| **Draft** (unsaved) | "Add Pending" | editable input | editable select | **Save** / **Cancel** |
| **Pending** (saved, no doc) | **Save** on a draft | read-only text | read-only text | **Generate** |
| **Generating** | **Generate** pressed | read-only text | read-only text | spinner, disabled |
| **Completed** | Google call succeeded | read-only text | read-only text | **View PDF** (staff, admin: + **Regenerate**) |
| **Failed** | Google call failed | read-only text | read-only text | **Retry** (staff, admin: + **Regenerate**) (+ error text below the row) |

The brief names two of these ("toggle" and "View PDF"); the other three are the
states the existing code already has to handle (`Pending`/`Failed` rows and the
poll that advances them), kept so a failure is never a dead end.

> **"Toggle"** is read as **an action button that fires once**, not a switch that
> stays on: R6 says it *disappears* when used, and a control that vanishes cannot
> be a toggle. It is rendered as a small pill button labelled **Generate** in the
> **Generate** column — the same visual weight as the existing `View PDF` /
> `Retry` badge buttons on this page, so the two states are the same shape in the
> same place.

#### One generation per row; only an admin may override (R11)

> *"Staff can only generate the document once. Only an admin can override."*

Generation is **one-shot**. Once a row has been generated — `Completed`, or
`Failed` after an attempt — a **staff** member can no longer generate it again;
the row is a record of a document that now exists, and the only staff action is
**View PDF**. An **admin** may override and generate it again, which makes a
fresh copy from the row's current inputs.

| Actor | Row is `Pending` (never generated) | Row is `Completed` | Row is `Failed` |
| --- | --- | --- | --- |
| **Staff** | **Generate** | **View PDF** only | **View PDF** only if a `document_id` exists; otherwise nothing — an admin must override |
| **Admin** | **Generate** | **View PDF** + **Regenerate** | **Retry** + **Regenerate** |

"Generated" is decided by `document_id IS NOT NULL OR status <> 'Pending'`, i.e.
an attempt was made — a `Failed` row has been *used up* too, because the failure
is usually the Drive folder or the credentials, and a staff member retrying it
forever is not a workflow. The server enforces this (`403` for a non-admin on a
used-up row); the client only decides which control to draw. There is no extra
column: `status` + `document_id` already carry the fact.

### 16.3 Data model — `dbo.documents` gains two columns

One row **is** one pending document from the moment it is saved, so the row
carries its own inputs. No second table is needed.

| Column | Type | Notes |
| --- | --- | --- |
| `course_title` | `NVARCHAR(200) NULL` | What staff typed. `NULL` on rows created by the old checkbox (kept for history). |
| `report_status` | `NVARCHAR(20) NULL` | `Met` / `Not Met`. **Not** called `status` — that column already exists and means `Pending`/`Completed`/`Failed`. |

`document_id`, `status`, `created_by`, `created_at`, `updated_at` and `error`
keep their current meaning; `status` now defaults to **`Pending`** because a row
is created by a save, not by a tick.

#### DDL — appended to `DDL_STATEMENTS` in `server/src/db/schema.ts` (idempotent)

```sql
IF COL_LENGTH('dbo.documents', 'course_title') IS NULL
  ALTER TABLE dbo.documents ADD course_title NVARCHAR(200) NULL;
IF COL_LENGTH('dbo.documents', 'report_status') IS NULL
  ALTER TABLE dbo.documents ADD report_status NVARCHAR(20) NULL;
```

No CHECK constraint on `report_status`: the label that lands in the template is
`Phase 1 Result:`, and a district that later wants `Met with Distinction` should
not need a migration. Validation lives in the API schema (§16.6), which is where
a bad value can still be rejected with a message.

> **The `documents` table is already in `SUBMISSION_CHILD_TABLES`**
> (`server/src/db/queries.ts`), so the permanent-delete census and
> `submissions-archive.test.ts` need no change. Two columns on an existing child
> table do not add a delete path.

#### Types

```ts
// server/src/db/schema.ts
export const REPORT_STATUSES = ["Met", "Not Met"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export interface Document {
  id: number;
  submission_id: number;
  course_title: string | null;   // NEW
  report_status: string | null;  // NEW
  document_id: string | null;
  status: DocumentStatus;
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
  error: string | null;
}
```

`ListDocumentRow` keeps `course_title` / `phase1_result` as **derived** columns
for the Documents list page (§16.7). They are now read as
`COALESCE(d.course_title, <submission answer>)` and
`COALESCE(d.report_status, <submission answer>)` in `queryDocuments()` and
`getDocumentById()` (`server/src/db/documents.ts`), so old rows keep showing the
answer-derived values and new rows show their own.

### 16.4 What changes, and what does not

| Area | Change |
| --- | --- |
| `google/docs.ts` — `buildLabelMappings` (§5) | **Takes the row.** `Course Title:` ← `doc.course_title`; `Phase 1 Result:` ← `doc.report_status`. `Student Name:`, `School Name:` and `Date:` are unchanged. |
| `google/docs.ts` — `buildDocumentName` (§4.1) | **Takes the row.** `<Submission ID>-<Student Name>-<Course Title>-<Report Status>`, e.g. `CDM2-00001-Amy Anderson-Math I-Met`. Falls back to the old three-part name when `course_title` is `NULL` (legacy rows). |
| `google/docs.ts` — `generateDocument` (§7) | **Row-scoped.** `generateDocument(dbId, createdBy)`. Idempotent *by row*: a row that is already `Completed` is returned untouched; `Pending`/`Failed` rows are (re)run. **The caller decides whether a re-run is allowed** — see the one-shot rule below. |
| `google/docs.ts` — `regenerateDocument` | Unchanged in spirit (forces a fresh copy) but reuses the row's own title/status. **Admin-only**, and now the explicit override path (§16.2 R11). |
| `google/docs.ts` — `maybeGenerateDocument` (§3) | **Deleted**, along with `readCheckbox`. |
| `routes/submissions.ts` | The two `maybeGenerateDocument(...)` calls (single PUT and bulk PUT) are **removed**. The bulk grid editor no longer generates anything. |
| `routes/documents.ts` | New `POST /` (create a row) and `PUT /:id` (edit a not-yet-generated row); `POST /:id/generate` replaces the old implicit trigger; `retry` and `regenerate` keep their paths. |
| `db/queries.ts` — `getSubmissionDetail` | Adds `documents_enabled` (see §16.6) so the card renders from a server verdict. |
| `client/.../StaffSubmissionDetail.tsx` | The in-card document lines (§9.3) move out into the new `GenerateDocumentsCard` (§16.8). |
| Settings | **No new setting.** The existing `documents_link` role list is the "enabled in Settings" switch (R2). See the note in §16.6. |
| Template, Drive folders, OAuth, PDF export, Slack alerts | Unchanged. |

### 16.5 Orchestrator — row-scoped generation

```ts
/**
 * Generate the Google Doc for ONE documents row. Idempotent per row: a Completed
 * row is left alone; a Pending/Failed row is (re)generated from its own
 * course_title + report_status.
 */
export async function generateDocument(dbId: number, createdBy: number): Promise<void> {
  const doc = await getDocumentByIdForGeneration(dbId);   // unscoped: caller already authorized
  if (!doc) return;
  if (doc.status === "Completed") return;                 // already done — nothing to do
  await markDocumentPending(dbId);
  await runGeneration(doc.submission_id, dbId);
}
```

`runGeneration(submissionId, dbId)` keeps its current shape and error handling
(mark `Completed` with the Drive id, or `Failed` with the message, plus the Slack
alert) and gains one step: it loads the row and passes it to
`buildLabelMappings` / `buildDocumentName`.

> **`createdBy` is no longer the row's author.** The author is stamped when the
> row is created (`POST /api/documents`); generation only records *who pressed
> Generate* in the Slack alert. Keeping `created_by` stable means the audit trail
> still answers "who asked for this document", which is the question it was added
> for.

**One-shot guard (R11).** The orchestrator stays dumb — it generates whatever row
it is handed. The *policy* lives in one exported predicate that both the route and
the client read, so the two can never disagree:

```ts
/** Has this row already been generated (or attempted)? */
export function documentIsUsed(doc: { status: DocumentStatus; document_id: string | null }): boolean {
  return doc.status !== "Pending" || !!doc.document_id;
}

/** May this actor generate this row? Staff: only an unused row. Admin: always. */
export function canGenerateDocument(
  doc: { status: DocumentStatus; document_id: string | null },
  role: string
): boolean {
  return role === "admin" || !documentIsUsed(doc);
}
```

`POST /:id/generate` answers **`403`** ("This document has already been
generated. Ask an administrator to regenerate it.") when the caller is not an
admin and the row is used. `POST /:id/retry` and `POST /:id/regenerate` are
**admin-only** — they are the override, and a staff member who could press Retry
would have a second generation path that bypasses the rule.

### 16.6 API surface (replaces the table in §8)

| Method | Route | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/submissions/:publicId/documents` | staff/admin, `documents_link` | The card's rows (already exists). |
| `POST` | `/api/documents` | staff/admin, `documents_link` | **Create a row.** Body `{ submission_id, course_title, report_status }`. Returns the `Pending` row. |
| `PUT` | `/api/documents/:id` | staff/admin, `documents_link` | **Edit a row that has not been generated** (`status = 'Pending'` and `document_id IS NULL`). Body `{ course_title, report_status }`. `409` once generated — the row is a record of a document that exists, so its inputs are frozen. |
| `POST` | `/api/documents/:id/generate` | staff/admin, `documents_link` | **Generate this row.** Fire-and-forget; returns the row as `Pending`. **`403`** for a non-admin on a row that has already been generated (§16.2 R11). |
| `POST` | `/api/documents/:id/retry` | **admin only**, `documents_link` | Override: re-attempt a `Failed` row (was staff/admin). |
| `POST` | `/api/documents/:id/regenerate` | **admin only**, `documents_link` | Override: force a fresh copy from the row's current inputs (was staff/admin). |
| `GET` | `/api/documents/:id/pdf` | staff/admin, `documents_link` | Stream the PDF for **View PDF** (unchanged). |

Validation (`server/src/schemas.ts`):

```ts
export const createDocumentSchema = z.object({
  submission_id: z.coerce.number().int().positive(),
  course_title: z.string().trim().min(1, "Course Title is required").max(200),
  report_status: z.enum(REPORT_STATUSES),
});
export const updateDocumentSchema = createDocumentSchema.omit({ submission_id: true });
```

Every route re-derives the scope from `documentScope(req.user!)`, exactly like
the existing handlers, so a row can only be created, edited or generated on a
submission the caller can already open.

**"Enabled in Settings" (R2).** No new key is introduced. `documents_link` is
already the Documents feature's switch — it gates the sidebar link, the
`/api/documents` endpoints (`documentsEnabled` middleware) and, today, the
document lines on the detail page (`useDocumentsEnabled`). Adding a second key
would create the same "two switches disagree" defect that
`routes/settings.ts` L32–35 documents for `menu_items.documents`. The card is
therefore shown when **`documents_link` includes the viewer's role**, which is
what the admin's existing Documents Link panel already controls. `getSubmissionDetail`
returns it as `documents_enabled` so the page renders from one server verdict
rather than a client-side re-derivation.

### 16.7 Documents list page

`StaffDocuments.tsx` keeps its `Course Title` and `Phase I Result` columns, now
fed by the row's own values (§16.3). Two rows for one submission therefore show
as two lines with different courses — which is the point of the feature, and
also means the list page needs no new column.

### 16.8 Client — `client/src/components/GenerateDocumentsCard.tsx` (new)

Placed in `StaffSubmissionDetail.tsx` **between** the Staff-only fields card and
`<AttachmentsCard>`:

```tsx
{detail.documents_enabled && (
  <GenerateDocumentsCard
    submissionId={detail.id}
    documents={detail.documents}
    onChanged={refreshDocuments}   // re-fetch, so the poll below sees new rows
  />
)}
```

The card itself:

```
┌ Generate Document ──────────────────────────────────── Staff only ┐
│ Documents are created in this form's Google Drive folder.         │
│                                                                   │
│  [Add Pending]                                                  │
│                                                                   │
│  Course Title              Status          Generate               │
│  ─────────────────────────────────────────────────────────────    │
│  Math I                    Met             [ Generate ]           │
│  Spanish I                 Not Met         ⟳ generating…          │
│  Biology I                 Met             [ View PDF ]           │
│  Algebra II                Not Met         [ View PDF ]           │
│                                            ⚠ see an administrator │
│  [ Math III ]  [ Met ▾ ]   [ Save ] [ Cancel ]                    │
└───────────────────────────────────────────────────────────────────┘
```

(For an **admin** the last two rows also carry **Regenerate**, and a `Failed` row
carries **Retry** — see §16.2 R11.)

- **Row model.** `documents` from the detail payload, plus at most one local
  draft (`{ course_title, report_status }`) held in component state. "+ Add
  Pending" opens the draft row at the **bottom** of the table; **Save** posts it
  and closes the draft; **Cancel** discards it. Only one draft at a time — two
  half-filled rows on a page that also has a Save button is a way to lose work.
- **Generate** calls `api.generateDocument(id)`, optimistically sets that row to
  `Pending`, and lets the existing poll (§9.3, `anyPendingDocument`) advance it to
  `Completed`/`Failed`. **View PDF** reuses the existing `PdfViewerDrawer` and
  `api.getDocumentPdfSrc(id)`.
- **Busy feedback.** Generation takes a few seconds, so the row's whole action
  cell is replaced by a `role="status"` spinner while the request is in flight —
  "Generating…" for a fresh row, "Regenerating…" for a used one — and the
  View PDF / Regenerate / Edit controls come back when it settles. The spinner is
  checked **before** the row's state, not nested inside the pending-only branch:
  it used to be, so Regenerate/Retry on an already-`Met`/`Completed` row (the
  common case for an admin) gave no feedback at all and looked like a lost click.
- **The spinner lasts for the JOB, not the request.** Generation is
  fire-and-forget — the route answers with the row as `Pending` in well under a
  second — so a spinner tied to the HTTP call blinked once and vanished while the
  Google Doc was still being built. The card therefore tracks the rows it has
  started (`startedIds`) and keeps them busy until the parent's poll (§9.3)
  reports the row no longer `Pending` (Completed or Failed); the mark is also
  dropped on error and when the server answers with an already-finished row, so
  it can never strand a spinner.
  - ★ **`Pending` alone does NOT mean "generating".** A row is *created* Pending —
    that is the state meaning "waiting for someone to press Generate" — so a busy
    check on `status === "Pending"` hides the Generate button on every freshly
    added row and shows a spinner for work nobody started. Only a row this card
    started (`startedIds`) is busy; a Pending row that was never started shows its
    Generate control.
  - ★ **The poll must live in EVERY host of this card.** The card only re-reads
    once, when the generate call returns — which always sees `Pending`. The
    detail page polls (§9.3), but the grid's Documents drawer is a separate host,
    and without its own poll the drawer showed "Generating…" indefinitely. Both
    hosts now run the same 3-second poll while any row is `Pending`; a new host
    must do the same.
- **One-shot controls (R11).** The right-hand cell is drawn from
  `canGenerateDocument(doc, user.role)` (the same predicate the server enforces):
  an unused row shows **Generate** to everyone; a used row shows only **View PDF**
  to staff, and **View PDF** + **Regenerate** (plus **Retry** when `Failed`) to an
  admin. A staff member who somehow calls the endpoint anyway gets the server's
  `403`, rendered under that row.
- **Errors** are per row (`error` from the API), rendered under the row that
  failed, not as a page-level banner — one failed document must not blank a page
  the staff member is still working in.
- **Accessibility.** The table is a real `<table>` with `<th scope="col">` for
  *Course Title*, *Status* and *Generate*; the Generate control is a `<button>`
  whose accessible name includes the course (`Generate document for Math I`), so
  a screen-reader user can tell the rows apart.

### 16.9 Migration of existing data

Rows already generated under the checkbox design keep working: their
`course_title`/`report_status` are `NULL`, so §16.4's fallbacks read the
submission's answers exactly as today, and they render as **Completed** rows in
the new card with a **View PDF** control. No backfill is needed — and none is
possible in general, because the old design stored no per-document title.

**One decision to confirm (D8):** the old staff-only *"Generate document"*
checkbox on form CDM2 (field id 36) is now inert. Options are to leave it (it
still saves as an answer, it just no longer generates) or to hide it from the
designer. Recommendation: **leave it**, and remove it by hand from the forms that
use it — deleting a form field is a data-destroying operation this plan should
not do automatically.

### 16.10 Files to create / modify (delta on §11)

**Create**
- `client/src/components/GenerateDocumentsCard.tsx` — the panel (§16.8).

**Modify**
- `server/src/db/schema.ts` — two `ALTER TABLE` statements, `REPORT_STATUSES`,
  `Document` fields.
- `server/src/db/documents.ts` — `createDocument` takes the title/status;
  `updateDocument`; `getDocumentByIdForGeneration`; `COALESCE` projections.
- `server/src/db/queries.ts` — `documents_enabled` on `SubmissionDetail`.
- `server/src/google/docs.ts` — row-scoped `generateDocument`, mapping/name
  builders take the row, delete `maybeGenerateDocument` + `readCheckbox`.
- `server/src/routes/documents.ts` — `POST /`, `PUT /:id`, `POST /:id/generate`.
- `server/src/routes/submissions.ts` — remove both `maybeGenerateDocument` calls.
- `server/src/schemas.ts` — `createDocumentSchema`, `updateDocumentSchema`.
- `server/src/swagger.ts` + `server/src/routes/inventory.ts` — the three new routes.
- `client/src/types/index.ts` — `Document.course_title`, `Document.report_status`,
  `SubmissionDetail.documents_enabled`.
- `client/src/lib/api.ts` — `createDocument`, `updateDocument`, `generateDocument`.
- `client/src/pages/staff/StaffSubmissionDetail.tsx` — swap the in-card document
  lines for `<GenerateDocumentsCard>`.

### 16.11 Verification

- Server + client typecheck and `npm test` pass; `submissions-archive.test.ts`
  is unchanged and still green (no new child table).
- Against the live database: both new columns exist and pre-existing rows read
  `NULL` for both.
- End-to-end in a browser: add two rows (`Math I`/`Met`, `Spanish I`/`Not Met`) →
  both show **Generate** → generate the first → its control becomes **View PDF**
  while the second still shows **Generate** → open both PDFs and confirm each
  contains its own `Course Title:` and `Phase 1 Result:` → two distinct Google
  Docs exist in the form's Drive folder with the names from §16.4.
- A row whose Drive folder is unreachable ends `Failed`; a staff member sees no
  Generate control on it, an admin sees **Retry**/**Regenerate**, and the other
  rows are unaffected.
- **One-shot:** after staff generate a row, `POST /api/documents/:id/generate`
  for that row answers `403` for the staff token and succeeds for an admin token;
  `retry`/`regenerate` answer `403` for staff.
- With `documents_link` set to exclude the viewer's role, the card is absent and
  every `/api/documents` route answers `403`.

### 16.12 What shipped (2026-11-06)

Implemented as designed above. Server typecheck, client typecheck and client build
are clean; `server npm test` → **19 files, 417 tests, all pass** (15 new: the
`createDocumentSchema` / `updateDocumentSchema` contract and the one-shot rule).

Two implementation notes worth knowing:

1. **The role-list parsers moved to `server/src/settings-roles.ts`.**
   `getSubmissionDetail` needs `documentsEnabledFor` to resolve
   `documents_enabled`, and importing it from `routes/settings.ts` created a
   require cycle (`auth.test.ts` and `db/attachments.test.ts` failed to collect
   with `requireRoles is not a function`). The module has no imports, so it cannot
   take part in a cycle; `routes/settings.ts` re-exports every function, so no
   caller changed.
2. **`updateDocumentInputs` uses `dialect().updateReturning`, not a raw
   `OUTPUT INSERTED`.** `db/driver/libsql.test.ts` forbids SQL Server-only
   constructs in the shared data layer — it caught the first draft, which is
   exactly what that guard is for.

**Not verified live:** the actual Google Doc creation for a panel row (needs the
OAuth credentials and a Drive folder, neither of which exists in this
environment). The Drive/PDF plumbing is unchanged from the shipped single-document
feature; what is new is only *which* row supplies `Course Title:` and
`Phase 1 Result:` and the file name.

### 16.13 Edit drawer, Delete, and the "Add Pending" label (2026-11-06)

> *"I need an edit icon next to the generate to edit the entry. A panel should
> slide out from the right, where the fields become editable and there is a
> delete button on the left and cancel | save buttons on the right."*

**Shipped.**

| # | Requirement |
| --- | --- |
| **R12** | Each row that has **not** been generated carries a **pencil** after its Generate control. |
| **R13** | The pencil opens a **drawer that slides in from the right** (the same `drawer-overlay` shell the PDF preview uses), with Course Title and Status editable. |
| **R14** | The drawer footer is **Delete on the left**, **Cancel \| Save on the right** — the destructive action far from the confirming one. |
| **R15** | **Delete** asks for confirmation in place (the button becomes *Confirm delete*) and then removes the row. Only an ungenerated row can be deleted: the server answers **409** once a document exists, because the row is the only thing pointing at that Drive file. |
| **R16** | The button reads **"Add Pending"**, not "+ Add Pending" — the `Plus` icon already carries the "+". |

New surface: `DELETE /api/documents/:id` (staff/admin, `documents_link`), backed
by `deleteDocumentRow` in `db/documents.ts`, which carries the same
`status = 'Pending' AND document_id IS NULL` guard as the edit path so a row
cannot be deleted out from under a document that exists.

### 16.14 Documents Link becomes a capability matrix (2026-11-06)

> *"I think we will need an 'enabled' toggle. Then for each Role, there will be
> three options: View, Generate, Overwrite. Admins will have all 3, Staff will
> have View, Generate. School Contact and Reviewer will have View only."*

**Shipped.** The `documents_link` setting changes shape, from a role array to:

```json
{ "enabled": true,
  "roles": { "admin": ["view","generate","overwrite"],
             "staff": ["view","generate"],
             "cdm_contact": ["view"],
             "reviewer": ["view"] } }
```

| Capability | Grants |
| --- | --- |
| **View** | The Documents sidebar link, the Documents list, the Generate Document panel, and **View PDF**. |
| **Generate** | Add Pending, edit, delete, and **Generate** an unused row. |
| **Overwrite** | **Regenerate** / **Retry** a row that has already been generated — the §16.2 R11 override. |

**Enforcement.** `documentsEnabled` (View) still gates every route; the write
paths add `requireDocumentCapability("generate" | "overwrite")`. `retry` and
`regenerate` are no longer `requireRoles("admin")` — they are the **Overwrite**
capability, so a custom role can be granted the override without being an admin.
`canGenerateDocument` in `db/schema.ts` now takes the raw setting and asks
`canOverwriteDocuments` rather than testing `role === "admin"`.

**Client.** `useDocumentCapabilities` returns the viewer's list; the card draws
Add / Generate / edit / delete from `generate` and Regenerate / Retry from
`overwrite`. The server also sends `document_capabilities` on the submission
detail, so the card renders from one verdict instead of re-deriving it.

**Three states that must not be conflated** (asserted in
`settings-roles.test.ts`): a role **absent** from `roles` gets nothing; a role
present with `[]` is an explicit empty grant; `enabled: false` turns the feature
off for **everyone, including an admin**.

**Migration.** The legacy array is still parsed — `["admin","staff"]` becomes
View + Generate for exactly those roles, and `null` maps to the defaults rather
than to "everyone can overwrite". An installation that never opens Settings keeps
working, and no role silently gains Overwrite.

**Verified live:** the panel renders the matrix; a staff session sees the table
and Generate but no Regenerate; narrowing staff to View-only removes Add Pending,
Generate and the pencil from the card. `server npm test` → **20 files, 434 tests**.

### 16.15 Generated Documents page: Pending / Completed tabs + submission link (2026-11-07)

> *"From the Generated Documents page, I need two tabs: Pending and Completed.
> Also, a link back to the original submission."*

**Shipped** in `client/src/pages/staff/StaffDocuments.tsx`.

| # | Requirement |
| --- | --- |
| **R17** | The list has two tabs, **Pending** and **Completed**, each showing its count. |
| **R18** | Every row links back to the submission it came from, in a new **Submission** column. |
| **R19** | The same link appears in the detail drawer, where the Submission ID used to be plain text. |

Decisions taken without asking:

| Question | Choice | Why |
| --- | --- | --- |
| Where does a `Failed` row go? | **Pending** | A failed row has not produced a document, so it is outstanding work — and the Failed badge already says why. A third tab for a state that is usually transient would be a tab nobody opens. |
| Which tab is the default? | **Completed** | It is the outcome staff come here to check; a Pending row is transient by definition. |
| Where is the link? | **Its own column**, labelled with the submission's public id | The Document column already carries two actions (Open / View PDF); a third would make that cell a menu. The id is also the thing staff quote to each other. |
| Which route does the link use? | `/admin/submissions/:id` for admins, `/staff/:id` otherwise | The same split the submission page uses for its own back link, so the link never points at a route the viewer cannot open. |

The counts are computed from the same array, so they always add up to the total —
neither tab can hide a row the other also hides.

#### ★ Fixed: a document row's title read back doubled

**Symptom.** A saved row's `course_title` came back from `queryDocuments()` /
`getDocumentById()` as `["Math I","Math I"]`, so the row rendered as
`Math IMath I` and the edit drawer opened pre-filled with it.

**Root cause — `mssql` collapses duplicate output column names into an array.**
The projection selected `d.course_title` raw *and* again as the COALESCE fallback,
both aliased `course_title`. Measured against the live database:

```sql
SELECT d.course_title, d.course_title AS course_title FROM dbo.documents d
  => { "course_title": ["Math I", "Math I"] }
SELECT d.course_title, d.course_title AS course_title, d.course_title AS course_title …
  => { "course_title": ["Math I", "Math I", "Math I"] }
```

The stored value was never wrong: the INSERT returned `"Math I"`, `LEN()` was
`6`, and `SELECT d.course_title` alone returned a clean string. Three earlier
hypotheses were tested and **disproved** along the way — the `COALESCE`
translation, the `submissionValueSubquery`, and the `school_name` subquery all
return correct values in isolation. The raw `result.recordset` logged from
`db/driver/mssql.ts` was already an array, which is what moved the search from
the data to the projection.

**Fix.** The raw column is aliased distinctly (`AS own_course_title` /
`AS own_report_status`), so no two output columns share a name. Guarded by
`db/driver/libsql.test.ts` → *"generated-documents projection"*, which fails if
`d.course_title,` (unalised) ever reappears next to `AS course_title`.

**Related, same commit.** The card's Status cell read `doc.report_status`, which
the enriched projection does not return (it exposes `phase1_result`), so a saved
row showed `—`. It now reads `report_status ?? phase1_result`.
