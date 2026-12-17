# Views Page for Admins — Implementation Plan

> **Status:** IMPLEMENTED 2026-12-16
> **Date:** 2026-12-16
> **Source idea:** this file (the original sketch is preserved in §1)
> **Audience:** Product & Engineering review
>
> **Answers to §10 (confirmed 2026-12-16):** Q1 **admin only**; Q2 **one form
> per View**; Q3 **AND only**; Q4 **the first five operators** (`is_blank`,
> `is_not_blank`, `equals`, `not_equals`, `contains`) — no `starts_with`, no
> date range for now; Q5 **read-only** records table; Q6 **no export** on this
> page; Q7 **Reports behaviour** (open on the default View, else the only View).
>
> **Shared views (confirmed 2026-12-16):** Views are **shared by all admins in
> the organization** — not per-admin — and **each View has its own link**
> (`/admin/views/:publicId`) so an admin can send a colleague straight to it.

---

## 1. The idea

An admin needs a page where they can pick **Standard** or **Staff Only** fields and
see the records that match a condition on those fields. A saved View is a named,
reusable definition: a set of field conditions plus the columns shown for the
matching records.

The original sketch:

```
SAVED VIEWS                                  [+Add View]
Students Not Completed                        Edit


VIEW FIELDS                                 + Standard Field + Staff Only Field
- Next Course in Sequence = [blank]           Edit | Delete
- Counseling Completed = [blank]              Edit | Delete

VIEW RECORDS
School/Student  SubmissionID   Status etc.
--------------  ------------   -----------
 *** Records here ***
```

The example View, "Students Not Completed", means: *records where "Next Course in
Sequence" is blank AND "Counseling Completed" is blank*, shown as a table of the
matching submissions.

The page sits **beneath Reports** in the admin sidebar.

---

## 2. Goals & non-goals

### Goals
1. A new **Admin-only** page at `/admin/views` where an admin creates, edits and
   deletes saved Views. **Views are shared**: every admin in the organization
   sees and can open every View (not per-admin).
2. A View is **named**, holds an ordered list of **field conditions** (a field +
   an operator + a value), and shows the **matching records** in a table.
3. Conditions can target **Standard** fields (the form's parent-facing questions)
   and **Staff Only** fields (the staff-only columns), added through two
   buttons: `+ Standard Field` and `+ Staff Only Field`.
4. A **blank** value is a first-class condition (`= [blank]`), which is what the
   example View needs.
5. The records table shows the form's columns (Standard + Staff Only the caller
   may see) in a **read-only** table: a row links to the submission, but no
   cell is editable (Q5).
6. **Each View has its own link** — `/admin/views/:publicId` — so an admin can
   send a colleague straight to a View. Opening the link selects that View and
   shows its records.
7. Everything is **server-enforced**: a View can only name fields the caller may
   see, and the records query is scoped like every other submission list (org,
   school for a scoped role, private-form visibility, archive rule).

### Non-goals (v1)
- **No editing from the records table** (Q5) — cells render read-only; edits
  happen on the submission page the row links to.
- **No export** from the Views page (Q6) — Reports owns CSV/Excel/PDF.
- No per-admin Views — Views are shared by all admins in the org. (There is no
  "private" View; the table shape leaves room to add one later, §5.1.)
- No per-View permissions or sharing with non-admins — every admin can see and
  edit every View.
- No cross-form View: a condition names a form field, and a field id belongs to
  one form — so a View is **per form** (Q2).
- No OR groups / nested logic — conditions are AND-ed (Q3).
- No `starts_with` / date-range operators — the five operators in §5.2 only (Q4).
- No sorting, grouping or scheduling on this page. A View is a filter + a
  record list.
- No change to Reports, the dashboard, or the existing `report_views` feature.

---

## 3. What exists today (research baseline)

