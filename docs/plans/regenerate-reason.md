# Regenerate Requires a Reason — Implementation Plan

> **Status:** IMPLEMENTED 2026-12-12
> **Date:** 2026-12-12
> **Goal:** Regenerating a document replaces a letter a family may already hold.
> That is a consequential act — a student appealed and won, a school corrected a
> name — so the system must capture **who** did it and **why**, and must not
> perform it until that is recorded.
>
> **Answers to §6 (confirmed):** Q1 everyone who can open the document; Q2 the
> reason appears only inside the row's history panel, not on the Documents list;
> Q3 no Slack notification; Q4 no admin bypass; Q5 Retry stays reason-free.

---

## 0. What exists today

| Concern | Today | Where |
| --- | --- | --- |
| Regenerate action | One click, no prompt | `GenerateDocumentsCard.tsx` → `api.regenerateDocument(id)` |
| Route | `POST /api/documents/:id/regenerate`, `overwrite` capability | `routes/documents.ts:417` |
| Who can do it | Any role with `overwrite` (admin by default) | `requireDocumentCapability("overwrite")` |
| Record of it | `documents.updated_at` and the new `document_id` only | `db/documents.ts` |
| Retry (Failed rows) | Also one click, same capability | `routes/documents.ts:377` |
| Precedent for "who and why" | `dbo.form_access_events`: append-only, `actor_id` + `note` | `db/schema.ts:2025` |
| Precedent for a reason prompt | Decline-reason input in Access Requests | `AccessRequests.tsx:473` |

**The gap:** nothing records *why* a letter was replaced, and nothing records
*who* replaced it beyond `documents.created_by` — which is the person who created
the ROW, not the person who regenerated it. After an appeal, "who changed this
and on what grounds?" is unanswerable.

---

## 1. Design decisions (please confirm or overrule)

| # | Decision | Recommendation | Why |
| --- | --- | --- | --- |
| R1 | **Where is the reason stored?** | A new append-only table `dbo.document_events`, modelled on `form_access_events`. | The same reasoning that split access events from `form_access`: a history cannot live on a row whose job is "the current state of this document". Append-only means no UPDATE/DELETE anywhere. |
| R2 | **Is the reason required?** | **Yes** — the server refuses a regenerate with a blank reason (400). | A prompt the client can skip is a prompt that gets skipped. The server is the gate; the drawer is the convenience. |
| R3 | **Does Retry need a reason too?** | **No.** Retry only applies to a `Failed` row, which never produced a letter a family holds. | Requiring a reason to retry a failed generation would train people to type "x" — which is exactly what makes a real reason worthless later. |
| R4 | **What does the drawer show?** | The row's title, the letter it is about to replace (file name), and a required textarea: *"Please enter the reason for regenerating this document."* | The file name is the evidence being replaced; naming it makes the act concrete rather than abstract. |
| R5 | **What happens on save?** | Drawer closes → row shows the existing "Regenerating…" spinner → the letter is produced. | Reuses the spinner work already in place; no new progress UI. |
| R6 | **Is the reason visible afterwards?** | Yes — a "History" affordance on the row (and in the edit drawer) listing past regenerations: when, who, why. | A reason nobody can read again is not an audit trail, it is a formality. |
| R7 | **Minimum length?** | 5 characters, max 500. | Long enough that "x" is refused, short enough not to be a burden. |

---

## 2. Data model

### 2.1 New table

```sql
-- Idempotent, appended to DDL_STATEMENTS (db/schema.ts)
-- ★ The FK is added in its OWN guarded batch behind fkGuard + isSameTypeAs —
-- never inline. Staging's ids are BIGINT and an inline INT→BIGINT FK fails the
-- whole CREATE TABLE (error 1750). See per-form-document-options.md §6.1.
IF OBJECT_ID('dbo.document_events', 'U') IS NULL
  CREATE TABLE dbo.document_events (
    id            INT IDENTITY(1,1) PRIMARY KEY,
    document_id   INT           NOT NULL,   -- dbo.documents.id (the ROW, not the Drive file)
    event         NVARCHAR(20)  NOT NULL
        CONSTRAINT CK_document_events_event
        CHECK (event IN ('generated','regenerated','retried','removed')),
    actor_id      INT           NULL,       -- NULL = system (e.g. a bulk run)
    reason        NVARCHAR(500) NULL,       -- required for 'regenerated', NULL otherwise
    -- What was replaced, recorded at the moment of the act: the Drive file id and
    -- name the row pointed at BEFORE the regenerate. Without these the history
    -- says "regenerated" but cannot say what it replaced.
    previous_document_id NVARCHAR(255) NULL,
    previous_file_name   NVARCHAR(300) NULL,
    created_at    DATETIME2     NOT NULL CONSTRAINT DF_document_events_created DEFAULT SYSUTCDATETIME()
  );
```

