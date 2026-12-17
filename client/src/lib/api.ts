import type {
  AuthResponse,
  AdhocField,
  AdminUser,
  AppSettingKey,
  AccessGrantRow,
  AccessRequestRow,
  AvailableForm,
  DocOption,
  DocumentEvent,
  DocumentRow,
  ExportPreview,
  FieldType,
  FormAccessNotice,
  Form,
  FormVisibility,
  FormWithFields,
  LoginMode,
  LoginUser,
  LoginStats,
  OrganizationWithMembers,
  PromoteAdhocResult,
  PublicForm,
  ReportFormat,
  ReportPreview,
  ReportQuery,
  ReportView,
  ReportViewInput,
  FieldView,
  FieldViewInput,
  FieldViewRecords,
  ResetPasswordResult,
  Role,
  RoleRow,
  RoleUsageReport,
  School,
  SchoolAlias,
  SchoolPage,
  UnmatchedSchoolName,
  SubmissionAnswer,
  SubmissionAttachment,
  SubmissionDetail,
  SubmissionLink,
  TestAssignment,
  TestAssignedValue,
  SubmissionRow,
  SubmissionStatus,
  SystemMessage,
  User,
  UserAccessRow,
  ViewColumnsConfig,
  WebhookBulkReplayResult,
  WebhookEventDetail,
  WebhookEventPage,
  WebhookEventQuery,
  WebhookEventSummary,
  WebhookReplayResult,
} from "../types";

// Use API base from env or dev proxy (vite proxy sends /api to backend).
const API_BASE = import.meta.env.VITE_API_BASE_URL || "";

const TOKEN_KEY = "school_forms_access_token";

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(t: string): void {
  localStorage.setItem(TOKEN_KEY, t);
}
export function clearToken(): void {
  localStorage.removeItem(TOKEN_KEY);
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
}

// True while a /auth/refresh is in flight, so concurrent 401s share one refresh
// instead of stampeding the endpoint.
let refreshing: Promise<string | null> | null = null;

async function refreshAccessToken(): Promise<string | null> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    try {
      const res = await fetch(`${API_BASE}/api/auth/refresh`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.access_token) {
        setToken(data.access_token);
        return data.access_token as string;
      }
      return null;
    } catch {
      return null;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (opts.auth !== false) {
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    credentials: "include",
  });

  // If the access token expired (401) and this was an authenticated call, try
  // once to refresh the token (the refresh token lives in an httpOnly cookie)
  // and replay the original request.
  if (res.status === 401 && opts.auth !== false) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      headers.Authorization = `Bearer ${newToken}`;
      const retry = await fetch(`${API_BASE}${path}`, {
        method: opts.method || "GET",
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        credentials: "include",
      });
      if (retry.ok) {
        if (retry.status === 204) return undefined as T;
        return (await retry.json()) as T;
      }
      return await handleError(retry);
    }
  }

  // Success — parse and return the response body.
  if (res.ok) {
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return await handleError(res);
}

// The server answers a zod failure with `{ error: "Validation failed",
// details: parsed.error.flatten() }` — the same shape on every route that
// validates a body. `flatten()` gives fieldErrors keyed by API field name, plus
// formErrors for issues about the object itself.
interface ValidationDetails {
  fieldErrors?: Record<string, string[] | undefined> | null;
  formErrors?: string[] | null;
}

// Turn the server's validation `details` into one readable fragment. Anything
// unrecognised (a different error format, a string, null) returns "" so the
// caller keeps the `error`/`message` it already had rather than losing it.
function formatValidationDetails(details: unknown): string {
  if (!details || typeof details !== "object") return "";
  const { fieldErrors, formErrors } = details as ValidationDetails;
  const parts: string[] = [];
  if (fieldErrors && typeof fieldErrors === "object") {
    for (const [field, messages] of Object.entries(fieldErrors)) {
      for (const message of messages ?? []) {
        // Field names arrive snake_cased from the API; "school id" reads better
        // to an admin than "school_id".
        parts.push(`${field.replace(/_/g, " ")}: ${message}`);
      }
    }
  }
  if (Array.isArray(formErrors)) {
    for (const message of formErrors) parts.push(message);
  }
  return parts.join("; ");
}

// Parse a failed response into an ApiError. When the status is 401 the access
// token could not be refreshed (session is genuinely gone), so we clear it to
// keep the app from retrying with a dead token.
async function handleError(res: Response): Promise<never> {
  let detail = res.statusText;
  try {
    const data = (await res.json()) as {
      error?: string;
      message?: string;
      details?: unknown;
    } | null;
    if (data?.error) detail = data.error;
    else if (data?.message) detail = data.message;
    // Every caller surfaces `err.message` verbatim, so fold the per-field
    // reasons into it here — otherwise a failed save says only "Validation
    // failed" and never names the field that was rejected.
    const reasons = formatValidationDetails(data?.details);
    if (reasons) detail = `${detail} — ${reasons}`;
  } catch {
    // ignore parse errors
  }
  if (res.status === 401) clearToken();
  throw new ApiError(res.status, detail);
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "ApiError";
  }
}

// Serialize a ReportQuery into the query string shared by /api/reports/preview
// and /api/reports/export. Nullish / empty filters are omitted so the URL stays
// readable; `columns` is only sent when a specific subset was chosen (an absent
// param means "all columns visible to me").
function reportQueryString(query: ReportQuery): string {
  const qs = new URLSearchParams({ form_id: String(query.form_id) });
  if (query.school_id != null) qs.set("school_id", String(query.school_id));
  if (query.status) qs.set("status", query.status);
  if (query.from) qs.set("from", query.from);
  if (query.to) qs.set("to", query.to);
  if (query.q && query.q.trim()) qs.set("q", query.q.trim());
  // Only travels with a term — a column with no search would filter nothing.
  if (query.q && query.q.trim() && query.q_field_id) {
    qs.set("q_field_id", String(query.q_field_id));
  }
  if (query.include_staff_only) qs.set("include_staff_only", "1");
  if (query.columns && query.columns.length) qs.set("columns", query.columns.join(","));
  return qs.toString();
}