| Concern | Today | Where |
| --- | --- | --- |
| Saved report views | `dbo.report_views` — per-user, `{name, form_id, filters, columns, format, is_default}` | `db/schema.ts:1888`, `db/queries.ts:4014` |
| Report views API | `GET/POST /api/reports/views`, `PUT/DELETE /api/reports/views/:id`, `POST .../default`, `POST .../use` | `routes/reports.ts:265` |
| Report views client | `api.listReportViews/createReportView/updateReportView/deleteReportView/setDefaultReportView/useReportView` | `lib/api.ts:1481` |
| Reports page | `/admin/reports` + `/staff/reports`, shared `ReportsPage` | `pages/reports/ReportsPage.tsx`, `App.tsx:111,199` |
| Form fields (Standard + Staff Only) | `getExportColumns(formId)` → `ExportColumn[] {key:"field_N", label, staff_only, roles, type, options}` | `db/queries.ts:3816` |
| Role filtering of columns | `filterColumnsForRole(columns, role, includeStaffOnly)` | `export/table.ts:39` |
| Submission list + filters | `listSubmissions(SubmissionListFilters)`; `buildSubmissionFilters` builds the WHERE | `db/queries.ts:2299,2515` |
| Exact-answer filter | `answerFieldId` + `answerValue` → `EXISTS (... submission_values ...)` | `db/queries.ts:2390` |
| Free-text / blank checks | `q` + `qFieldId`; answers live in `dbo.submission_values(submission_id, field_id, value)` | `db/queries.ts:2299` |
| Shared records grid | `SubmissionsGrid` (pinned Student/School, standard columns, field columns, inline staff-cell edit) | `components/SubmissionsGrid.tsx:358` |
| Grid data hook | `useSubmissionGrid` (rows, values, field meta, edit state) | `lib/useSubmissionGrid.ts` |
| Read-only value renderer | `renderValue(value, type)` — what the grid uses for parent (non-editable) fields | `components/FieldValue.tsx:456` |
| Copy-a-string button | `CopyPathButton` — clipboard with a textarea fallback; reused for **Copy link** | `components/CopyPathButton.tsx` |
| Public-id link pattern | `submissions.public_id` (`NVARCHAR(64)`, unique) is the opaque handle in `/admin/submissions/:publicId`; the View's `public_id` follows the same idea | `db/schema.ts:1573`, `App.tsx:102` |
| Sidebar menu | `menuVisible("reports")` → `/admin/reports`, `/staff/reports` | `components/layout.tsx:448,481` |
| Menu visibility setting | `MENU_ITEM_KEYS` (server) / `MENU_ITEMS` (client) — `forms, reports, available_forms, access_requests` | `routes/settings.ts:50`, `lib/settings.ts:182` |
| Route registration | Every route must be in **three** places: `routes/inventory.ts` (`ROUTES`), `swagger.ts` (`paths`), the router — enforced by `swagger.test.ts` | `routes/inventory.ts`, `swagger.ts` |
| Schema ladder | New tables go in `db/schema.ts` (SQL Server, idempotent batches) **and** `db/dialect/turso.ts` (final shape); FKs in their own guarded batch (`fkGuard` + `isSameTypeAs`), never inline | `db/schema.ts`, `db/dialect/turso.ts` |

**Key gap:** nothing today lets an admin save a *condition on field values* as a
named View. `report_views` saves a Reports configuration (form, school/status/q,
columns, format) — it has no per-field equality or blank condition, and it is
tied to the Reports page. The Views page is a different object: **a list of field
conditions + the records that match them.**

---

## 4. Design decisions

The questions in §10 were answered on 2026-12-16; the **Confirmed** column
records the answer, and the last column keeps the rationale.

