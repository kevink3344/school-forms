# Test Assigned — Plan

> **Status:** ✅ **Implemented** (2026-11-24). All decisions applied. Server typecheck, client
> typecheck and build clean; `server npm test` → **22 files, 451 tests**. Verified live: the card
> renders below Generate Document, the switch gates it server-side, and turning the switch off
> keeps the rows (D8).
> **Date:** 2026-11-24
> **Area:** Submission detail (staff/admin) · new child table · staff-only material
> **Related:** [`document-naming.md`](./document-naming.md) — the Generate Document panel this
> mirrors. [`staff-attachments.md`](./staff-attachments.md) — the child-table + delete-census
> discipline this follows.

---

## 1. What was asked

> *"Staff is inquiring can we create a section titled 'Test Assigned' like the image. Staff would
> enter the Course Title and select Assigned 'Yes/No'. Where would something like this be stored
> and placed under the staff only fields?"*

The image shows a small table: three rows, each a **Course Title** text box beside an **Assigned**
dropdown reading `-Select-`.

**Decisions already taken (2026-11-24):**

| # | Question | Decision |
| --- | --- | --- |
| **D1** | Per submission, or form-level? | **Per submission** — each student has their own Course Title + Assigned rows |
| **D2** | The existing `Test Assigned` field (form 2, field id 77, a Yes/No select) | **Rename it to "Test Assigned (legacy)"** — the field stays, the panel takes the name |
| **D6** | Where on the page? | **Below Generate Document**, above Attachments |
| **D7** | Is it gated? | **Yes — a Settings switch**, in a new panel **above Documents** |

---

## 2. Why not just add form fields

The obvious first instinct — add a staff-only "Test Assigned" select field — is what already exists
(field 77), and it is exactly what staff have outgrown. The image is a **repeating group**: three
rows of the same (text, select) pair. A `form_fields` row holds **one value per submission**, so it
cannot express "three course/assigned pairs".

| Option | Verdict |
| --- | --- |
| Three fixed field pairs (`Test 1 Course`, `Test 1 Assigned`, …) | Brittle. Staff will need a fourth row, and the designer has no "repeat" concept — every new slot is a schema change. |
| One text field with delimiters (`Math I:Yes; Spanish I:No`) | Unqueryable. "How many students were assigned a Math I test?" becomes string parsing in every report and export. |
| **Child table, one row per pair** ✅ | Any number of rows; each pair is a real record a report can filter on. Same shape as `documents` and `submission_links`, both of which already solved this. |

---

## 3. Data model

### 3.1 New table

```sql
IF OBJECT_ID('dbo.test_assignments', 'U') IS NULL
CREATE TABLE dbo.test_assignments (
  id            INT IDENTITY(1,1) PRIMARY KEY,
  submission_id INT NOT NULL,
  course_title  NVARCHAR(200) NOT NULL,
  assigned      NVARCHAR(3) NOT NULL,
  created_by    INT NULL,
  created_at    DATETIME2 NOT NULL CONSTRAINT DF_test_assignments_created_at DEFAULT SYSUTCDATETIME(),
  updated_at    DATETIME2 NOT NULL CONSTRAINT DF_test_assignments_updated_at DEFAULT SYSUTCDATETIME(),
  CONSTRAINT FK_test_assignments_submission FOREIGN KEY (submission_id)
    REFERENCES dbo.submissions(id) ON DELETE CASCADE,
  CONSTRAINT FK_test_assignments_creator FOREIGN KEY (created_by)
    REFERENCES dbo.users(id) ON DELETE SET NULL,
  CONSTRAINT CK_test_assignments_assigned CHECK (assigned IN ('Yes','No'))
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_test_assignments_submission')
  CREATE INDEX IX_test_assignments_submission ON dbo.test_assignments(submission_id);
```

**`assigned` is `Yes`/`No`, not a boolean.** It is stored and shown as the words staff picked, the
same rule `REPORT_STATUSES` follows — a `BIT` would render as `1`/`0` in every export.