// Serialize a WebhookEventQuery for the log list endpoint. Every filter is
// optional and omitted when unset, so an absent parameter means "no restriction"
// rather than "match nothing". `limit`/`offset` are only sent when the caller
// paged deliberately — the server has its own defaults.
function webhookQueryString(query: WebhookEventQuery): string {
  const qs = new URLSearchParams();
  if (query.status) qs.set("status", query.status);
  if (query.auth_result) qs.set("auth_result", query.auth_result);
  if (query.form_id != null) qs.set("form_id", String(query.form_id));
  if (query.from) qs.set("from", query.from);
  if (query.to) qs.set("to", query.to);
  if (query.search && query.search.trim()) qs.set("search", query.search.trim());
  if (query.limit != null) qs.set("limit", String(query.limit));
  if (query.offset != null) qs.set("offset", String(query.offset));
  return qs.toString();
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
export const api = {
  async login(email: string, password: string): Promise<AuthResponse> {
    return request<AuthResponse>("/api/auth/login", {
      method: "POST",
      auth: false,
      body: { email, password },
    });
  },

  async registerStaff(input: {
    email: string;
    password: string;
    display_name: string;
    school_id: number;
  }): Promise<AuthResponse> {
    // The server fixes the role to `cdm_contact` (School Contact) and resolves
    // the organization from its own configuration, so neither is sent from
    // here. The name is a misnomer kept for call-site compatibility: this is
    // the School Contact sign-up, never a district-wide `staff` account.
    return request<AuthResponse>("/api/auth/register", {
      method: "POST",
      auth: false,
      body: input,
    });
  },

  async me(): Promise<User> {
    return request<User>("/api/auth/me", { auth: true });
  },

  // View As (docs/plans/view-as.md). Both return a NEW access token, which the
  // caller must store — the impersonation lives in the token, so without
  // `setToken` the request would succeed and the app would carry on unchanged.
  async viewAs(userId: number): Promise<AuthResponse> {
    return request<AuthResponse>("/api/auth/view-as", {
      method: "POST",
      auth: true,
      body: { user_id: userId },
    });
  },

  async stopViewAs(): Promise<AuthResponse> {
    return request<AuthResponse>("/api/auth/view-as/stop", {
      method: "POST",
      auth: true,
    });
  },

  async logout(): Promise<void> {
    try {
      await request<{ message: string }>("/api/auth/logout", {
        method: "POST",
        auth: true,
      });
    } finally {
      clearToken();
    }
  },

  // Change the signed-in user's own password. Requires BOTH the current password
  // (server-side re-authentication) and the new one; the confirmation field is
  // matched on the page and never sent.
  //
  // A wrong current password comes back as 400, not 401 — see the note in
  // server/src/routes/auth.ts. `request()` treats 401 as "session expired" and
  // would clear the token and bounce the user to /login over a typo.
  async changePassword(
    current_password: string,
    new_password: string
  ): Promise<{ message: string; user: User }> {
    // The server returns the refreshed user so the caller never has to ASSUME that
    // `must_change_password` was cleared — guessing wrong would either leave a
    // reset user stuck on the change-password screen or leave a temporary
    // password unenforced.
    return request<{ message: string; user: User }>("/api/auth/change-password", {
      method: "POST",
      auth: true,
      body: { current_password, new_password },
    });
  },

  async listSchools(): Promise<School[]> {
    // Sends the token when present so a logged-in non-admin is scoped to their
    // own school; anonymous registration callers get the full public list.
    return request<School[]>("/api/auth/schools", { auth: true });
  },

  // -------------------------------------------------------------------------
  // Login Mode / select-mode auth
  // -------------------------------------------------------------------------
  // List users for the select-mode dropdown, optionally scoped to an org slug.
  async getLoginUsers(orgSlug?: string): Promise<LoginUser[]> {
    const qs = orgSlug ? `?org=${encodeURIComponent(orgSlug)}` : "";
    return request<LoginUser[]>(`/api/auth/users${qs}`, { auth: false });
  },

  // Sign in as a selected user WITHOUT a password (test/demo mode).
  async loginSelect(userId: number, organizationId?: number | null): Promise<AuthResponse> {
    return request<AuthResponse>("/api/auth/select", {
      method: "POST",
      auth: false,
      body: { userId, organizationId },
    });
  },

  // Read a public app setting (login_mode / maintenance_message / documents_link).
  async getPublicSetting(key: AppSettingKey): Promise<{
    key: string;
    value: string;
  }> {
    return request<{ key: string; value: string }>(`/api/settings/${key}`, { auth: false });
  },

  // Public login-page stat counts. Pass the selected org slug so the server
  // scopes the three counts to that tenant (org-wide, not global).
  async getLoginStats(orgSlug?: string): Promise<LoginStats> {
    const qs = orgSlug ? `?org=${encodeURIComponent(orgSlug)}` : "";
    return request<LoginStats>(`/api/health/stats${qs}`, { auth: false });
  },

  // Update an app setting (admin only).
  async updateSetting(key: AppSettingKey, value: string): Promise<{
    key: string;
    value: string;
  }> {
    return request<{ key: string; value: string }>(`/api/settings/${key}`, {
      method: "PUT",
      auth: true,
      body: { value },
    });
  },

  // Send a test Slack notification to verify the webhook (admin only).
  async sendSlackTest(subject: string, body: string): Promise<{ ok: boolean; message: string }> {
    return request<{ ok: boolean; message: string }>("/api/settings/slack/test", {
      method: "POST",
      auth: true,
      body: { subject, body },
    });
  },

  // Public app info — reports the version, whether LOGIN_MODE is overridden,
  // and the deployment label (PLATFORM) shown as a badge beside the title.
  async getInfo(): Promise<{
    version: string;
    loginModeOverride: LoginMode | null;
    platform?: string;
  }> {
    return request<{ version: string; loginModeOverride: LoginMode | null; platform?: string }>(
      "/api/info",
      { auth: false }
    );
  },

  // -------------------------------------------------------------------------
  // Organizations (admin Settings → Organizations panel)
  // -------------------------------------------------------------------------
  async listOrganizations(): Promise<OrganizationWithMembers[]> {
    return request<OrganizationWithMembers[]>("/api/organizations", { auth: true });
  },

  async createOrganization(input: {
    name: string;
    slug?: string;
    description?: string | null;
    doc_folder_id?: string | null;
    active?: boolean;
  }): Promise<OrganizationWithMembers> {
    return request<OrganizationWithMembers>("/api/organizations", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  async updateOrganization(
    id: number,
    input: {
      name?: string;
      slug?: string;
      description?: string | null;
      doc_folder_id?: string | null;
      active?: boolean;
    }
  ): Promise<OrganizationWithMembers> {
    return request<OrganizationWithMembers>(`/api/organizations/${id}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  async listSchoolColumns(): Promise<{ columns: string[] }> {
    return request<{ columns: string[] }>("/api/schools/columns", { auth: true });
  },

  async listSchoolsPage(
    page = 1,
    pageSize = 50,
    filters: { search?: string; gradeLevel?: string; calendar?: string } = {}
  ): Promise<SchoolPage> {
    const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (filters.search) qs.set("search", filters.search);
    if (filters.gradeLevel) qs.set("gradeLevel", filters.gradeLevel);
    if (filters.calendar) qs.set("calendar", filters.calendar);
    return request<SchoolPage>(`/api/schools/page?${qs.toString()}`, { auth: true });
  },

  async listSchoolFacets(): Promise<{ gradeLevels: string[]; calendars: string[] }> {
    return request<{ gradeLevels: string[]; calendars: string[] }>("/api/schools/facets", { auth: true });
  },

  // Add a school by hand. The name must be spelled exactly as the Google Form
  // spells it — submissions are matched to a school by name, so a near-miss
  // leaves the submission unassigned. Duplicates answer 409.
  async createSchool(input: {
    name: string;
    grade_level?: string | null;
    calendar?: string | null;
    district?: string | null;
  }): Promise<School> {
    return request<School>("/api/schools", { method: "POST", auth: true, body: input });
  },

  // Partial update — only the keys sent are written, so an omitted field keeps
  // its stored value. A rename that collides with another school answers 409.
  async updateSchool(
    id: number,
    input: {
      name?: string;
      grade_level?: string | null;
      calendar?: string | null;
      district?: string | null;
    }
  ): Promise<School> {
    return request<School>(`/api/schools/${id}`, { method: "PATCH", auth: true, body: input });
  },

  // Retained for the server's feed import. The Settings UI no longer exposes it
  // (the district list was imported once and is now maintained by hand), but the
  // route is still the only way to re-sync from SCHOOL_JSON.
  async importSchools(): Promise<{ total: number }> {
    return request<{ total: number }>("/api/schools/import", { method: "POST", auth: true });
  },

  // -------------------------------------------------------------------------
  // School Name Matching (admin Settings → School Name Matching panel)
  // docs/plans/school-name-reconciliation.md
  // -------------------------------------------------------------------------

  // Every admin-authored alias (the "Existing matches" list).
  async listSchoolAliases(): Promise<SchoolAlias[]> {
    return request<SchoolAlias[]>("/api/schools/aliases", { auth: true });
  },

  // The worklist: submitted spellings that resolve to no school.
  async listUnmatchedSchoolNames(): Promise<UnmatchedSchoolName[]> {
    return request<UnmatchedSchoolName[]>("/api/schools/aliases/unmatched", { auth: true });
  },

  // Record a match (school_id) or an Ignore (school_id: null). A match also
  // re-files the active submissions carrying the spelling; `relocated` is how
  // many moved.
  async createSchoolAlias(input: {
    submitted_name: string;
    display_name?: string;
    school_id: number | null;
  }): Promise<{ alias: SchoolAlias; relocated: number }> {
    return request<{ alias: SchoolAlias; relocated: number }>("/api/schools/aliases", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  // Remove a mapping. Reverts future routing only (past re-files are not undone).
  async deleteSchoolAlias(id: number): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/schools/aliases/${id}`, {
      method: "DELETE",
      auth: true,
    });
  },

  // Re-derive `school_id` for every active submission whose School answer now
  // resolves to a school different from the one stored. The repair for rows
  // whose school was computed before the school existed or before an alias was
  // recorded. Idempotent.
  async reconcileSchoolAssignments(): Promise<{
    scanned: number;
    updated: number;
    unresolved: number;
    changes: { public_id: string; from: number | null; to: number; to_name: string; declared: string }[];
  }> {
    return request("/api/schools/reconcile", { method: "POST", auth: true });
  },

  // -------------------------------------------------------------------------
  // Users (admin Settings → Users panel)
  // -------------------------------------------------------------------------
  async listUsers(): Promise<AdminUser[]> {
    return request<AdminUser[]>("/api/users", { auth: true });
  },

  async createUser(input: {
    email: string;
    password: string;
    display_name: string;
    role: Role;
    school_id?: number | null;
    organization_id?: number | null;
    show_on_test_screen?: boolean;
  }): Promise<AdminUser> {
    return request<AdminUser>("/api/users", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  async updateUser(
    id: number,
    input: {
      display_name?: string;
      email?: string;
      active?: boolean;
      role?: Role;
      school_id?: number | null;
      organization_id?: number | null;
      show_on_test_screen?: boolean;
    }
  ): Promise<AdminUser> {
    return request<AdminUser>(`/api/users/${id}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  // Issue a temporary password for another user (admin only). The server returns
  // it exactly once — only the bcrypt hash is stored, so this response is the
  // only chance to see it — and flags the account so the user must replace it at
  // next sign-in. An admin cannot reset their own account this way; the server
  // rejects that with a 400 pointing at Change Password.
  async resetUserPassword(id: number): Promise<ResetPasswordResult> {
    return request<ResetPasswordResult>(`/api/users/${id}/reset-password`, {
      method: "POST",
      auth: true,
    });
  },

  // -------------------------------------------------------------------------
  // Forms
  // -------------------------------------------------------------------------
  async listForms(): Promise<Form[]> {
    return request<Form[]>("/api/forms", { auth: true });
  },

  // Every published form in the org, with the caller's relationship to it.
  // ★ NOT a replacement for listForms: that answers "what may I read?" and is
  // what the pickers use; this answers "what exists, and what is my relationship
  // to it?" (docs/plans/public-private-forms.md §16.4).
  async listAvailableForms(): Promise<AvailableForm[]> {
    return request<AvailableForm[]>("/api/forms/available", { auth: true });
  },

  // Set a form's visibility. Switching to private grandfathers every School
  // Contact that could see it; the response reports how many, plus the flip
  // instant the designer's warning needs.
  async setFormVisibility(
    id: number,
    visibility: FormVisibility
  ): Promise<FormWithFields & { granted: number; private_since: string | null }> {
    return request<FormWithFields & { granted: number; private_since: string | null }>(
      `/api/forms/${id}/visibility`,
      {
        method: "PATCH",
        auth: true,
        body: { visibility },
      }
    );
  },

  // --- Form access (docs/plans/public-private-forms.md §8) -----------------

  /** The private forms I cannot read, with my status on each. */
  async listLockedForms(): Promise<AvailableForm[]> {
    return request<AvailableForm[]>("/api/form-access/mine", { auth: true });
  },

  /** Newly approved form grants that this user has not dismissed. */
  async listFormAccessNotices(): Promise<FormAccessNotice[]> {
    return request<FormAccessNotice[]>("/api/form-access/notices", { auth: true });
  },

  /** Dismiss one grant notice for the current user. */
  async dismissFormAccessNotice(eventId: number): Promise<{ dismissed: boolean }> {
    return request<{ dismissed: boolean }>(`/api/form-access/notices/${eventId}/dismiss`, {
      method: "POST",
      auth: true,
    });
  },

  /**
   * Ask for access to a private form.
   *
   * A previously `denied` row (declined OR revoked) is reset to `pending` and a
   * fresh `requested` event is written — asking again is always allowed, which is
   * what makes the admin's "Remove access" reversible (§18). The refusals that
   * remain are `already_readable`, `not_private` and `not_found`.
   */
  async requestFormAccess(formId: number): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>("/api/form-access/requests", {
      method: "POST",
      auth: true,
      body: { form_id: formId },
    });
  },

  /** Withdraw my own pending request. 409 when there is none. */
  async withdrawFormAccess(formId: number): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>("/api/form-access/requests/withdraw", {
      method: "POST",
      auth: true,
      body: { form_id: formId },
    });
  },

  /** Admin: the request queue. */
  async listAccessRequests(
    status: "pending" | "approved" | "denied" = "pending"
  ): Promise<AccessRequestRow[]> {
    return request<AccessRequestRow[]>(`/api/form-access/requests?status=${status}`, { auth: true });
  },

  /** Admin: approve, decline or revoke. */
  async decideFormAccess(input: {
    user_id: number;
    form_id: number;
    decision: "approve" | "decline" | "revoke";
    note?: string | null;
  }): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>("/api/form-access/requests/decide", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  /** Admin: who has access to this form, with each account's history. */
  async listAccessGrants(formId: number): Promise<AccessGrantRow[]> {
    return request<AccessGrantRow[]>(`/api/form-access/grants?form_id=${formId}`, { auth: true });
  },

  /**
   * Admin: the bell — the pending count and the newest few requests waiting.
   *
   * ONE request for both numbers, because they answer one question. Fetching the
   * count and the list separately is how a badge comes to say 3 above a list of 2,
   * with no way to tell which half is stale.
   *
   * `pending` is the true total; `requests` is a window of at most `limit` rows
   * (server default 5, max 20) applied in SQL. ★ Never re-slice `requests` — a
   * `slice(0, 5)` here is the slice-then-filter pattern this repo bans, and it
   * makes the dropdown's "View all" footer a lie about how many are hidden.
   */
  async getAccessRequestNotifications(
    limit = 5
  ): Promise<{ pending: number; requests: AccessRequestRow[] }> {
    return request<{ pending: number; requests: AccessRequestRow[] }>(
      `/api/form-access/notifications?limit=${limit}`,
      { auth: true }
    );
  },

  /** Admin: one account's access rows, for the Edit User drawer. */
  async listUserAccess(userId: number): Promise<UserAccessRow[]> {
    return request<UserAccessRow[]>(`/api/form-access/user/${userId}`, { auth: true });
  },

  /**
   * Admin: remove one account's access to one form.
   *
   * Refused with 409 when the form is PUBLIC — everyone can read it regardless,
   * so the removal would appear to work while changing nothing.
   */
  async removeUserAccess(userId: number, formId: number): Promise<{ ok: boolean }> {
    return request<{ ok: boolean }>(`/api/form-access/user/${userId}/remove`, {
      method: "POST",
      auth: true,
      body: { form_id: formId },
    });
  },

  /**
   * Admin: set the COMPLETE set of forms this account may read, from the
   * Add/Edit User drawer's Forms checkbox list.
   *
   * `formIds` is the whole selection, not a delta: the server grants every id it
   * names and removes every other approved grant, so unticking a box is a real
   * removal. Returns the account's refreshed rows.
   */
  async setUserAccess(userId: number, formIds: number[]): Promise<UserAccessRow[]> {
    const res = await request<{ ok: boolean; access: UserAccessRow[] }>(
      `/api/form-access/user/${userId}/grant`,
      { method: "POST", auth: true, body: { form_ids: formIds } }
    );
    return res.access;
  },

  async getForm(id: number): Promise<FormWithFields> {
    return request<FormWithFields>(`/api/forms/${id}`, { auth: true });
  },

  async createForm(input: {
    title: string;
    description?: string | null;
    school_id?: number | null;
    doc_folder_id?: string | null;
    fields: {
      label: string;
      type: string;
      options?: string[] | null;
      required?: boolean;
      staff_only?: boolean;
      roles?: string[] | null;
      sort_order?: number;
      placeholder?: string | null;
    }[];
  }): Promise<FormWithFields> {
    return request<FormWithFields>("/api/forms", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  async updateForm(
    id: number,
    input: {
      title?: string;
      description?: string | null;
      status?: string;
      // Submission-id prefix. Omit it (or send a blank string) to leave the
      // stored prefix untouched — the server reads both as "no change".
      code?: string;
      doc_folder_id?: string | null;
      // Document file-name template (docs/plans/document-naming.md §5.1).
      // `null` restores the built-in name.
      doc_name_template?: string | null;
      google_form_url?: string | null;
      // Submission Detail Link: which answers make up the grid link's text, in
      // display order. `null` / `[]` clears the choice.
      link_field_ids?: number[] | null;
      // Staff Attachments (docs/plans/staff-attachments.md). `attachments_roles`
      // keeps its three states: `null` = unrestricted, `[]` = nobody.
      attachments_enabled?: boolean;
      attachments_roles?: string[] | null;
      // Per-form document setup (docs/plans/per-form-document-options.md).
      // `null` clears back to the global template / default options.
      doc_template_id?: string | null;
      doc_options?: DocOption[] | null;
      // Template variants (docs/plans/document-variants.md). Replaces the whole
      // list; `null` clears every variant.
      document_templates?: { label: string; template_id: string; statuses: string[] }[] | null;
      fields: {
        id?: number;
        label: string;
        type: string;
        options?: string[] | null;
        required?: boolean;
        staff_only?: boolean;
        roles?: string[] | null;
        sort_order?: number;
        placeholder?: string | null;
      }[];
    }
  ): Promise<FormWithFields> {
    return request<FormWithFields>(`/api/forms/${id}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  async validateDriveFolder(formId: number, folderId: string): Promise<{ valid: boolean; name?: string }> {
    return request<{ valid: boolean; name?: string }>(`/api/forms/${formId}/drive-validate`, {
      method: "POST",
      auth: true,
      body: { folder_id: folderId },
    });
  },

  /**
   * Render a document-name template against the form's most recent submission
   * (docs/plans/document-naming.md §5.4). Rendered server-side by the same
   * function the generator uses, so the preview cannot drift from the truth.
   */
  async previewDocumentName(
    formId: number,
    template: string | null
  ): Promise<{
    file_name: string;
    folder_path: string | null;
    unknown_tokens: string[];
    using_sample: boolean;
    sample: {
      submission_id: string;
      student_name: string;
      school_name: string;
      submitted_at: string | null;
    } | null;
  }> {
    return request(`/api/forms/${formId}/document-name-preview`, {
      method: "POST",
      auth: true,
      body: { template },
    });
  },

  async updateFormStatus(id: number, status: string): Promise<FormWithFields> {
    return request<FormWithFields>(`/api/forms/${id}/status`, {
      method: "PATCH",
      auth: true,
      body: { status },
    });
  },

  // Retire a form without destroying anything it has collected. Unlike deleteForm
  // this works on a form with submissions. The server remembers the status the
  // form held so restoreForm can put it back exactly as it was.
  async archiveForm(id: number): Promise<FormWithFields> {
    return request<FormWithFields>(`/api/forms/${id}/status`, {
      method: "PATCH",
      auth: true,
      body: { status: "archived" },
    });
  },

  // Return an archived form to the status it held before archiving. `restore` is
  // an action rather than a status, so the server reads the remembered value
  // instead of trusting the caller to name it.
  async restoreForm(id: number): Promise<FormWithFields> {
    return request<FormWithFields>(`/api/forms/${id}/status`, {
      method: "PATCH",
      auth: true,
      body: { restore: true },
    });
  },

  // Delete an unused form (no submissions). The server refuses with 409 when the
  // form has submission history; the error message is surfaced to the caller.
  async deleteForm(id: number): Promise<void> {
    return request<void>(`/api/forms/${id}`, { method: "DELETE", auth: true });
  },

  // View-columns config (which columns the admin Submissions grid shows).
  // Independent of Export — Export always uses all columns.
  async getFormViewColumns(id: number): Promise<ViewColumnsConfig> {
    return request<ViewColumnsConfig>(`/api/forms/${id}/columns`, { auth: true });
  },

  // `hiddenBase` names the standard grid columns to turn off, as `base_*` keys.
  // Omitted means "show them all", which is what a caller that only picks form
  // fields wants — and it leaves an existing row's hidden set untouched only if
  // it was already empty, so every caller that shows the picker passes it.
  async setFormViewColumns(
    id: number,
    viewKeys: string[],
    hiddenBase: string[] = []
  ): Promise<ViewColumnsConfig> {
    return request<ViewColumnsConfig>(`/api/forms/${id}/columns`, {
      method: "PUT",
      auth: true,
      body: { view_keys: viewKeys, hidden_base: hiddenBase },
    });
  },

  // -------------------------------------------------------------------------
  // Submissions
  // -------------------------------------------------------------------------
  // `archived` chooses WHICH list, not whether to include archived rows: omitted
  // (or false) is the normal view with archived rows hidden, true is the Archive
  // view holding only them. There is no merged list on purpose — a merged one
  // cannot answer "which of these is put away?", so nothing downstream could
  // trust it.
  //
  // `q` is the free-text search and `q_field_id` narrows it to one form field
  // (the "search in this column" choice); omitting the latter searches every
  // field. Both are applied server-side, so the rows and the grid's values are
  // built from the same filter.
  //
  // `answer_field_id` + `answer_value` are the exact-answer filter behind the
  // dashboard's "Course Choice #1" dropdown. Both are sent or neither: the server
  // ignores one without the other, because half a filter narrows nothing.
  //
  // The field id is per form, so with "All forms" a single id names a column that
  // most rows do not have. `answer_field_id_by_form` carries one id per form
  // instead, and the server matches a row against its OWN form's id (the same
  // per-row resolution the grid's Course Choice column uses).
  async listSubmissions(params: {
    school_id?: number;
    form_id?: number;
    status?: string;
    from?: string;
    to?: string;
    q?: string;
    q_field_id?: number;
    answer_field_id?: number;
    answer_field_id_by_form?: Record<number, number>;
    answer_value?: string;
    archived?: boolean;
  } = {}): Promise<SubmissionRow[]> {
    const qs = new URLSearchParams();
    if (params.school_id !== undefined) qs.set("school_id", String(params.school_id));
    if (params.form_id !== undefined) qs.set("form_id", String(params.form_id));
    if (params.status) qs.set("status", params.status);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.q && params.q.trim()) qs.set("q", params.q.trim());
    if (params.q && params.q.trim() && params.q_field_id) {
      qs.set("q_field_id", String(params.q_field_id));
    }
    if (params.answer_field_id && params.answer_value) {
      qs.set("answer_field_id", String(params.answer_field_id));
      qs.set("answer_value", params.answer_value);
    }
    if (params.answer_field_id_by_form && params.answer_value) {
      qs.set("answer_field_id_by_form", JSON.stringify(params.answer_field_id_by_form));
      qs.set("answer_value", params.answer_value);
    }
    if (params.archived) qs.set("archived", "1");
    const q = qs.toString();
    return request<SubmissionRow[]>(`/api/submissions${q ? `?${q}` : ""}`, { auth: true });
  },

  // The distinct answers one field holds across the rows the CURRENT filter
  // selects — the options behind the "Course Choice #1" dropdown. The answer
  // filter itself is not sent, so choosing an option does not reduce the list to
  // that one option.
  async listSubmissionAnswerValues(params: {
    form_id: number;
    field_id: number;
    school_id?: number;
    status?: string;
    q?: string;
    q_field_id?: number;
  }): Promise<string[]> {
    const qs = new URLSearchParams();
    qs.set("form_id", String(params.form_id));
    qs.set("field_id", String(params.field_id));
    if (params.school_id !== undefined) qs.set("school_id", String(params.school_id));
    if (params.status) qs.set("status", params.status);
    if (params.q && params.q.trim()) qs.set("q", params.q.trim());
    if (params.q && params.q.trim() && params.q_field_id) {
      qs.set("q_field_id", String(params.q_field_id));
    }
    return request<string[]>(`/api/submissions/answer-values?${qs.toString()}`, { auth: true });
  },

  // How many rows the CURRENT filter puts on each side of the archive line, so
  // the grid can say what it is hiding. Uses the same filter params as
  // listSubmissions and deliberately carries no `archived` flag — the counts are
  // the one answer that must see both sides at once.
  async getSubmissionArchiveCounts(params: {
    school_id?: number;
    form_id?: number;
    status?: string;
    from?: string;
    to?: string;
    q?: string;
    q_field_id?: number;
  } = {}): Promise<{ active: number; archived: number }> {
    const qs = new URLSearchParams();
    if (params.school_id !== undefined) qs.set("school_id", String(params.school_id));
    if (params.form_id !== undefined) qs.set("form_id", String(params.form_id));
    if (params.status) qs.set("status", params.status);
    if (params.from) qs.set("from", params.from);
    if (params.to) qs.set("to", params.to);
    if (params.q && params.q.trim()) qs.set("q", params.q.trim());
    if (params.q && params.q.trim() && params.q_field_id) {
      qs.set("q_field_id", String(params.q_field_id));
    }
    const q = qs.toString();
    return request<{ active: number; archived: number }>(
      `/api/submissions/archive/counts${q ? `?${q}` : ""}`,
      { auth: true }
    );
  },

  async getSubmission(publicId: string): Promise<SubmissionDetail> {
    return request<SubmissionDetail>(`/api/submissions/${publicId}`, { auth: true });
  },

  // ---------------------------------------------------------------------------
  // Staff Attachments (docs/plans/staff-attachments.md).
  //
  // The upload does NOT go through `request()`: that helper forces
  // `Content-Type: application/json` and `JSON.stringify`s the body, which would
  // base64 a video into a JSON string. The raw File is sent as the request body
  // and the server streams it straight to Google, so nothing is buffered on
  // either side.
  // ---------------------------------------------------------------------------
  async listAttachments(publicId: string): Promise<{
    attachments: SubmissionAttachment[];
    links: SubmissionLink[];
    can_upload: boolean;
    enabled: boolean;
    folder_valid: boolean;
    max: number;
  }> {
    return request(`/api/submissions/${publicId}/attachments`, { auth: true });
  },

  // ---------------------------------------------------------------------------
  // Links on the Attachments card (docs/plans/staff-attachments.md §3.6).
  //
  // Ordinary JSON routes, so they go through `request()` — unlike the upload,
  // which needs XHR for progress and a raw body.
  // ---------------------------------------------------------------------------
  async addSubmissionLink(
    publicId: string,
    input: { title: string; url: string }
  ): Promise<SubmissionLink> {
    return request<SubmissionLink>(`/api/submissions/${publicId}/links`, {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  /** Administrators only — the server refuses anyone else. */
  async deleteSubmissionLink(publicId: string, linkId: number): Promise<SubmissionLink[]> {
    return request<SubmissionLink[]>(`/api/submissions/${publicId}/links/${linkId}`, {
      method: "DELETE",
      auth: true,
    });
  },

  async deleteAttachment(publicId: string, attachmentId: number): Promise<SubmissionAttachment[]> {
    return request<SubmissionAttachment[]>(
      `/api/submissions/${publicId}/attachments/${attachmentId}`,
      { method: "DELETE", auth: true }
    );
  },

  /**
   * Mint a short-lived link for one attachment (docs/plans/staff-attachments.md).
   *
   * ★ Called on CLICK, not at render. The old version embedded the 15-minute
   * session access token in the href, so a page left open produced a dead link
   * ("Invalid or expired token") — and a copied link handed over the whole
   * session. This returns a token scoped to one user and one file, good for ten
   * minutes, minted at the moment it is needed.
   */
  async getAttachmentLink(publicId: string, attachmentId: number): Promise<string> {
    const res = await request<{ url: string }>(
      `/api/submissions/${publicId}/attachments/${attachmentId}/link`,
      { method: "POST", auth: true }
    );
    return res.url;
  },

  /**
   * Upload one file.
   *
   * `onProgress` receives 0..1. The 401 -> refresh -> replay path from
   * `request()` is replicated here because a large upload can outlive the access
   * token, and because XHR (unlike fetch) gives us upload progress.
   */
  async uploadAttachment(
    publicId: string,
    file: File,
    onProgress?: (fraction: number) => void
  ): Promise<SubmissionAttachment> {
    const send = (token: string | null): Promise<SubmissionAttachment> =>
      new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", `${API_BASE}/api/submissions/${publicId}/attachments`);
        xhr.withCredentials = true;
        if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);
        xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
        // Percent-encoded: non-ASCII names are legal and a raw header would be
        // mangled by the browser.
        xhr.setRequestHeader("X-File-Name", encodeURIComponent(file.name));
        if (onProgress) {
          xhr.upload.onprogress = (e) => {
            if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
          };
        }
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText) as SubmissionAttachment);
            } catch {
              reject(new ApiError(xhr.status, "The server returned an unreadable response."));
            }
            return;
          }
          let message = xhr.statusText || "Upload failed";
          try {
            const body = JSON.parse(xhr.responseText) as { error?: string };
            if (body?.error) message = body.error;
          } catch {
            // keep the status text
          }
          reject(new ApiError(xhr.status, message));
        };
        xhr.onerror = () =>
          reject(
            new ApiError(
              0,
              "The upload did not finish. Very large files (long video or audio) can time out — try a smaller file or a faster connection."
            )
          );
        xhr.send(file);
      });

    try {
      return await send(getToken());
    } catch (err) {
      // One retry after a token refresh, exactly like `request()`.
      if (err instanceof ApiError && err.status === 401) {
        const fresh = await refreshAccessToken();
        if (fresh) return send(fresh);
      }
      throw err;
    }
  },

  // Archive / restore. Available to staff and school contacts as well as
  // admins; both return the refreshed detail so the caller never has to guess the
  // new state. Archiving an already-archived row (or restoring an active one)
  // answers 409 — surface that message rather than assuming it cannot happen,
  // because the button label is read from the row the viewer loaded, which may be
  // stale.
  async archiveSubmission(publicId: string): Promise<SubmissionDetail> {
    return request<SubmissionDetail>(`/api/submissions/${publicId}/archive`, {
      method: "POST",
      auth: true,
    });
  },

  async restoreSubmission(publicId: string): Promise<SubmissionDetail> {
    return request<SubmissionDetail>(`/api/submissions/${publicId}/restore`, {
      method: "POST",
      auth: true,
    });
  },

  // ★ ADMIN ONLY, and irreversible — the one submission action that cannot be
  // walked back, which is why it is not in the same role list as archive and
  // restore above.
  //
  // The server refuses with 409 unless the submission is ALREADY archived, and
  // that rule lives in the DELETE's own WHERE clause rather than in a read-then-
  // delete here (two concurrent clicks must not both report success). So a caller
  // should only ever offer this for a row it has seen archived — but it must
  // still surface the 409, because the row the viewer is looking at may be stale.
  //
  // 204 on success, so there is nothing to return and nothing to show: the caller
  // owns what happens next (reload the list, or leave the detail page).
  async deleteSubmission(publicId: string): Promise<void> {
    return request<void>(`/api/submissions/${publicId}`, { method: "DELETE", auth: true });
  },

  async updateSubmissionStatus(
    publicId: string,
    status: SubmissionStatus
  ): Promise<void> {
    return request<void>(`/api/submissions/${publicId}/status`, {
      method: "PATCH",
      auth: true,
      body: { status },
    });
  },

  async updateSubmissionValues(
    publicId: string,
    answers: SubmissionAnswer[],
    options?: { staffOnly?: boolean }
  ): Promise<SubmissionDetail> {
    return request<SubmissionDetail>(`/api/submissions/${publicId}/values`, {
      method: "PUT",
      auth: true,
      body: { answers, staff_only: options?.staffOnly ?? false },
    });
  },

  /**
   * Writes ONE staff-only column across many submissions, for the grid's bulk
   * column editor (docs/plans/column-bulk-edit.md). The server answers per row:
   * `saved` counts the writes that landed and `failed` names the rows it refused
   * (archived, moved school, no grant) — a partial success is the normal shape,
   * not an error, so the caller keeps the drafts of the failed rows.
   *
   * `updates` is capped at 500 by the server; `useColumnEdit` chunks below that.
   */
  async updateSubmissionValuesBatch(
    updates: { public_id: string; answers: SubmissionAnswer[] }[]
  ): Promise<{ saved: number; failed: { public_id: string; error: string }[] }> {
    return request<{ saved: number; failed: { public_id: string; error: string }[] }>(
      "/api/submissions/values/batch",
      { method: "PUT", auth: true, body: { staff_only: true, updates } }
    );
  },

  // -------------------------------------------------------------------------
  // Submission ad-hoc staff-only fields
  // -------------------------------------------------------------------------
  async listAdhocFields(publicId: string): Promise<AdhocField[]> {
    return request<AdhocField[]>(`/api/submissions/${publicId}/adhoc`, { auth: true });
  },

  async createAdhocField(
    publicId: string,
    input: {
      label: string;
      type: string;
      options?: string[] | null;
      value: string | number | boolean | string[] | null;
    }
  ): Promise<AdhocField> {
    return request<AdhocField>(`/api/submissions/${publicId}/adhoc`, {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  async updateAdhocField(
    publicId: string,
    fieldId: number,
    input: {
      label: string;
      type: string;
      options?: string[] | null;
      value: string | number | boolean | string[] | null;
    }
  ): Promise<AdhocField> {
    return request<AdhocField>(`/api/submissions/${publicId}/adhoc/${fieldId}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  async deleteAdhocField(publicId: string, fieldId: number): Promise<AdhocField[]> {
    return request<AdhocField[]>(`/api/submissions/${publicId}/adhoc/${fieldId}`, {
      method: "DELETE",
      auth: true,
    });
  },

  // Make a captured (Google Form) question a real field on the form. ADMIN only —
  // it writes the form's definition and rewrites other submissions' answers.
  // Returns the new field, the migrated count, and the re-read submission.
  async promoteAdhocField(
    publicId: string,
    fieldId: number,
    input?: {
      type?: FieldType;
      options?: string[] | null;
      required?: boolean;
      staff_only?: boolean;
      backfill?: boolean;
    }
  ): Promise<PromoteAdhocResult> {
    return request<PromoteAdhocResult>(
      `/api/submissions/${publicId}/adhoc/${fieldId}/promote`,
      { method: "POST", auth: true, body: input ?? {} }
    );
  },

  // -------------------------------------------------------------------------
  // Public (anonymous) parent submission
  // -------------------------------------------------------------------------
  async listPublicForms(slug?: string): Promise<PublicForm[]> {
    const qs = slug ? `?org=${encodeURIComponent(slug)}` : "";
    return request<PublicForm[]>(`/api/forms/public${qs}`, { auth: false });
  },

  async getPublicForm(id: number, slug?: string): Promise<PublicForm> {
    const qs = slug ? `?org=${encodeURIComponent(slug)}` : "";
    return request<PublicForm>(`/api/forms/${id}/public${qs}`, { auth: false });
  },

  async submitForm(
    input: {
      form_id: number;
      answers: { field_id: number; value: string | number | boolean | string[] | null }[];
    },
    slug?: string
  ): Promise<{ public_id: string; message: string }> {
    const qs = slug ? `?org=${encodeURIComponent(slug)}` : "";
    return request<{ public_id: string; message: string }>(`/api/submissions${qs}`, {
      method: "POST",
      auth: false,
      body: input,
    });
  },

  async getSubmissionPublic(publicId: string, slug?: string): Promise<{
    public_id: string;
    status: string;
    submitted_at: string;
    form_name: string;
  }> {
    const qs = slug ? `?org=${encodeURIComponent(slug)}` : "";
    return request<{ public_id: string; status: string; submitted_at: string; form_name: string }>(
      `/api/submissions/${publicId}/public${qs}`,
      { auth: false }
    );
  },

  // -------------------------------------------------------------------------
  // Export (admin)
  // -------------------------------------------------------------------------
  async exportPreview(params: {
    form_id: number;
    school_id?: number;
    status?: string;
    q?: string;
    q_field_id?: number;
    answer_field_id?: number;
    answer_field_id_by_form?: Record<number, number>;
    answer_value?: string;
  }): Promise<ExportPreview> {
    const qs = new URLSearchParams({ form_id: String(params.form_id) });
    if (params.school_id !== undefined) qs.set("school_id", String(params.school_id));
    if (params.status) qs.set("status", params.status);
    if (params.q && params.q.trim()) qs.set("q", params.q.trim());
    if (params.q && params.q.trim() && params.q_field_id) {
      qs.set("q_field_id", String(params.q_field_id));
    }
    if (params.answer_field_id && params.answer_value) {
      qs.set("answer_field_id", String(params.answer_field_id));
      qs.set("answer_value", params.answer_value);
    }
    if (params.answer_field_id_by_form && params.answer_value) {
      qs.set("answer_field_id_by_form", JSON.stringify(params.answer_field_id_by_form));
      qs.set("answer_value", params.answer_value);
    }
    return request<ExportPreview>(`/api/export/preview?${qs.toString()}`, { auth: true });
  },

  /**
   * Build a URL for the CSV export that includes the current auth token.
   * CSV is fetched as a blob & downloaded.
   */
  async exportCsv(params: {
    form_id: number;
    school_id?: number;
    status?: string;
    include_staff_only?: boolean;
  }): Promise<void> {
    const qs = new URLSearchParams({ form_id: String(params.form_id) });
    if (params.school_id !== undefined) qs.set("school_id", String(params.school_id));
    if (params.status) qs.set("status", params.status);
    if (params.include_staff_only) qs.set("include_staff_only", "1");

    const res = await fetch(`${API_BASE}/api/export/csv?${qs.toString()}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      credentials: "include",
    });
    if (!res.ok) throw new ApiError(res.status, "Export failed");

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `submissions-export.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },

  // -------------------------------------------------------------------------
  // Reports (admin + staff)
  //
  // The preview and the download share one query contract, so the grid on
  // screen is always exactly what lands in the file.
  // -------------------------------------------------------------------------

  // Serialize a ReportQuery into the query string both report endpoints accept.
  // Empty/nullish filters are omitted so the URL stays readable.
  // (Defined as a module-level helper below — see `reportQueryString`.)
  async reportPreview(query: ReportQuery): Promise<ReportPreview> {
    return request<ReportPreview>(`/api/reports/preview?${reportQueryString(query)}`, { auth: true });
  },

  // Download the report in the requested format. Fetched as a blob because the
  // response is a file, not JSON, and then handed to the browser's downloader.
  async reportExport(query: ReportQuery, format: ReportFormat): Promise<void> {
    const qs = reportQueryString(query);
    const res = await fetch(`${API_BASE}/api/reports/export?${qs}&format=${format}`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      credentials: "include",
    });
    if (!res.ok) {
      let message = "Report export failed";
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        // non-JSON error body — keep the generic message
      }
      throw new ApiError(res.status, message);
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `report.${format}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  },

  // --- Saved views (per-user) ---

  async listReportViews(): Promise<ReportView[]> {
    const data = await request<{ views: ReportView[] }>("/api/reports/views", { auth: true });
    return data.views;
  },

  async createReportView(input: ReportViewInput): Promise<ReportView> {
    const data = await request<{ view: ReportView }>("/api/reports/views", {
      method: "POST",
      auth: true,
      body: input,
    });
    return data.view;
  },

  async updateReportView(id: number, patch: Partial<ReportViewInput>): Promise<ReportView> {
    const data = await request<{ view: ReportView }>(`/api/reports/views/${id}`, {
      method: "PUT",
      auth: true,
      body: patch,
    });
    return data.view;
  },

  async deleteReportView(id: number): Promise<void> {
    await request<void>(`/api/reports/views/${id}`, { method: "DELETE", auth: true });
  },

  async setDefaultReportView(id: number): Promise<ReportView> {
    const data = await request<{ view: ReportView }>(`/api/reports/views/${id}/default`, {
      method: "POST",
      auth: true,
    });
    return data.view;
  },

  // Stamp last_used_at. Fire-and-forget from the UI's point of view.
  async useReportView(id: number): Promise<ReportView> {
    const data = await request<{ view: ReportView }>(`/api/reports/views/${id}/use`, {
      method: "POST",
      auth: true,
    });
    return data.view;
  },

  // -------------------------------------------------------------------------
  // Saved field Views (docs/plans/views-page.md) — admin-only, org-shared.
  // Every call is by `publicId` (the handle in the View's link).
  // -------------------------------------------------------------------------

  async listFieldViews(): Promise<FieldView[]> {
    const data = await request<{ views: FieldView[] }>("/api/views", { auth: true });
    return data.views;
  },

  async createFieldView(input: FieldViewInput): Promise<FieldView> {
    const data = await request<{ view: FieldView }>("/api/views", {
      method: "POST",
      auth: true,
      body: input,
    });
    return data.view;
  },

  async updateFieldView(publicId: string, patch: Partial<FieldViewInput>): Promise<FieldView> {
    const data = await request<{ view: FieldView }>(`/api/views/${encodeURIComponent(publicId)}`, {
      method: "PUT",
      auth: true,
      body: patch,
    });
    return data.view;
  },

  async deleteFieldView(publicId: string): Promise<void> {
    await request<void>(`/api/views/${encodeURIComponent(publicId)}`, {
      method: "DELETE",
      auth: true,
    });
  },

  async setDefaultFieldView(publicId: string): Promise<FieldView> {
    const data = await request<{ view: FieldView }>(
      `/api/views/${encodeURIComponent(publicId)}/default`,
      { method: "POST", auth: true }
    );
    return data.view;
  },

  async useFieldView(publicId: string): Promise<FieldView> {
    const data = await request<{ view: FieldView }>(
      `/api/views/${encodeURIComponent(publicId)}/use`,
      { method: "POST", auth: true }
    );
    return data.view;
  },

  async getFieldViewRecords(
    publicId: string,
    opts: { offset?: number; limit?: number } = {}
  ): Promise<FieldViewRecords> {
    const qs = new URLSearchParams();
    if (opts.offset !== undefined && opts.offset > 0) qs.set("offset", String(opts.offset));
    if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    return request<FieldViewRecords>(
      `/api/views/${encodeURIComponent(publicId)}/records${q ? `?${q}` : ""}`,
      { auth: true }
    );
  },

  // -------------------------------------------------------------------------
  // Documents (generated Google Docs)
  // -------------------------------------------------------------------------
  // List generated Google Docs, scoped to the caller (staff → own school,
  // admin → organization). Enriched with submission + school + label data.
  async listDocuments(): Promise<DocumentRow[]> {
    return request<DocumentRow[]>("/api/documents", { auth: true });
  },

  // Create a row in the Generate Document panel (docs/plans/google-doc.md §16).
  // One row = one pending document, carrying the Course Title staff typed and
  // the Status they picked. Nothing is generated yet.
  async createDocument(input: {
    submission_id: number;
    course_title: string;
    report_status: string;
  }): Promise<DocumentRow> {
    return request<DocumentRow>("/api/documents", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  // Edit a row that has not been generated yet. The server answers 409 once the
  // row has produced a document.
  async updateDocument(
    id: number,
    input: { course_title: string; report_status: string }
  ): Promise<DocumentRow> {
    return request<DocumentRow>(`/api/documents/${id}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  // Delete a row that has not been generated yet (the edit drawer's Delete). The
  // server answers 409 once the row has produced a document.
  async deleteDocument(id: number): Promise<void> {
    await request<void>(`/api/documents/${id}`, {
      method: "DELETE",
      auth: true,
    });
  },

  /**
   * Remove a GENERATED document: trashes its Google Doc and deletes the row
   * (docs/plans/document-naming.md §13). Admin-only — it needs the Overwrite
   * capability. The file is trashed, not destroyed, so it is recoverable in Drive
   * for 30 days.
   */
  async removeDocument(id: number): Promise<void> {
    await request<void>(`/api/documents/${id}/remove`, {
      method: "POST",
      auth: true,
    });
  },

  // -------------------------------------------------------------------------
  // Test Assigned (docs/plans/test-assigned.md §5)
  // -------------------------------------------------------------------------
  // One row per (Course Title, Assigned) pair. All four routes answer 403 when
  // the feature is switched off in Settings.
  async listTestAssignments(publicId: string): Promise<TestAssignment[]> {
    return request<TestAssignment[]>(`/api/submissions/${publicId}/test-assignments`, {
      auth: true,
    });
  },

  async createTestAssignment(
    publicId: string,
    input: { course_title: string; assigned: TestAssignedValue }
  ): Promise<TestAssignment> {
    return request<TestAssignment>(`/api/submissions/${publicId}/test-assignments`, {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  async updateTestAssignment(
    publicId: string,
    id: number,
    input: { course_title: string; assigned: TestAssignedValue }
  ): Promise<TestAssignment> {
    return request<TestAssignment>(`/api/submissions/${publicId}/test-assignments/${id}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  async deleteTestAssignment(publicId: string, id: number): Promise<void> {
    await request<void>(`/api/submissions/${publicId}/test-assignments/${id}`, {
      method: "DELETE",
      auth: true,
    });
  },

  // Generate THIS row's document. Fire-and-forget on the server; returns the row
  // as Pending. One-shot: the server answers 403 for a non-admin on a row that
  // has already been generated.
  async generateDocument(id: number): Promise<DocumentRow> {
    return request<DocumentRow>(`/api/documents/${id}/generate`, {
      method: "POST",
      auth: true,
    });
  },

  // Re-run generation for a Failed (or Pending) document. ADMIN ONLY — the
  // override for a row staff have already used up. Fire-and-forget on the
  // server; returns the refreshed row (may still be Pending while the doc
  // is generated asynchronously).
  async retryDocument(id: number): Promise<DocumentRow> {
    return request<DocumentRow>(`/api/documents/${id}/retry`, {
      method: "POST",
      auth: true,
    });
  },

  // Force a brand-new document from the row's CURRENT inputs, even if it is
  // already Completed. ADMIN ONLY — the explicit override (§16.2 R11).
  // ★ `reason` is required (docs/plans/regenerate-reason.md). Regenerating
  // replaces a letter a family may already hold, so the server refuses the call
  // without one and records it with the caller's name.
  async regenerateDocument(id: number, reason: string): Promise<DocumentRow> {
    return request<DocumentRow>(`/api/documents/${id}/regenerate`, {
      method: "POST",
      auth: true,
      body: { reason },
    });
  },

  /** A document row's history: who did what, when, and why. */
  async listDocumentEvents(id: number): Promise<DocumentEvent[]> {
    return request<DocumentEvent[]>(`/api/documents/${id}/events`, { auth: true });
  },

  /**
   * Fetch a generated document as a PDF blob. Used for the inline preview
   * ("View PDF") and for the explicit download action. Uses a direct fetch
   * with the access token (the shared `request()` assumes JSON). Returns a
   * Blob with type application/pdf, or throws on a non-OK response.
   */
  async getDocumentPdf(id: number): Promise<Blob> {
    const res = await fetch(`${API_BASE}/api/documents/${id}/pdf`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      credentials: "include",
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      throw new ApiError(
        res.status,
        (body as { error?: string } | null)?.error || "Could not load PDF"
      );
    }
    return res.blob();
  },

  /**
   * Fetch the PDF and return a temporary object URL usable in an <iframe>/<embed>.
   * Caller is responsible for `URL.revokeObjectURL(url)` when done.
   */
  async getDocumentPdfUrl(id: number): Promise<string> {
    const blob = await this.getDocumentPdf(id);
    return URL.createObjectURL(blob);
  },

  /**
   * Return the direct URL to the PDF endpoint for this document, with the
   * access token passed as a `?token=` query param. Chrome's built-in PDF
   * viewer can't render a `blob:` URL in an <iframe> (the embedder loads but
   * the body stays empty), so the iframe must point straight at the endpoint.
   * Because the endpoint also accepts the Bearer header, this URL form is only
   * used for the inline <iframe> preview where the header can't be sent.
   */
  async getDocumentPdfSrc(id: number): Promise<string> {
    const token = getToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : "";
    return `${API_BASE}/api/documents/${id}/pdf${qs}`;
  },

  // -------------------------------------------------------------------------
  // Webhook intake log (admin only — Q2: `role === 'admin'` is the single gate)
  // -------------------------------------------------------------------------

  /**
   * One page of inbound webhook attempts, plus the counters for the SAME filter.
   * The stats come back with the page on purpose: a stats strip that computes
   * its own number differently from its grid is the classic "showing 100 of 118"
   * bug.
   */
  async listWebhookEvents(query: WebhookEventQuery = {}): Promise<WebhookEventPage> {
    const qs = webhookQueryString(query);
    return request<WebhookEventPage>(`/api/webhook/events${qs ? `?${qs}` : ""}`, {
      auth: true,
    });
  },

  /** One row including the stored payload — used by the detail drawer. */
  async getWebhookEvent(id: number): Promise<WebhookEventDetail> {
    return request<WebhookEventDetail>(`/api/webhook/events/${id}`, { auth: true });
  },

  /**
   * The counters the dashboard (Q9) and the republish prompt (Q4) need without
   * pulling a page of rows. `days` defaults to 7 server-side and `0` means all
   * time (the dashboard's window picker); `form_id` makes it per-form.
   */
  async getWebhookEventSummary(params: { days?: number; form_id?: number } = {}): Promise<WebhookEventSummary> {
    const qs = new URLSearchParams();
    if (params.days != null) qs.set("days", String(params.days));
    if (params.form_id != null) qs.set("form_id", String(params.form_id));
    const suffix = qs.toString();
    return request<WebhookEventSummary>(`/api/webhook/events/summary${suffix ? `?${suffix}` : ""}`, {
      auth: true,
    });
  },

  /**
   * Re-deliver one stored attempt through today's intake rules. One-shot (Q5):
   * the server refuses with a 409 once a succeeding replay exists, because
   * `createSubmission` mints a fresh id on every call and a second replay would
   * silently file a duplicate submission.
   *
   * A 200 does NOT mean delivery succeeded — the outcome is in the body — so
   * callers must read `status` rather than assume success from the response code.
   */
  async replayWebhookEvent(id: number): Promise<WebhookReplayResult> {
    return request<WebhookReplayResult>(`/api/webhook/events/${id}/replay`, {
      method: "POST",
      auth: true,
    });
  },

  /**
   * Replay every eligible failed attempt for a form (or an explicit id list).
   * The server re-derives `form_id` mode in SQL: only failed rows with a stored
   * payload and no succeeding replay, oldest first, so recovered submissions are
   * numbered in the order they originally arrived.
   */
  async replayWebhookEvents(input: {
    event_ids?: number[];
    form_id?: number;
  }): Promise<WebhookBulkReplayResult> {
    return request<WebhookBulkReplayResult>("/api/webhook/events/replay", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  // ---------------------------------------------------------------------------
  // System Messages
  //
  // Two different readers over one table, and they must not be confused:
  //   - `listActiveSystemMessages` is the DELIVERY view — active messages this
  //     user has not closed out, filtered by their role, capped at three by the
  //     server.
  //   - `listSystemMessages` is the AUTHORING view for admins — everything in
  //     the organization, active or not, because an inactive message has to be
  //     visible in the panel in order to be switched back on.
  // The admin list is NOT a superset of the active one: a message can be active
  // and still be absent from a given user's active feed (wrong audience, or
  // already dismissed).
  // ---------------------------------------------------------------------------

  /** The authoring view: every message in the caller's organization, newest
   *  first. Admin-only — the server answers 403 to anyone else. */
  async listSystemMessages(): Promise<SystemMessage[]> {
    return request<SystemMessage[]>("/api/system-messages", { auth: true });
  },

  /**
   * The delivery view: active messages for the signed-in user that they have
   * not closed out, filtered by the user's role and capped at three.
   *
   * The cap is applied by the server as part of the same statement as the role
   * filter, so this list is already the complete set to render. Do NOT slice it
   * client-side: a client slice would look identical here and would quietly
   * deny the existence of anything past the third row.
   */
  async listActiveSystemMessages(): Promise<SystemMessage[]> {
    return request<SystemMessage[]>("/api/system-messages/active", { auth: true });
  },

  /**
   * Author a new message. `active` defaults to false server-side, so a message
   * created without it is stored but not delivered — the panel has to switch it
   * on. An omitted `audience` means every role; `[]` means nobody.
   */
  async createSystemMessage(input: {
    title: string;
    body?: string;
    active?: boolean;
    audience?: string[] | null;
  }): Promise<SystemMessage> {
    return request<SystemMessage>("/api/system-messages", {
      method: "POST",
      auth: true,
      body: input,
    });
  },

  /**
   * Edit a message. Only the keys present in `input` are changed — an absent key
   * means "leave it alone", NOT "clear it", so a title-only save preserves the
   * body and the audience. To re-broadcast an edit that narrowed the audience,
   * pass `audience: null` explicitly (which the server stores as "every role");
   * to narrow it to nobody, pass `audience: []`. Those two are different
   * requests and the server treats them differently.
   */
  async updateSystemMessage(
    id: number,
    input: {
      title?: string;
      body?: string;
      active?: boolean;
      audience?: string[] | null;
    }
  ): Promise<SystemMessage> {
    return request<SystemMessage>(`/api/system-messages/${id}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  /**
   * Delete a message outright. This is the hard delete, not a deactivation: the
   * server deletes the message row and then everyone's per-user close-out rows
   * for it, so a user who had dismissed it is not left holding a dismissal for a
   * message that no longer exists. (That second delete is an explicit statement
   * in `deleteSystemMessage` — there is no foreign key on the dismissals table,
   * so nothing cascades.) Prefer `updateSystemMessage(id, { active: false })` to
   * stop delivery while keeping the wording — that one is reversible.
   */
  async deleteSystemMessage(id: number): Promise<{ deleted: boolean }> {
    return request<{ deleted: boolean }>(`/api/system-messages/${id}`, {
      method: "DELETE",
      auth: true,
    });
  },

  /**
   * Close a message out for the CURRENT user only. Idempotent: a second call for
   * the same message is a success, not a conflict, so a double-click or a
   * retried request cannot fail. The dismissal is per user, so it does not hide
   * the message from anyone else.
   */
  async dismissSystemMessage(id: number): Promise<{ dismissed: boolean }> {
    return request<{ dismissed: boolean }>(`/api/system-messages/${id}/dismiss`, {
      method: "POST",
      auth: true,
    });
  },

  // ---------------------------------------------------------------------------
  // Roles (Settings → Roles).
  //
  // The catalog is ADMIN-MANAGED DATA, not a fixed list: a role is a row in
  // `dbo.roles` and an administrator can add one. Two consequences that shape
  // these five methods:
  //   * roles are INSTALLATION-WIDE. There is no per-organization role, because
  //     `users.role` is a foreign key onto a globally unique key — so creating a
  //     role in one organization makes its key available to every organization,
  //     and the delete guard censuses references across all of them.
  //   * DELETE is guarded by an integrity rule rather than being unconditional.
  //     `GET /:key/usage` is the same census the delete runs, exposed so the UI
  //     can disable the button with a reason instead of letting the admin click
  //     and read a refusal.
  // ---------------------------------------------------------------------------

  /**
   * The whole role catalog.
   *
   * This is the ONE endpoint in this group that wraps its payload (`{ roles }`),
   * and the only one any authenticated account may read — a role's label is a
   * display string, and every screen that names a role needs it to render. The
   * usage census below is the exception: it aggregates over accounts and is
   * administrator-only.
   */
  async listRoles(): Promise<RoleRow[]> {
    const res = await request<{ roles: RoleRow[] }>("/api/roles", { auth: true });
    return res.roles;
  },

  /**
   * Where one role is referenced, counted across all five channels, plus a total
   * and whether the role is a built-in.
   *
   * Call this to explain WHY a delete is unavailable, not merely to decide that
   * it is: the count is what turns "in use" into "in use by 3 user accounts, 1
   * form field access list" — the difference between a stale experiment and 40
   * live accounts. Administrator-only, because it aggregates over accounts.
   */
  async getRoleUsage(key: string): Promise<RoleUsageReport> {
    return request<RoleUsageReport>(`/api/roles/${encodeURIComponent(key)}/usage`, { auth: true });
  },

  /**
   * Create a role. Administrator-only.
   *
   * `role_key` may be omitted, in which case the server derives it from the label
   * — send it only when the derived key is wrong. `built_in` is deliberately NOT
   * a parameter here: only the boot seed can create a built-in, so an
   * administrator cannot mint a role that is then undeletable.
   */
  async createRole(input: {
    role_key?: string;
    label: string;
    description?: string;
    badge?: string;
    can_view?: boolean;
    can_edit?: boolean;
    can_export?: boolean;
    can_report?: boolean;
    school_scoped?: boolean;
    is_admin?: boolean;
  }): Promise<RoleRow> {
    return request<RoleRow>("/api/roles", { method: "POST", auth: true, body: input });
  },

  /**
   * Update a role's label, description, badge or capabilities. Administrator-only.
   *
   * `role_key` is intentionally not accepted: renaming a key would orphan every
   * reference to it, and it would do so SILENTLY in the four JSON stores, which
   * have no foreign key to fail. Set `is_admin` true through `createRole` if that
   * is the intent — the update path refuses to GRANT administrator power, so the
   * decision stays a create-time one an admin makes on purpose.
   *
   * On a built-in, only `label`, `description` and `badge` are accepted; the six
   * security flags are re-derived at every server start, so the API refuses to
   * change them rather than accepting an edit that would silently revert.
   */
  async updateRole(
    key: string,
    input: {
      label?: string;
      description?: string;
      badge?: string;
      can_view?: boolean;
      can_edit?: boolean;
      can_export?: boolean;
      can_report?: boolean;
      school_scoped?: boolean;
      is_admin?: boolean;
    }
  ): Promise<RoleRow> {
    return request<RoleRow>(`/api/roles/${encodeURIComponent(key)}`, {
      method: "PUT",
      auth: true,
      body: input,
    });
  },

  /**
   * Delete a role. Administrator-only.
   *
   * Refused with 409 in two cases, and the refusal carries the census, so prefer
   * calling `getRoleUsage` first and disabling the button with the reason: a
   * built-in role is never deletable, and a role still referenced anywhere in the
   * installation is held back until those references are reassigned. The check
   * covers five stores because the foreign key covers only one of them — a
   * delete-then-recreate would silently restore every grant held inside the four
   * JSON stores, so those count too.
   */
  async deleteRole(key: string): Promise<{ deleted: RoleRow }> {
    return request<{ deleted: RoleRow }>(`/api/roles/${encodeURIComponent(key)}`, {
      method: "DELETE",
      auth: true,
    });
  },
};