| # | Decision | Confirmed | Why / alternative |
| --- | --- | --- | --- |
| V1 | **Where does the page live?** | New admin-only page `/admin/views`, sidebar link directly **below Reports** | The idea says "beneath the Reports page" and "for admins". Alt: a tab inside Reports — muddier, Reports is already a full workspace. |
| V2 | **Is a View per form?** | **Yes** (Q2) — a View names one `form_id`; its conditions are fields of that form | A field id belongs to one form (`form_fields.form_id`), so a condition cannot span forms. The page has a Form selector at the top; a View stores its form. Alt: "all forms" — impossible without a field→form map per condition. |
| V3 | **Condition logic** | **AND-ed** (Q3). No OR groups in v1 | The example ("Next Course = blank AND Counseling = blank") is AND. OR/nesting is a bigger UI and a bigger SQL builder; leave room in the stored JSON. |
| V4 | **Condition shape** | `{ field_id, op, value }` where `op` ∈ `is_blank`, `is_not_blank`, `equals`, `not_equals`, `contains` (see §5.2) — **these five only** (Q4) | Covers the sketch (`= [blank]`) and the obvious neighbours. `equals`/`not_equals` use the existing exact-answer semantics; `contains` is a LIKE. No `starts_with` / date range for now. |
| V5 | **Where are Views stored?** | New table `dbo.field_views` — **shared by the organization** (not per user): `{ id, public_id, organization_id, name, form_id, conditions (JSON), created_by, is_default, last_used_at, created_at, updated_at }` | Views are visible to every admin in the org, so the row is keyed by `organization_id`, not `user_id`. `public_id` is the stable, shareable handle for the link (§5.1, V11). `created_by` records who made it (display only). Alt: reuse `report_views` with a `kind` column — the payloads differ (conditions vs report filters) and mixing them makes both harder to read. |
| V6 | **How are records fetched?** | A new `GET /api/views/:publicId/records` that translates the View's conditions into `SubmissionListFilters` and calls the **same** `listSubmissions` + `buildSubmissionFilters` | One filter builder, so the Views table and every other list agree on scoping, archive and private-form rules. Alt: a bespoke SQL query — would drift. |
| V7 | **Which columns does the records table show?** | The form's columns (Standard + Staff Only the caller may see) in a **read-only** table (Q5) — same column set and order as the dashboard, but **no cell editing** | A row still links to the submission (`submissionPath`), and values render through `renderValue` (the same read-only renderer the grid uses for parent fields). Alt: the editable `SubmissionsGrid` — rejected by Q5. |
| V8 | **Who may use the page?** | **Admin only** (Q1). The API routes are `requireRoles("admin")` | Alt: open to staff — but the idea is explicit, and staff already have the dashboard filters. |
| V9 | **Menu visibility** | Add a `views` key to `MENU_ITEM_KEYS` / `MENU_ITEMS` so the sidebar link can be toggled like Reports | Consistent with Reports. It defaults to visible for everyone (the page itself is admin-only, so the link only renders in the admin sidebar). |
| V10 | **Default View** | **One org-wide default** — a View can be marked default; the page opens on it — **the Reports behaviour** (Q7): default, else the only View, else the list | Since Views are shared, `is_default` is per organization: setting one View default clears the flag on the org's other Views. Mirrors `report_views.is_default` + the auto-apply on mount. |
| V11 | **How is a View linked?** | Each View has a stable **`public_id`** (opaque, unique, e.g. `VW-7KQ2M9XA`) and its own URL `/admin/views/:publicId`. A **Copy link** button sits beside the View (and in the View header) | The URL is the shareable link — an admin sends it to a colleague, who lands on that View with its records loaded. The handle is opaque and stable (not the numeric id, not the name — a rename must not break a shared link). Same idea as `submissions.public_id`. |

---

## 5. Data model

### 5.1 New table `dbo.field_views`

**Shared by the organization.** A View belongs to the org, not to the admin who
created it — every admin in the org sees and can open every View. The row is
keyed by `organization_id`, and each View carries a **`public_id`** — the stable
handle in its shareable link (`/admin/views/:publicId`).