**A CHECK constraint here, unlike `report_status`.** That column feeds a free-text template label,
so its wording belongs to the district. This one is a closed two-value choice that the UI itself
offers, and a third value would be a bug rather than a configuration.

> **`created_by` / `updated_at`.** The panel is staff-only working material, and "who marked this
> test assigned" is the question an auditor asks. `updated_at` exists because a row can be edited
> in place (unlike a `documents` row, which freezes once generated).

### 3.2 Delete census

`test_assignments` must be added to `SUBMISSION_CHILD_TABLES` in `db/queries.ts`:

```ts
const SUBMISSION_CHILD_TABLES = [
  "submission_values", "submission_adhoc_fields", "documents",
  "submission_attachments", "submission_links", "test_assignments",
] as const;
```

`submissions-archive.test.ts` derives this set from `schema.ts` and fails if the two disagree, so
forgetting it is caught rather than shipped.

### 3.3 Types

```ts
export interface TestAssignment {
  id: number;
  submission_id: number;
  course_title: string;
  assigned: "Yes" | "No";
  created_by: number | null;
  created_at: Date;
  updated_at: Date;
}
```

---

## 4. Where it sits on the page

```
Submission Answers
Staff-only fields            ← existing form fields (incl. "Test Assigned (legacy)")
Generate Document
Test Assigned                ← NEW: repeating rows          ← decision D6
Attachments
```

**Below Generate Document, above Attachments** (decision D6). The brief first said "under the
staff only fields"; placing it below Generate Document groups the two *repeating-row* panels
together, so the page reads: the parent's answers, the staff's assessment, the documents produced
from it, then the test assignments and the files.

The card follows the Generate Document card's visual language exactly: `card` + `card-head` with a
**Staff only** lock tag, a `+ Add` control, a table with `Course Title | Assigned | Actions`, and
per-row Save/Cancel on a draft.

### 4.1 The Settings switch (decision D7)

A new panel **above Documents** in Settings, matching the Documents panel's shape:

```
┌ Test Assigned ─────────────────────────────────────────────┐
│ Show the Test Assigned card on every submission.           │
│                                                            │
│  Test Assigned enabled                          [ switch ] │
│  The card appears on submissions for staff and admins.     │
└────────────────────────────────────────────────────────────┘
```

| | |
| --- | --- |
| **Setting key** | `test_assigned_enabled` |
| **Stored value** | `"true"` / `"false"` — the same contract as `slack_notifications_enabled` |
| **Default when unset** | **OFF** — the feature is opt-in, so shipping it changes nothing until an admin turns it on |
| **Scope** | Global, not per role. D3 covers who sees it once it is on. |

**Why a plain boolean and not a role list.** The Documents panel needed per-role capabilities
because View/Generate/Overwrite are different *actions*. Test Assigned has one action — fill in a
row — and the audience is already decided by the staff-only rule. A role list here would be a
second place to configure the same question.

**The switch is enforced server-side**, not just hidden in the UI: `getSubmissionDetail` returns
`test_assignments_enabled`, and the four routes refuse with **403** when it is off. A hidden card
is a courtesy; the API is the control.

> **Decision D8 (§8):** when the switch is turned OFF, are existing rows *hidden* (kept, invisible)
> or *deleted*? Default: **hidden** — turning a feature off must not destroy data, and turning it
> back on should restore what was there.

---

## 5. API

| Method | Route | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/submissions/:publicId/test-assignments` | staff/admin | The card's rows. |
| `POST` | `/api/submissions/:publicId/test-assignments` | staff/admin | Add a row. Body `{ course_title, assigned }`. |
| `PUT` | `/api/test-assignments/:id` | staff/admin | Edit a row. |
| `DELETE` | `/api/test-assignments/:id` | staff/admin | Remove a row. |

Validation (`schemas.ts`):

```ts
export const TEST_ASSIGNED_VALUES = ["Yes", "No"] as const;