Plus `IX_document_events_document ON dbo.document_events(document_id, id)`.

### 2.2 Why a table and not a column

`documents.reason` would hold only the LAST reason and would be overwritten by
the next regenerate. The question being asked is historical ("who changed this,
and why"), and history needs rows.

### 2.3 `dbo.documents` — unchanged

No new columns. The current state of a row stays where it is; the events table
is the trail beside it.

---

## 3. Server changes

| File | Change |
| --- | --- |
| `db/schema.ts` | Table + index + FK in guarded batches; `DocumentEvent` type |
| `db/documents.ts` | `recordDocumentEvent(...)`; `listDocumentEvents(documentId)` |
| `routes/documents.ts` | `POST /:id/regenerate` requires `{ reason }` (400 when blank/short); records the event with the previous file; `retry` records an event with no reason |
| `schemas.ts` | `regenerateDocumentSchema = z.object({ reason: z.string().trim().min(5).max(500) })` |
| `routes/documents.ts` (list) | Include `last_regenerated_at` / `last_regenerated_by` per row so the card can hint at history without a second request |
| `swagger.ts` | Document the new body and the events endpoint |

**Ordering inside the route matters:** record the event **before** starting the
generation. If the generation throws, the trail still says somebody asked for it
and why — which is the case an auditor most wants to see.

### 3.1 Reading history

`GET /api/documents/:id/events` → `[{ event, actor_name, reason, created_at, previous_file_name }]`,
scoped exactly like the document itself (`getDocumentById` then the events).

---

## 4. Client changes

| File | Change |
| --- | --- |
| `components/RegenerateReasonDrawer.tsx` (**new**) | Slide-out: title, the file being replaced, required textarea, Cancel / Regenerate. Save is disabled until the text meets the minimum. |
| `components/GenerateDocumentsCard.tsx` | The Regenerate button opens the drawer instead of calling the API. On submit → `api.regenerateDocument(id, reason)` → the existing spinner takes over. |
| `components/DocumentEditDrawer.tsx` | Read-only "History" list for a generated row. |
| `lib/api.ts` | `regenerateDocument(id, reason)`; `listDocumentEvents(id)` |
| `styles/global.css` | Drawer + history list styling (reuses `.drawer` and `.drawer-foot`) |

**The drawer is the confirmation.** Today's one-click Regenerate has no
confirmation step at all; the reason prompt becomes that step, so no separate
"are you sure?" dialog is needed.

---

## 5. Behaviour rules

1. **A regenerate cannot happen without a reason.** The server refuses it; the
   client's disabled Save button is a convenience, never the gate.
2. **Retry is unchanged** — a `Failed` row produced nothing a family holds.
3. **The event is written before generation starts**, so a failed regenerate is
   still recorded.
4. **The trail is append-only.** No UPDATE, no DELETE — the same rule
   `form_access_events` follows. Removing a document row does not erase its
   events; the history outlives the row.
5. **The reason is shown to the person who asks**, not to parents. It is internal
   correspondence about a decision.
6. **Bulk "Generate all" does not require a reason** — it only touches rows that
   have never produced a document, which is the ordinary path.

---

## 6. Open questions for you

**Answered 2026-12-12:** Q1 **everyone** who can open the document; Q2 **only**
inside the row's history panel; Q3 **no** Slack notification; Q4 **no** admin
bypass; Q5 **yes**, Retry stays reason-free.

### Implementation notes (2026-12-12)

- The Documents page (`/staff/documents`) has its **own** Regenerate button, so
  it routes through the same `RegenerateReasonDrawer` — one rule, one drawer,
  rather than two paths that could drift.
- `retried` events are recorded too, without a reason, so the history is complete
  rather than a list of only the interesting events.
- The event is written **before** `regenerateDocument` is called, and captures
  `previous_document_id` / `previous_file_name` from the row as it stood.

---

## 7. Verification

- Unit: the route refuses a blank / 4-character reason; accepts 5+.
- Unit: the event is written even when `regenerateDocument` throws.
- Unit: `previous_document_id` / `previous_file_name` capture the file being
  replaced, not the new one.
- Manual: click Regenerate → drawer opens → Save disabled until text entered →
  save → spinner → letter regenerated → history shows who/when/why.
- Manual: Retry on a Failed row still works with no prompt.
- Manual: a staff user without `overwrite` never sees the button (unchanged).

---

## 8. Files to create / modify

**Modify — server:** `db/schema.ts`, `db/documents.ts`, `routes/documents.ts`,
`schemas.ts`, `swagger.ts`, `db/dialect/turso.ts` (mirror table + columns)

**Modify — client:** `components/GenerateDocumentsCard.tsx`,
`components/DocumentEditDrawer.tsx`, `lib/api.ts`, `types/index.ts`,
`styles/global.css`

**Create:** `components/RegenerateReasonDrawer.tsx`,
`server/src/db/document-events.test.ts`