```sql
-- Idempotent, appended to DDL_STATEMENTS (db/schema.ts).
-- ★ FKs are added in their OWN guarded batches behind fkGuard + isSameTypeAs —
-- never inline. Staging's ids are BIGINT and an inline INT→BIGINT FK fails the
-- whole CREATE TABLE (error 1750). See per-form-document-options.md §6.1.
IF OBJECT_ID('dbo.field_views', 'U') IS NULL
  CREATE TABLE dbo.field_views (
    id              INT IDENTITY(1,1) PRIMARY KEY,
    public_id       NVARCHAR(64) NOT NULL,   -- the shareable handle (link)
    organization_id INT NOT NULL,            -- the org that owns the View
    name            NVARCHAR(120) NOT NULL,
    form_id         INT NOT NULL,
    conditions      NVARCHAR(MAX) NULL,      -- JSON array of conditions (§5.2)
    created_by      INT NULL,                -- who made it (display only)
    is_default      BIT NOT NULL CONSTRAINT DF_field_views_is_default DEFAULT 0,
    last_used_at    DATETIME2 NULL,
    created_at      DATETIME2 NOT NULL CONSTRAINT DF_field_views_created_at DEFAULT SYSUTCDATETIME(),
    updated_at      DATETIME2 NOT NULL CONSTRAINT DF_field_views_updated_at DEFAULT SYSUTCDATETIME()
  );
  IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='UX_field_views_public_id')
    CREATE UNIQUE INDEX UX_field_views_public_id ON dbo.field_views(public_id);
  IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='UX_field_views_org_name')
    CREATE UNIQUE INDEX UX_field_views_org_name ON dbo.field_views(organization_id, name);
  IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_field_views_org')
    CREATE INDEX IX_field_views_org ON dbo.field_views(organization_id);
```

Then, in separate guarded batches:

- `FK_field_views_org` → `dbo.organizations(id)` (guarded by
  `fkGuard("field_views","organization_id","organizations")` + `isSameTypeAs`).
- `FK_field_views_form` → `dbo.forms(id) ON DELETE CASCADE` (same guard).
- `FK_field_views_created_by` → `dbo.users(id) ON DELETE SET NULL` (same guard;
  a View outlives the admin who made it).

The Turso dialect (`db/dialect/turso.ts`) gets the final shape:

```sql
CREATE TABLE IF NOT EXISTS field_views (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  public_id       TEXT NOT NULL,
  organization_id INTEGER NOT NULL REFERENCES organizations(id),
  name            TEXT NOT NULL,
  form_id         INTEGER NOT NULL REFERENCES forms(id) ON DELETE CASCADE,
  conditions      TEXT,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  is_default      BOOLEAN NOT NULL DEFAULT 0,
  last_used_at    TEXT,
  created_at      TEXT NOT NULL DEFAULT <NOW_DEFAULT>,
  updated_at      TEXT NOT NULL DEFAULT <NOW_DEFAULT>
);
CREATE UNIQUE INDEX IF NOT EXISTS UX_field_views_public_id ON field_views(public_id);
CREATE UNIQUE INDEX IF NOT EXISTS UX_field_views_org_name ON field_views(organization_id, name);
CREATE INDEX IF NOT EXISTS IX_field_views_org ON field_views(organization_id);
```

> `report_views` is on the legacy inline-FK allow-list in
> `schema-ladder.test.ts`; `field_views` is a **new** table, so it must follow
> the guarded-batch rule and must not be added to that allow-list.