export const testAssignmentSchema = z.object({
  course_title: z.string().trim().min(1, "Course Title is required").max(200),
  assigned: z.enum(TEST_ASSIGNED_VALUES),
});
```

Every route re-derives scope from the submission, exactly as the documents routes do, so a row can
only be touched on a submission the caller can already open.

### 5.1 Permission gate

**No new capability.** These rows are staff-only material, which in this app means the existing
rule: **staff and admin** may read and write, **School Contact and Reviewer** may not. That is the
same rule `attachments` and `links` follow in `getSubmissionDetail` (they are returned as `[]` to a
parent, and the routes require `staff`/`cdm_contact`/`admin`).

> **Decision D3 (§8):** should School Contacts see it read-only, like they see staff-only fields
> they have access to? Default: **no** — the same treatment as attachments.

### 5.2 The Settings switch gate (decision D7)

Every route above also refuses with **403** when `test_assigned_enabled` is not `"true"`:

```ts
export async function testAssignedEnabled(req, res, next) {
  const raw = await getSetting("test_assigned_enabled");
  if (raw?.trim().toLowerCase() !== "true") {
    res.status(403).json({ error: "Test Assigned is disabled" });
    return;
  }
  next();
}
```

`getSubmissionDetail` resolves the same setting into `test_assignments_enabled`, so the page renders
from one server verdict rather than re-reading the setting in the browser — the same contract
`documents_enabled` already uses.

---

## 6. Client

| File | Change |
| --- | --- |
| `components/TestAssignedCard.tsx` (new) | The card: rows, `+ Add`, inline edit, delete. |
| `pages/staff/StaffSubmissionDetail.tsx` | Render **below** `<GenerateDocumentsCard>`, above `<AttachmentsCard>`, gated on `test_assignments_enabled`. |
| `pages/admin/AdminSettings.tsx` | New **Test Assigned** panel **above** the Documents panel. |
| `lib/api.ts` | `listTestAssignments`, `createTestAssignment`, `updateTestAssignment`, `deleteTestAssignment`. |
| `types/index.ts` | `TestAssignment`, plus `test_assignments` / `test_assignments_enabled` on `SubmissionDetail`. |
| `server/routes/settings.ts` | `test_assigned_enabled` in `ALLOWED_SETTING_KEYS`; `"true"`/`"false"` validation; default OFF. |

**Row model** — same as the Generate Document panel: the saved rows plus **at most one draft** at a
time. `+ Add` opens a draft row at the bottom; Save posts it; Cancel discards.

**Empty state** — "No tests assigned yet." with the `+ Add` control above it, so the card is never
a blank box.

**Draft validation** — Course Title required (inline message, not a toast), Assigned defaults to
nothing selected so the operator makes a deliberate choice rather than inheriting "Yes".

---

## 7. Reporting and export (deliberately out of scope for v1)

The rows are queryable, which is the point of a table rather than a delimited field. What v1 does
**not** do:

- **No grid column.** The Submissions grid is one row per submission; a repeating group would need
  either a joined string (`Math I: Yes, Spanish I: No`) or one column per test. Neither is obvious.
- **No export column.** Same reason.

> **Decision D4 (§8):** if staff need this in a report, the natural shape is a **joined string** in
> a read-only export column — `Math I: Yes; Spanish I: No` — not one column per course. Worth
> confirming before building it.

---

## 8. Decisions

| # | Question | Status |
| --- | --- | --- |
| **D1** | Per submission or form-level? | ✅ **Per submission** (2026-11-24) |
| **D2** | What happens to the existing "Test Assigned" field? | ✅ **Rename to "Test Assigned (legacy)"** (2026-11-24) |
| **D3** | May a School Contact see the card read-only? | **Open** — default: no, same as attachments |
| **D4** | Does this need a report/export column? | **Open** — default: not in v1 |
| **D5** | Is there a cap on rows per submission? | **Open** — default: no cap (the Generate Document panel has none either) |
| **D6** | Where on the page? | ✅ **Below Generate Document** (2026-11-24) |
| **D7** | Is it gated by a Settings switch? | ✅ **Yes — new panel above Documents** (2026-11-24) |
| **D8** | Turning the switch off: hide the rows, or delete them? | ✅ **Hide** — verified live: rows return when switched back on |

---


## 9. Verification

- `testAssignmentSchema`: Course Title required and trimmed; `assigned` accepts only `Yes`/`No`.
- **With the switch OFF** (the default): the card does not render, `test_assignments_enabled` is
  `false`, and all four routes answer **403**.
- **With the switch ON**: the card renders below Generate Document, and a row added there appears in
  `GET /api/submissions/:publicId/test-assignments` and in the detail payload.
- Turning the switch OFF again hides the card but **keeps** the rows; turning it back on restores
  them (decision D8).
- Deleting the submission removes its `test_assignments` rows — asserted through the existing
  `submissions-archive.test.ts` census, which fails if the table is missing from
  `SUBMISSION_CHILD_TABLES`.
- A parent viewer receives no `test_assignments` in the detail payload.
- Live: add three rows to a submission, edit one, delete one, reload — the rows persist and the
  card renders in the right place, below Generate Document and above Attachments.

---

## 10. Build order

1. **Table + census + types** (§3). Small, and the archive test proves the delete path.
2. **The Settings switch** (§4.1) — the key, the validation, and the panel. Doing this first means
   the feature is already off by default when the rest lands, so nothing changes for anyone until
   an admin opts in.
3. **Routes + schema + the 403 gate** (§5). The API can be exercised with curl before any UI exists.
4. **The card** (§6) — rows, add, edit, delete.
5. **Rename field 77** to "Test Assigned (legacy)" — a one-line data change, but do it in the same
   release as step 4 so the page never shows two things with the same name.

Steps 1–3 are independent of 4–5; the rename in step 5 should ship with step 4.
## 11. What shipped (2026-11-24)

Built in the plan's order. **22 files, 451 tests pass**, server and client typecheck clean, client
build clean.

**Created**

- `server/src/db/test-assignments.ts` — the data layer (list / get / create / update / delete).
- `client/src/components/TestAssignedCard.tsx` — the card.

**Modified** — `db/schema.ts` (table + type + CHECK), `db/queries.ts` (delete census, detail
payload), `db/dialect/turso.ts` (the same table for libSQL), `routes/submissions.ts` (four routes +
the 403 gate), `routes/settings.ts` (the key, its validation, default OFF), `settings-roles.ts`
(the key, moved there to avoid a require cycle), `schemas.ts`, `swagger.ts`, `routes/inventory.ts`,
and the client's types, API and Settings panel.

### 11.1 Three guards caught real problems

- **Turso schema parity** — the new table existed on SQL Server but not libSQL. Both dialects must
  declare the same tables and indexes, so a fixture cannot behave one way in tests and another in
  production.
- **The child-set census** — `submissions-archive.test.ts` hardcodes the children of
  `submissions`; it failed until `test_assignments` was added, which is exactly what it is for.
- **A require cycle** — `db/queries.ts` importing the key from `routes/settings.ts` broke test
  collection (`requireRoles is not a function`). The key moved to `settings-roles.ts`, which has
  no imports, and `routes/settings.ts` re-exports it.

### 11.2 Verified live

| Check | Result |
| --- | --- |
| Default when unset | `"false"` — the card is hidden |
| `GET` while off | **403** `Test Assigned is disabled` |
| Add / edit / delete | all work; rows persist across reload |
| Empty Course Title | `400 Course Title is required` |
| `assigned: "Maybe"` | `400` — only `Yes` / `No` |
| Card order | Staff-only fields → Generate Document → **Test Assigned** → Attachments |
| Settings order | … Login Mode → **Test Assigned** → Documents → … |
| Switch off, then on | rows hidden, then restored (D8) |
| Field 77 | renamed to **Test Assigned (legacy)** |

Test rows created during verification were deleted afterwards.

---