**`public_id`** — an opaque, unique, URL-safe handle generated at create time
(e.g. `VW-` + 8 base-32 characters, like the app's other public ids). It is the
**link** identifier: `/admin/views/:publicId`. It is not the numeric `id` (a
guessable sequence) and not the `name` (a rename would break a shared link).
The server generates it; the client never supplies it.

**Name uniqueness is per organization** (`UX_field_views_org_name`), not per
user — two admins cannot create two Views with the same name in the same org.
That is the direct consequence of Views being shared: a per-user unique index
would let two admins each own a "Students Not Completed" and the shared list
would show two identical names.

**`is_default` is per organization** too: marking a View default clears the
flag on the org's other Views (one default per org, §6.1).

### 5.1a Why not per-admin

`report_views` is per-user (`user_id` + `UNIQUE(user_id, name)`), and the first
draft of this plan copied that shape. The requirement changed: **Views are
shared by all admins in the organization**, so a per-user key would hide one
admin's View from another — the opposite of the feature. The table is therefore
keyed by `organization_id`, with `created_by` kept only to show who made it.

### 5.2 `conditions` JSON

An ordered array; each entry is one condition:

```ts
export type FieldConditionOp = "is_blank" | "is_not_blank" | "equals" | "not_equals" | "contains";

export interface FieldCondition {
  field_id: number;          // a form_fields.id on the View's form
  op: FieldConditionOp;
  value: string | null;      // null for is_blank / is_not_blank
}
```

Example — the sketch's "Students Not Completed":

```json
[
  { "field_id": 16, "op": "is_blank", "value": null },
  { "field_id": 37, "op": "is_blank", "value": null }
]
```

`conditions` is stored as compact JSON (`JSON.stringify`), the same way
`report_views.filters` is. A blank/`null` blob parses to `[]` (a View with no
conditions matches every row of its form).

### 5.3 Why a new table and not a column on `report_views`

`report_views` holds a **Reports** configuration (form, school/status/q filters,
columns, format) and is **per user**. A Views-page View holds **field
conditions**, no export format or column list, and is **shared by the org**.
Putting both in one table would mean every reader has to know which "kind" of
row it is looking at, the two features' JSON payloads would share a column, and
the per-user vs per-org scoping would collide. A separate table keeps each
reader simple.

### 5.4 The View's link

Every View has a stable URL:

```
/admin/views/:publicId        e.g.  /admin/views/VW-7KQ2M9XA
```

- The **link is the `public_id`**, not the numeric id and not the name — so a
  rename never breaks a shared link, and the handle is not a guessable sequence.
- Opening the link (as any admin) selects that View and shows its records.
- The page shows a **Copy link** control beside the View (reusing
  `CopyPathButton`, which already handles the clipboard fallback), and the
  address bar updates to the View's URL when it is selected.
- A `public_id` that does not exist (or belongs to another org) shows the
  page's "View not found" state rather than a blank page (§8.4).
- The bare `/admin/views` (no id) keeps the Reports behaviour — land on the
  org's default View, else the only View, else the list (Q7).

---

## 6. Server changes

| File | Change |
| --- | --- |
| `db/schema.ts` | `dbo.field_views` table + indexes + guarded FKs; `FieldView` type; `FieldCondition` type |
| `db/dialect/turso.ts` | Mirror `field_views` (final shape) |
| `db/queries.ts` | `listFieldViews(organizationId)`, `getFieldViewByPublicId(publicId, organizationId)`, `findFieldViewByName(organizationId, name)`, `createFieldView(...)` (generates `public_id`), `updateFieldView(publicId, organizationId, ...)`, `deleteFieldView(publicId, organizationId)`, `setDefaultFieldView(publicId, organizationId)`, `touchFieldView(publicId, organizationId)` — **org-scoped**, modelled on the `report_views` functions at `queries.ts:4091` but keyed by `organization_id` + `public_id` |
| `db/queries.ts` | Extend `buildSubmissionFilters` with a **`fieldConditions`** clause (§6.2) |
| `routes/views.ts` (**new**) | `GET/POST /api/views`, `PUT/DELETE /api/views/:publicId`, `POST /api/views/:publicId/default`, `POST /api/views/:publicId/use`, `GET /api/views/:publicId/records` |
| `schemas.ts` | `fieldConditionSchema`, `createFieldViewSchema`, `updateFieldViewSchema` |
| `routes/inventory.ts` | Add the new routes to `ROUTES` |
| `swagger.ts` | Add the new paths + `FieldView` schema |
| `index.ts` | Mount `app.use("/api/views", viewsRouter)` |

### 6.1 Route behaviour

- **All routes are `requireAuth, requireRoles("admin")`.**
- **Every route is org-scoped**: a View is read and written with
  `WHERE organization_id = @organizationId` (the caller's org), so an admin
  only ever sees and touches the Views of their own organization. A `publicId`
  from another org is a 404, not a 403.
- `GET /api/views` → **every View in the caller's org** (shared, not just the
  caller's own), filtered to forms the caller can still open (`canAccessForm`),
  exactly as `GET /api/reports/views` does.
- `POST /api/views` → validate; the form must exist in the caller's org; the
  name must be unique **in the org** (409 on clash); every `field_id` must
  belong to that form; a `field_id` the caller may not see is rejected (400).
  The server generates the `public_id` and records `created_by = caller`.
- `PUT /api/views/:publicId` → `WHERE public_id = @publicId AND organization_id
  = @organizationId` (404 otherwise); same validation as create. **Any admin in
  the org may edit any View** (they are shared).
- `DELETE /api/views/:publicId` → 404 when not in the caller's org; 204 on
  success.
- `POST /api/views/:publicId/default` → sets this View default and clears the
  flag on the **org's** other Views (one default per org).
- `POST /api/views/:publicId/use` → stamps `last_used_at`.
- `GET /api/views/:publicId/records` → loads the View, resolves its form,
  translates `conditions` into `SubmissionListFilters` and returns the rows +
  the form's visible columns (the shape the read-only records table needs).
  Scoping is applied exactly as `GET /api/submissions` does (`organizationId`,
  `formId`, `viewer`, archive).

### 6.2 The `fieldConditions` filter

Add to `SubmissionListFilters`:

```ts
fieldConditions?: { fieldId: number; op: FieldConditionOp; value: string | null }[] | null;
```

In `buildSubmissionFilters`, each condition becomes an `EXISTS` / `NOT EXISTS`
against `dbo.submission_values` (the same table the existing `answerFieldId`
filter reads):

| op | SQL sketch |
| --- | --- |
| `is_blank` | `NOT EXISTS (SELECT 1 FROM dbo.submission_values svc WHERE svc.submission_id = s.id AND svc.field_id = @fcFieldN AND svc.value IS NOT NULL AND LTRIM(RTRIM(CAST(svc.value AS NVARCHAR(MAX)))) <> '')` |
| `is_not_blank` | `EXISTS (… AND LTRIM(RTRIM(CAST(svc.value AS NVARCHAR(MAX)))) <> '')` |
| `equals` | `EXISTS (… AND svc.value = @fcValueN)` (plus the JSON-array `LIKE` arm for checkbox fields, exactly as `answerFieldId` does) |
| `not_equals` | `NOT EXISTS (… AND svc.value = @fcValueN)` |
| `contains` | `EXISTS (… AND CAST(svc.value AS NVARCHAR(MAX)) LIKE @fcLikeN ESCAPE '\\')` |

All values are **bound parameters** (`@fcFieldN`, `@fcValueN`, `@fcLikeN`) —
never interpolated — and the `LIKE` pattern escapes `\ % _ [` the way the
existing `answerValuePattern` does.

> A condition on a **staff-only** field is only allowed when the caller's role
> may see that field (`filterColumnsForRole`). The route validates this before
> the filter reaches the query — the same authorization the `answerFieldId`
> filter gets in `routes/submissions.ts`.

### 6.3 Why `buildSubmissionFilters` and not a new query

`listSubmissions` already applies org scope, the private-form visibility clause,
the archive rule and every other filter through `buildSubmissionFilters`. Adding
`fieldConditions` there means the Views table, the archive counts and any future
consumer all agree about which rows a View selects — the same reason `q` and
`answerValue` live there.

---

## 7. Client changes

| File | Change |
| --- | --- |
| `pages/admin/ViewsPage.tsx` (**new**) | The page: Saved Views list, View Fields editor, **read-only** View Records table (§8); reads the View from the URL param |
| `App.tsx` | Routes `/admin/views` and `/admin/views/:publicId` (admin-only, inside `<AppShell>`), beside `/admin/reports` |
| `components/layout.tsx` | Sidebar link **below Reports**: `menuVisible("views")` → `/admin/views` |
| `lib/settings.ts` | Add `"views"` to `MENU_ITEMS` + `MENU_ITEM_LABELS` (`views: "Views"`) |
| `lib/api.ts` | `listFieldViews`, `createFieldView`, `updateFieldView`, `deleteFieldView`, `setDefaultFieldView`, `useFieldView`, `getFieldViewRecords` — all by `publicId` |
| `types/index.ts` | `FieldCondition`, `FieldView` (with `public_id`), `FieldViewInput`, `FieldViewRecords` |
| `styles/global.css` | Any small styles the page needs (reuse `.card`, `.grid`, `.filter-bar`, `.drawer`) |
| `components/CopyPathButton.tsx` | Reused as-is for **Copy link** (no change needed) |

`routes/settings.ts` gets `"views"` in `MENU_ITEM_KEYS` to match the client.

---

## 8. UI — the Views page

Layout follows the sketch, top to bottom.

### 8.1 Saved Views

```
SAVED VIEWS                                  [+ Add View]
Students Not Completed             [copy link] Edit
```

- A list of **every View in the organization** (shared — not just the caller's
  own), name + **Copy link** + **Edit**.
- **`+ Add View`** opens the new-View form (name + form selector) — or starts an
  unsaved View in the editor below.
- Selecting a View loads its fields and records and puts its link
  (`/admin/views/:publicId`) in the address bar.
- **Copy link** copies the View's URL for sharing (reuses `CopyPathButton`).
- **Edit** renames it / changes its form (and can make it default / delete it).
- The View header also shows its link (with **Copy link**) so it is visible
  while you are looking at the View.

### 8.2 View Fields

```
VIEW FIELDS                    + Standard Field   + Staff Only Field
- Next Course in Sequence = [blank]           Edit | Delete
- Counseling Completed = [blank]              Edit | Delete
```

- Two buttons add a condition: **`+ Standard Field`** lists the form's
  parent-facing fields; **`+ Staff Only Field`** lists the staff-only fields the
  caller may see.
- Each row shows `Field label  <operator>  <value>`; **Edit** opens a small
  inline/drawer editor (operator + value); **Delete** removes the condition.
- A blank value renders as `[blank]` (the sketch's wording).
- Conditions are AND-ed; the list is ordered as added.

### 8.3 View Records

```
VIEW RECORDS
School/Student  SubmissionID   Status etc.
--------------  ------------   -----------
 *** Records here ***
```

- A **read-only** table fed by `GET /api/views/:publicId/records` (Q5). The column
  set and order match the dashboard — the form's columns the caller may see
  (Standard + Staff Only), staff-only last — and the pinned Student/School
  column is present.
- **No cell is editable.** Values render through `renderValue` (the read-only
  renderer the grid already uses for parent fields); the click-to-edit
  `StaffCell` path is **not** used. A row still links to the submission
  (`submissionPath`), where edits happen.
- An empty result shows the empty state ("No submissions match this view.").

### 8.4 Page state

- `views` (every View in the org), `activePublicId` (from the URL), `formId`.
- `conditions` (the working list for the active View, unsaved until Save).
- `records` (rows + columns from `/records`), `loading`, `error`.
- On mount: load Views; if the URL has a `:publicId`, select that View; else
  land on the org's default View (or the only View), the same auto-apply
  behaviour `ReportsPage` uses.
- A `:publicId` that matches no View in the org shows a **"View not found"**
  state with a link back to `/admin/views` (not a blank page).

---

## 9. Behaviour rules

1. **A View is shared by the organization.** Every admin in the org sees and can
   open every View; any admin may edit or delete any View. A `publicId` from
   another org is a 404, never a 403 that confirms it exists.
2. **A View belongs to one form.** Changing the form clears the conditions
   (field ids are form-specific).
3. **Conditions are AND-ed.**
4. **A blank value is a real condition** (`is_blank`), not "no filter".
5. **Only fields the caller may see can be used** — enforced on create/update
   and again when the records are read.
6. **Records are scoped like every submission list**: org, school (for a
   school-scoped role), private-form visibility, archive rule.
7. **A View naming a form the caller can no longer open is filtered out of the
   list** (the `GET /api/reports/views` rule).
8. **Deleting a form deletes its Views** (FK `ON DELETE CASCADE`), matching
   `report_views`.
9. **Every View has a stable link** (`/admin/views/:publicId`) that survives a
   rename; the `public_id` is opaque and never the numeric id.
10. **One View name per organization** (unique index on
    `(organization_id, name)`), and **one default per organization**.

---

## 10. Open questions — answered 2026-12-16

1. **Q1 — Admin only, or staff too?** → **Admin only.** The routes are
   `requireRoles("admin")`. Opening it to staff later is a route-guard change,
   not a redesign.
2. **Q2 — One form per View, or "all forms"?** → **One form per View** (field
   ids are form-specific).
3. **Q3 — AND only, or OR groups?** → **AND only** for v1; the stored JSON
   leaves room for groups later.
4. **Q4 — Which operators?** → **The first five** — `is_blank`, `is_not_blank`,
   `equals`, `not_equals`, `contains`. No `starts_with` and no date range for
   now.
5. **Q5 — Should the records table be editable** (staff-only cells, like the
   dashboard) or read-only? → **Read-only.** Cells render read-only; a row still
   links to the submission.
6. **Q6 — Should a View be exportable** (CSV/Excel/PDF) from this page? → **No.**
   Export stays on Reports.
7. **Q7 — Default View:** should the page open on a default View (like Reports),
   or always on the list? → **Reports behaviour** — default View, else the only
   View, else the list.
8. **Q8 — Are Views per-admin or shared?** → **Shared by all admins in the
   organization**, and **each View has its own link** (`/admin/views/:publicId`).
   The table is keyed by `organization_id` (not `user_id`), and every View
   carries a `public_id` (§5.1, §5.4).

---

## 11. Verification

- Unit: `buildSubmissionFilters` with each `fieldConditions` op produces the
  right `EXISTS`/`NOT EXISTS` clause and binds its parameters (no interpolation).
- Unit: a condition on a staff-only field the caller may not see is rejected.
- Unit: `createFieldViewSchema` accepts the condition shapes and rejects an
  unknown op / a non-positive field id.
- Unit: `listFieldViews` is scoped to `organization_id` (an admin sees every
  View in their org, not another org's); `getFieldViewByPublicId` of another
  org's `public_id` returns null.
- Unit: two Views in the same org cannot share a name (409), and a `public_id`
  is generated and unique.
- Source guard: the new table has no inline FK; it is in both dialects' DDL;
  the new routes are in `ROUTES` + `swagger.ts` (the existing `swagger.test.ts`).
- Manual: create a View "Students Not Completed" with two `is_blank`
  conditions → the records table shows only rows where both fields are blank →
  the row links to the submission → Edit a condition → Delete the View.
- Manual: a staff-only cell in the records table is **not** editable (Q5);
  clicking the row still opens the submission.
- Manual: **Copy link** on a View → open that URL in another admin's session →
  the same View is selected with its records; a second admin sees the View in
  the Saved Views list (shared).

---

## 12. Files to create / modify

**Create**
- `server/src/routes/views.ts`
- `server/src/db/field-views.test.ts` (or extend an existing db test)
- `client/src/pages/admin/ViewsPage.tsx`

**Modify — server**
- `server/src/db/schema.ts` (table + indexes + guarded FKs + types)
- `server/src/db/dialect/turso.ts` (mirror table)
- `server/src/db/queries.ts` (`field_views` CRUD + `fieldConditions` filter)
- `server/src/schemas.ts` (condition + view schemas)
- `server/src/routes/inventory.ts` (new routes)
- `server/src/swagger.ts` (new paths + schema)
- `server/src/index.ts` (mount the router)
- `server/src/routes/settings.ts` (`MENU_ITEM_KEYS` += `views`)

**Modify — client**
- `client/src/App.tsx` (routes `/admin/views` and `/admin/views/:publicId`)
- `client/src/components/layout.tsx` (sidebar link below Reports)
- `client/src/lib/settings.ts` (`MENU_ITEMS` + labels)
- `client/src/lib/api.ts` (view API calls, by `publicId`)
- `client/src/types/index.ts` (`FieldView` types, incl. `public_id`)
- `client/src/styles/global.css` (any small styles)
- `client/src/components/CopyPathButton.tsx` (reused as-is for **Copy link**)

---

## 13. Suggested phasing

1. **Schema + CRUD** — `field_views` table (both dialects, org-scoped with
   `public_id`), queries, routes (by `publicId`), schemas, inventory/swagger.
   No UI yet.
2. **The filter** — `fieldConditions` in `buildSubmissionFilters` + the
   `/records` route.
3. **The page** — `ViewsPage` (Saved Views, View Fields, View Records), the
   `/admin/views` + `/admin/views/:publicId` routes, sidebar link, menu key,
   **Copy link**.
4. **Polish** — org default View, not-found state, empty states, tests.