import { z } from "zod";
import { FORM_STATUS, SUBMISSION_STATUS, FIELD_TYPES, REPORT_FORMATS, FORM_VISIBILITY, TEST_ASSIGNED_VALUES, FIELD_CONDITION_OPS } from "./db/schema.js";

// -----------------------------------------------------------------------------
// Per-form document options (docs/plans/per-form-document-options.md §3.2)
// -----------------------------------------------------------------------------
// One option = one column of the Generate Document panel. Exactly the two known
// keys, in order: `key` maps to a physical column on dbo.documents, so a third
// key would need a migration and must not slip through validation.
export const docOptionSchema = z
  .object({
    key: z.enum(["course_title", "report_status"]),
    kind: z.enum(["text", "select"]),
    label: z.string().trim().min(1, "An option needs a label").max(40),
    doc_label: z.string().trim().min(1, "An option needs a template label").max(60),
    required: z.boolean(),
    max_length: z.number().int().min(1).max(500).optional(),
    options: z.array(z.string().trim().min(1).max(40)).min(2).max(20).optional(),
    default: z.string().trim().optional(),
  })
  .superRefine((o, ctx) => {
    if (o.kind === "select") {
      if (!o.options) {
        ctx.addIssue({ code: "custom", path: ["options"], message: "A select option needs its values" });
      } else if (o.default !== undefined && !o.options.includes(o.default)) {
        ctx.addIssue({
          code: "custom",
          path: ["default"],
          message: "The default must be one of the option's values",
        });
      }
    } else if (o.options) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: "A text option cannot carry a fixed value list",
      });
    }
  });

export const docOptionsSchema = z
  .array(docOptionSchema)
  .length(2, "A form has exactly two document options")
  .refine(
    (o) => o[0]?.key === "course_title" && o[1]?.key === "report_status",
    "Options must be [course_title, report_status]"
  );

// -----------------------------------------------------------------------------
// Role keys
// -----------------------------------------------------------------------------
// A role key is a reference into `dbo.roles`, which is admin-managed data — so no
// schema in this file can enumerate the valid values. Every `z.enum(ROLES)` that
// used to sit on a role field was a claim baked in at MODULE LOAD, and the moment
// an admin could add a role it became a rule that refused the feature working.
//
// What the schema still owns is the SHAPE: a non-empty key of at most 40
// characters (the column width, and the FK's requirement), lowercased so a caller
// cannot create a second spelling of an existing key. Whether the key EXISTS is a
// database question, asked by the handler that needs the answer — see
// `getRoleByKey`. That split is deliberate: zod answering "no such role" would
// report it as `VALIDATION_FAILED`, a 400 about the body's shape, when the body's
// shape was fine and the value was simply not something the catalog holds.
export const roleKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .transform((s) => s.toLowerCase())
  .refine((s) => /^[a-z][a-z0-9_]*$/.test(s), {
    message: "role keys must start with a letter and contain only a-z, 0-9 and _",
  });

// -----------------------------------------------------------------------------
// Auth
// -----------------------------------------------------------------------------
// Public self-registration. Deliberately narrow: the only thing a caller gets to
// choose is their own identity (email/password/name) and their school. The
// organization comes from `DEFAULT_ORG_REGISTRATION` on the server and the role
// is fixed to `cdm_contact` (School Contact) by the route, so an anonymous
// caller can neither pick a tenant nor grant themselves `admin` (see
// POST /api/auth/seed-admin for the deliberate, controlled way to create an
// administrator).
//
// There is no `role` field here on purpose: Zod strips unknown keys, so a body
// carrying `role: "admin"` is discarded rather than honoured. The role is a
// server-side constant in the route, not a default the caller can override —
// which is also why `register.test.ts` asserts the route's `createUser` call
// does not read the role from the request.
export const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(100),
  display_name: z.string().min(1).max(120),
  school_id: z.number().int().positive(),
});

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

// Self-service password change (any authenticated role). The current password is
// required as re-authentication: the bearer token alone must never be enough to
// set a new password, or a borrowed session could permanently seize an account.
// Same 8-char floor as registration. `confirm` is intentionally absent — matching
// the two new-password fields is a client-side concern only.
export const changePasswordSchema = z
  .object({
    current_password: z.string().min(1).max(100),
    new_password: z.string().min(8).max(100),
  })
  .refine((v) => v.current_password !== v.new_password, {
    message: "New password must be different from the current password",
    path: ["new_password"],
  });

// Select-mode login (test/demo): pick a user by id, optionally constrained to an
// org, with no password. Used by the "Select User (Test)" login form.
export const selectLoginSchema = z.object({
  userId: z.number().int().positive(),
  organizationId: z.number().int().positive().optional().nullable(),
});

// Query params for the select-mode user dropdown.
export const selectUsersQuerySchema = z.object({  org: z.string().min(1).max(60).optional(),
});

// View As (docs/plans/view-as.md): the administrator names the user to view as.
export const viewAsSchema = z.object({
  user_id: z.number().int().positive(),
});

export const refreshSchema = z.object({
  refresh_token: z.string().optional(),
});

// -----------------------------------------------------------------------------
// Users (admin Settings → Users panel)
// -----------------------------------------------------------------------------
export const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(100),
  display_name: z.string().min(1).max(120),
  // A catalog key, checked by the route against `dbo.roles` so an unknown one is a
  // 400 naming the value rather than an FK violation the error handler turns into
  // a 500.
  role: roleKeySchema.default("staff"),
  school_id: z.number().int().positive().optional().nullable(),
  organization_id: z.number().int().positive().optional().nullable(),
  // Whether the account is offered in the select-mode ("Test") login dropdown.
  // Optional and OFF by default — a new account is never test-visible unless the
  // caller asks for it (see `listUsersForSelect`).
  show_on_test_screen: z.boolean().optional(),
});

export const updateUserSchema = z
  .object({
    display_name: z.string().min(1).max(120).optional(),
    email: z.string().email().optional(),
    active: z.boolean().optional(),
    role: roleKeySchema.optional(),
    school_id: z.number().int().positive().optional().nullable(),
    organization_id: z.number().int().positive().optional().nullable(),
    show_on_test_screen: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

// -----------------------------------------------------------------------------
// Roles (admin Settings → Roles panel)
// -----------------------------------------------------------------------------
// `role_key` is optional on create: when it is absent the route derives one from
// the label. The rules the route then applies, and which this schema cannot:
//   * `ADMIN` normalises to `admin` BEFORE the uniqueness check (roleKeySchema
//     lowercases), because "is this key taken?" has to be asked about the form
//     that will actually be stored or the check passes and the INSERT fails;
//   * `built_in` is NOT a parameter at any layer. Only the boot seed can create a
//     built-in, so an admin cannot mint a role that is then undeletable — the flag
//     would be a way to make your own row permanent.
//
// The four capability booleans and `school_scoped` default to their restrictive
// value (false), so a role created by a half-filled form cannot read or edit
// anything by accident. `is_admin` is deliberately NOT defaulted false-and-hidden:
// it is an explicit opt-in with a schema default of false, and the route refuses
// to SET it true on an existing role through the update path, so granting
// administrator power stays a create-time decision an admin makes on purpose.
export const createRoleSchema = z.object({
  role_key: roleKeySchema.optional(),
  label: z.string().trim().min(1).max(60),
  description: z.string().trim().max(400).default(""),
  badge: z.string().trim().max(40).default("blue"),
  can_view: z.boolean().default(false),
  can_edit: z.boolean().default(false),
  can_export: z.boolean().default(false),
  can_report: z.boolean().default(false),
  school_scoped: z.boolean().default(false),
  is_admin: z.boolean().default(false),
});

// Update. `role_key` is intentionally absent — renaming a key would orphan every
// reference to it, and it would do so SILENTLY in the four JSON stores, which have
// no foreign key to fail. `built_in` is absent for the same reason it is absent on
// create. At least one field must be supplied, so an empty body is a 400 rather
// than a no-op that reads as success.
export const updateRoleSchema = z
  .object({
    label: z.string().trim().min(1).max(60).optional(),
    description: z.string().trim().max(400).optional(),
    badge: z.string().trim().max(40).optional(),
    can_view: z.boolean().optional(),
    can_edit: z.boolean().optional(),
    can_export: z.boolean().optional(),
    can_report: z.boolean().optional(),
    school_scoped: z.boolean().optional(),
    is_admin: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

// -----------------------------------------------------------------------------
// Schools
// -----------------------------------------------------------------------------
// `name` is the only column the database requires — it is the key that a
// submission's typed answer is matched against (see resolveSubmissionSchoolId),
// which is why it has a unique index. The other three are nullable, so a school
// added by hand can leave them blank and be filled in later.
//
// max(50) on grade_level/calendar matches the NVARCHAR(50) columns beside them.
export const createSchoolSchema = z.object({
  name: z.string().min(1).max(200),
  grade_level: z.string().max(50).optional().nullable(),
  calendar: z.string().max(50).optional().nullable(),
  district: z.string().max(200).optional().nullable(),
});

// Every field optional, but at least one must be present — the same shape as
// updateUserSchema above, so a PATCH with `{}` is a 400 rather than a write that
// changes nothing.
export const updateSchoolSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    grade_level: z.string().max(50).nullable().optional(),
    calendar: z.string().max(50).nullable().optional(),
    district: z.string().max(200).nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

// -----------------------------------------------------------------------------
// School name aliases (Settings → School Name Matching)
// docs/plans/school-name-reconciliation.md
// -----------------------------------------------------------------------------
// `submitted_name` is the parent's spelling exactly as the Google Form sent it;
// the server NORMALISES it before storing. `display_name` is optional and
// defaults to the submitted spelling. `school_id` is nullable on purpose — NULL
// is the "Ignore" state, so it must accept null rather than being coerced to a
// number (a `z.coerce.number().nullable()` would turn null into 0 and fail).
export const createSchoolAliasSchema = z.object({
  submitted_name: z.string().min(1).max(200),
  display_name: z.string().min(1).max(200).optional().nullable(),
  school_id: z.union([z.coerce.number().int().positive(), z.null()]).optional(),
});

// -----------------------------------------------------------------------------
// Organizations (admin add/edit)
// -----------------------------------------------------------------------------
export const createOrganizationSchema = z.object({
  name: z.string().min(1).max(120),
  // Slug is auto-derived from the name when absent; otherwise must be a valid
  // slug (lowercase alphanumerics + hyphens). Uniqueness enforced at the route.
  slug: z
    .string()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: "Slug must be lowercase letters, numbers, and hyphens" })
    .optional(),
  description: z.string().max(2000).nullable().optional(),
  // Per-org Google Drive parent folder for generated documents. Blank clears the
  // override (falls back to the global env folder). Optional.
  doc_folder_id: z.string().max(255).nullable().optional(),
  active: z.boolean().default(true),
});

export const updateOrganizationSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    slug: z
      .string()
      .min(1)
      .max(60)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: "Slug must be lowercase letters, numbers, and hyphens" })
      .optional(),
    description: z.string().max(2000).nullable().optional(),
    doc_folder_id: z.string().max(255).nullable().optional(),
    active: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

// -----------------------------------------------------------------------------
// Forms
// -----------------------------------------------------------------------------
const fieldTypeEnum = z.enum(FIELD_TYPES);

export const fieldSchema = z.object({
  // ★ `z.coerce`, for the same reason `submissionAnswerSchema` below uses it: this
  // is a TRANSMITTED id. The designer loads a form, holds each field's id, and
  // sends the whole list back on save (AdminFormDesigner `id: f.id || undefined`)
  // — and on a driver that returns numeric columns as TEXT that id is `"37"`.
  // `z.number()` answered with one "Expected number, received string" per field,
  // all collapsed under the single key `fields` (Zod's `flatten()` keys by
  // `path[0]`), so a description edit reported 13 identical failures that named
  // no field at all.
  //
  // This path was previously exempted as "server-minted, so strict is fine". That
  // reasoning confused WHO MINTED the id with WHAT THE WIRE CARRIES: a value the
  // API served and the API must accept is a transmitted id, whatever its origin.
  id: z.coerce.number().int().positive().optional(),
  label: z.string().min(1).max(200),
  type: fieldTypeEnum,
  options: z.array(z.string().min(1).max(200)).optional().nullable(),
  required: z.boolean().default(false),
  staff_only: z.boolean().default(false),
  sort_order: z.number().int().min(0).default(0),
  placeholder: z.string().max(200).optional().nullable(),
  // Roles that may access an internal (staff_only) field. Absent for
  // parent-facing fields. `null` means UNRESTRICTED (see `fieldAccessRoles`),
  // which is why this must accept null and must not coerce it to an array.
  roles: z.array(roleKeySchema).max(64).optional().nullable(),
});

// The submission-id prefix, e.g. "GOVS" so a form's ids read `GOVS-00001`.
// Sanitized rather than rejected: the value is uppercased and stripped to
// A-Z/0-9 because those are the only characters `formatSubmissionPublicId`
// keeps, and a prefix the admin can see is a prefix they can predict. The 8
// character ceiling matches `generateFormCode`'s title-derived fallback, so a
// typed prefix can never be longer than an automatic one.
//
// A value that sanitizes away to nothing — a blank box, or punctuation only —
// becomes `undefined`, which every writer reads as "leave the stored prefix
// alone". Clearing the box is therefore non-destructive: it can never silently
// drop a form back to the `SUB` fallback and re-prefix ids that already exist.
const formCodeSchema = z
  .string()
  .transform((s) => s.trim().toUpperCase().replace(/[^A-Z0-9]/g, ""))
  .refine((s) => s.length <= 8, { message: "Use 8 characters or fewer" })
  .transform((s) => (s.length > 0 ? s : undefined));

export const createFormSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().optional().nullable(),
  school_id: z.number().int().positive().optional().nullable(),
  doc_folder_id: z.string().max(255).optional().nullable(),
  google_form_url: z.string().max(1000).optional().nullable(),
  // Staff Attachments (docs/plans/staff-attachments.md). Omitted -> OFF and
  // unrestricted, which is what every form created before the feature has.
  attachments_enabled: z.boolean().optional(),
  attachments_roles: z.array(z.string().max(64)).nullable().optional(),
  // A form may be created already private. That is allowed and grants NOBODY:
  // there is no account that "currently sees it", because it did not exist a
  // moment ago (docs/plans/public-private-forms.md §6.4). Omitted -> 'public'.
  visibility: z.enum(FORM_VISIBILITY).optional(),
  // Optional on create. The New Form modal collects a title and an optional
  // school and nothing else — the admin lands in the designer and adds fields
  // there ("Create & Design"). Requiring a field here made that flow
  // impossible: every attempt died on "Validation failed" before a form row was
  // ever inserted. `updateFormSchema.fields` is already optional, so this only
  // brings creation in line with how forms are actually authored.
  fields: z.array(fieldSchema).default([]),
});

export const updateFormSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  description: z.string().optional().nullable(),
  status: z.enum(FORM_STATUS).optional(),
  // Editable here but not on create: a new form's prefix is derived from its
  // title, and the designer's Form Details card is where an admin replaces it
  // with the one they actually want. Changing it re-prefixes only future ids —
  // see the PUT handler, which deliberately never rewrites `public_id`s that
  // have already been issued.
  code: formCodeSchema.optional(),
  doc_folder_id: z.string().max(255).optional().nullable(),
  // Configurable document file name (docs/plans/document-naming.md §5.1). A token
  // template such as `{Student Name}-{Status}-{Date}`; `null` clears it back to
  // the built-in name. Token VALIDITY is not enforced here — an unknown token is
  // written literally and reported by the preview, so the admin can see the
  // mistake rather than being blocked from saving an in-progress edit.
  doc_name_template: z.string().max(300).optional().nullable(),
  // Which Google Doc this form copies. `null` clears it back to the global
  // GOOGLE_DOC_TEMPLATE_ID (docs/plans/per-form-document-options.md D7).
  doc_template_id: z.string().trim().max(255).optional().nullable(),
  // What the Generate Document panel asks for (D3/D5). `null` clears it back to
  // DEFAULT_DOC_OPTIONS. Validated by docOptionsSchema below.
  doc_options: docOptionsSchema.optional().nullable(),
  // Document template VARIANTS (docs/plans/document-variants.md §4.1). `null`
  // clears them; absent leaves them alone. The route replaces the whole list.
  document_templates: z
    .array(
      z.object({
        label: z.string().trim().min(1, "A template needs a label").max(60),
        template_id: z.string().trim().min(1, "A template needs a Google Doc id").max(255),
        statuses: z
          .array(z.string().trim().min(1).max(40))
          .min(1, "A template must claim at least one status")
          .max(10),
      })
    )
    .max(10)
    .optional()
    .nullable(),
  google_form_url: z.string().max(1000).optional().nullable(),
  // Staff Attachments (docs/plans/staff-attachments.md). `attachments_roles`
  // keeps the three states distinct: `null` = unrestricted, `[]` = nobody,
  // `[...]` = exactly those. The route preserves whichever is sent.
  attachments_enabled: z.boolean().optional(),
  attachments_roles: z.array(z.string().max(64)).nullable().optional(),
  // Which answers make up the submission-grid link text, in display order
  // (docs/plans/submission-link-label.md). `null` / `[]` clears the choice and
  // restores the legacy first-non-staff-answer label. The route additionally
  // verifies every id belongs to this form.
  link_field_ids: z.array(z.coerce.number().int().positive()).max(10).optional().nullable(),
  fields: z.array(fieldSchema).optional(),
});

// -----------------------------------------------------------------------------
// Form access — public/private forms (docs/plans/public-private-forms.md §8)
// -----------------------------------------------------------------------------

/**
 * Ask for access to a private form. Only the form id — the USER comes from the
 * session, never the body, so a caller cannot request on someone else's behalf.
 *
 * ★ `z.coerce.number()`, not `z.number()`. The id is ECHOED BACK from a payload
 * the server built, and a numeric column can arrive from the driver as TEXT (see
 * `id-comparison.test.ts`). Strict, every "Request access" click answered
 * `Validation failed — form id: Expected number, received string` — measured on
 * production. The server now also emits a real number (`listAvailableFormsFor`),
 * but the coercion is the environment-independent half: `.int().positive()` still
 * refuses anything that is not a usable id.
 */
export const requestAccessSchema = z.object({
  form_id: z.coerce.number().int().positive(),
});

/** Withdraw the caller's own pending request. Same shape, same reason. */
export const withdrawAccessSchema = z.object({
  form_id: z.coerce.number().int().positive(),
});

/**
 * An administrator's decision on one account's row.
 *
 * ★ `event` is NOT accepted from the body — the server derives it from
 * `decision`. A caller must not be able to label their own action in the audit
 * log, and `revoke` reaching the same `denied` state as `decline` is exactly the
 * case where a caller-supplied label would make the history wrong.
 *
 * ★ Both ids are coerced for the same reason as `requestAccessSchema`: the queue
 * and the bell render ids the server sent, and the buttons post them straight
 * back.
 */
export const decideAccessSchema = z.object({
  user_id: z.coerce.number().int().positive(),
  form_id: z.coerce.number().int().positive(),
  decision: z.enum(["approve", "decline", "revoke"]),
  // A decline carries a reason and the requester sees it (§15 Q5). 400 is the
  // per-field bound; it is deliberately generous rather than derived from a
  // narrower business rule, so a future per-decision limit can still speak.
  note: z.string().max(400).optional().nullable(),
});

/** Set a form's visibility. The backfill side effect is in the handler. */
export const setVisibilitySchema = z.object({
  visibility: z.enum(FORM_VISIBILITY),
});

/**
 * Remove one account's access to one form, from the admin's Edit User drawer.
 *
 * Only the form id — the USER comes from the path, so the body cannot redirect
 * the removal to a different account than the one the admin has open.
 */
export const removeAccessSchema = z.object({
  form_id: z.coerce.number().int().positive(),
});

/**
 * The body of the admin's per-account GRANT (the Add/Edit User drawer's Forms
 * checkbox list). `form_ids` is the COMPLETE set the account should hold after
 * the save, not a delta: the drawer renders a checkbox per private form, and a
 * set is what makes "untick and save" expressible. An empty array is valid — it
 * means "no individual grants", which is how every checkbox is cleared.
 *
 * The user comes from the path, so the body cannot redirect the write to another
 * account. The cap is a sanity bound, not a product limit.
 */
export const grantAccessSchema = z.object({
  form_ids: z.array(z.coerce.number().int().positive()).max(500),
});

// -----------------------------------------------------------------------------
// Submissions (Parent answers — fully anonymous)
// -----------------------------------------------------------------------------
const answerValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).nullable();

// `field_id` / `form_id` here are TRANSMITTED ids, not server-minted ones. JSON
// has no integer type, and callers legitimately hold these ids as text: the
// Google Apps Script reads `field.id` back from `GET /forms/:id/public` and
// posts it verbatim, and anything that round-trips an id through a spreadsheet
// cell or `String()` hands it back as a string. `z.number()` rejected those with
// "Expected number, received string" — an API refusing the very ids it serves.
// `z.coerce` is the correct contract for a transmitted id, and it matches how
// exportQuerySchema / reportQuerySchema already read their ids below.
export const submissionAnswerSchema = z.object({
  field_id: z.coerce.number().int().positive(),
  value: answerValue,
});

export const createSubmissionSchema = z.object({
  form_id: z.coerce.number().int().positive(),
  answers: z.array(submissionAnswerSchema).min(1),
});

// -----------------------------------------------------------------------------
// Webhook-only answer shape (docs/plans/google-form-undefined-fields.md §5)
// -----------------------------------------------------------------------------
// A Google Form that was never defined in this app's designer can only identify
// its questions by TITLE, so the webhook accepts `label` as an alternative to
// `field_id`: a title that matches a defined field is stored against it, and a
// title that matches nothing becomes a per-submission text field.
//
// ★ Deliberately NOT a change to `submissionAnswerSchema` above. That schema is
// shared by `POST /api/submissions` (the in-app parent path, which always has
// real fields) and by `updateSubmissionValuesSchema` (the staff edit path).
// Loosening it would let a parent's answer belong to no field at all — a
// designer mistake that is a loud 400 today and must stay one.
//
// `label` carries no `.max()` on purpose: a question title longer than the
// column is TRUNCATED on capture (plan §8 case 8), not rejected, so a
// too-long title still lands rather than 400-ing the whole submission.
export const webhookAnswerSchema = z
  .object({
    field_id: z.coerce.number().int().positive().nullable().optional(),
    label: z.string().nullable().optional(),
    // Google's own id for the question (`item.getId()` in the Apps Script) — the
    // one identity a RETITLE cannot destroy.
    //
    // ★ This is not `field_id`. `field_id` is `form_fields.id`, this app's own
    // counter, which the Apps Script can only produce by matching the question's
    // TITLE against `GET /api/forms/:id/public`. So a retitle makes `field_id`
    // vanish from the payload entirely — and with it the only identity the
    // webhook had. `item_id` is assigned by Google, survives retitling, and is
    // what `form_fields.source_item_id` stores once an answer has proven the
    // pairing.
    //
    // Accepted as a string OR a number because its shape is Google's business:
    // the Apps Script forwards `item.getId()` verbatim and a spreadsheet
    // round-trip can turn it into a number. No `.max()`, and for the same reason
    // `label` has none — the value is truncated on capture rather than allowed to
    // 400 a submission. It is never used as a lookup key on its own; see
    // `planSubmissionFields`.
    item_id: z.union([z.string(), z.number()]).nullable().optional(),
    value: answerValue,
  })
  .refine((a) => a.field_id != null || (a.label ?? "").trim() !== "", {
    message: "An answer must carry a field_id or a non-empty label",
    path: ["field_id"],
  });

export const createWebhookSubmissionSchema = z.object({
  form_id: z.coerce.number().int().positive(),
  answers: z.array(webhookAnswerSchema).min(1),
});

export const updateSubmissionStatusSchema = z.object({
  status: z.enum(SUBMISSION_STATUS),
});

// Editing a submission's answers (staff/admin correcting parent input).
// `staff_only` marks an explicit save of the staff-only fields, which records
// the auditor (who + when) on the submission.
export const updateSubmissionValuesSchema = z.object({
  answers: z.array(submissionAnswerSchema).min(1),
  staff_only: z.boolean().optional(),
});

// -----------------------------------------------------------------------------
// Generate Document panel (docs/plans/google-doc.md §16.6)
// -----------------------------------------------------------------------------
// One row = one pending document. `course_title` is free text staff type (e.g.
// "Math I", "Spanish I") — it is NOT read from a form field, so it is required
// here; `report_status` is the value written into the template's status label.
//
// ★ Neither is a fixed enum any more (docs/plans/per-form-document-options.md
// D10): the Status list is per form, so `report_status` accepts any short word
// and the ROUTE validates it against that form's own options. The shape stays
// here so a body of the wrong type is still a 400.
export const createDocumentSchema = z.object({
  submission_id: z.coerce.number().int().positive(),
  course_title: z
    .string()
    .trim()
    .min(1, "Course Title is required")
    .max(200, "Course Title must be 200 characters or fewer"),
  report_status: z.string().trim().min(1, "Status is required").max(40),
});

// Editing a row that has not been generated yet. Same fields, no submission id —
// a row never moves between submissions.
export const updateDocumentSchema = createDocumentSchema.omit({ submission_id: true });

// Regenerating replaces a letter a family may already hold, so the caller must
// say WHY (docs/plans/regenerate-reason.md R2/R7). The minimum is short but not
// trivial: long enough that "x" is refused, short enough not to be a burden.
//
// ★ Enforced here and in the route, never only in the drawer. A prompt the client
// can skip is a prompt that gets skipped, and the reason is the whole point.
export const regenerateDocumentSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(5, "Please give a reason of at least 5 characters")
    .max(500, "The reason must be 500 characters or fewer"),
});

// -----------------------------------------------------------------------------
// Test Assigned (docs/plans/test-assigned.md §5)
// -----------------------------------------------------------------------------
// One row per (Course Title, Assigned) pair on a submission. `assigned` is the
// WORD, not a boolean — it is stored and shown as the words staff picked, and
// the table's CHECK constraint accepts exactly these two.
export const testAssignmentSchema = z.object({
  course_title: z
    .string()
    .trim()
    .min(1, "Course Title is required")
    .max(200, "Course Title must be 200 characters or fewer"),
  assigned: z.enum(TEST_ASSIGNED_VALUES),
});

// Editing ONE staff-only column across many submissions (the grid's bulk column
// editor — docs/plans/column-bulk-edit.md). Same answer shape as the single
// submission PUT, grouped by row.
//
// `staff_only` is REQUIRED and must be true: the bulk path exists only for the
// staff-only columns, and an optional flag would let a caller reach the parent-
// field write path while bypassing the per-cell audit trail the grid relies on.
//
// `.max(500)` is the guard against one request writing an unbounded number of
// rows; the client chunks well below it. `public_id` is not coerced to a number —
// it is the opaque string the rest of the API uses.
export const bulkUpdateSubmissionValuesSchema = z.object({
  staff_only: z.literal(true),
  updates: z
    .array(
      z.object({
        public_id: z.string().min(1),
        answers: z.array(submissionAnswerSchema).min(1),
      })
    )
    .min(1)
    .max(500),
});

// -----------------------------------------------------------------------------
// Submission ad-hoc staff-only fields (staff/extended on a specific submission)
// -----------------------------------------------------------------------------
export const createAdhocFieldSchema = z.object({
  label: z.string().min(1).max(200),
  type: fieldTypeEnum,
  options: z.array(z.string().min(1).max(200)).optional().nullable(),
  value: answerValue,
});

export const updateAdhocFieldSchema = z.object({
  label: z.string().min(1).max(200),
  type: fieldTypeEnum,
  options: z.array(z.string().min(1).max(200)).optional().nullable(),
  value: answerValue,
});

// -----------------------------------------------------------------------------
// Promote a captured field to a real form field
// (docs/plans/google-form-undefined-fields.md §11 — the escalation path)
// -----------------------------------------------------------------------------
// Every key is optional, because the plain action — "make this captured question
// a real field" — is the empty body: the ad-hoc row already knows its label, and
// its type is always `text`.
export const promoteAdhocFieldSchema = z.object({
  // Defaults to the captured row's own type.
  type: fieldTypeEnum.optional(),
  options: z.array(z.string().min(1).max(200)).optional().nullable(),
  required: z.boolean().optional(),
  // ★ Defaults to FALSE (parent-facing) in the handler: the question arrived from
  // a Google Form a parent filled in, so promoting it must not retroactively hide
  // it from the parents who will answer it next time.
  staff_only: z.boolean().optional(),
  // Migrate the same question title on the form's OTHER submissions too.
  // Default true. The escape hatch is for correcting one submission only.
  backfill: z.boolean().optional(),
});

// -----------------------------------------------------------------------------
// Submission links (docs/plans/staff-attachments.md §3.6)
// -----------------------------------------------------------------------------
/**
 * True only for an absolute `https://` URL with a host.
 *
 * ★ The brief's rule is "must begin with https://", and that prefix check is
 * what this does first. The `new URL()` parse is what makes the stored value
 * SAFE as well as compliant: `https://` alone would still admit a host-less
 * string, and a stored `javascript:`-style value is the one way a link list
 * becomes an XSS vector. Requiring the prefix already excludes `javascript:`;
 * the parse is the second lock on the same door.
 *
 * Exported so the client's copy of the rule and the tests read the same
 * definition rather than re-deriving it.
 */
export function isHttpsUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!/^https:\/\//i.test(trimmed)) return false;
  if (trimmed.length > 2048) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export const createSubmissionLinkSchema = z.object({
  title: z.string().trim().min(1, "Link Title is required.").max(200),
  url: z
    .string()
    .trim()
    .max(2048)
    .refine(isHttpsUrl, { message: "Link URL must begin with https://" }),
});

// -----------------------------------------------------------------------------
// Export / query filters
// -----------------------------------------------------------------------------
export const exportQuerySchema = z.object({
  form_id: z.coerce.number().int().positive().optional(),
  school_id: z.coerce.number().int().positive().optional(),
  status: z.enum(SUBMISSION_STATUS).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type CreateFormInput = z.infer<typeof createFormSchema>;
export type CreateSubmissionInput = z.infer<typeof createSubmissionSchema>;

// -----------------------------------------------------------------------------
// Reports
// -----------------------------------------------------------------------------

// The query contract shared by the preview grid and every export format. Both
// endpoints parse the same shape so "what you see is what you export" holds.
export const reportQuerySchema = z.object({
  form_id: z.coerce.number().int().positive({ message: "form_id is required" }),
  school_id: z.coerce.number().int().positive().optional(),
  status: z.enum(SUBMISSION_STATUS).optional(),
  from: z.string().max(40).optional(),
  to: z.string().max(40).optional(),
  // Free-text row filter. Capped so a pathological term can't blow up the LIKE.
  q: z.string().max(200).optional(),
  // The form field to narrow `q` to, or omitted for "any field". Authorized at
  // the route against the caller's visible columns, so an unauthorized id is
  // dropped rather than rejected.
  q_field_id: z.coerce.number().int().positive().optional(),
  // Comma-separated `field_N` keys. Unknown/unauthorized keys are dropped at the
  // route, so an admin can't hand-craft a request to leak a staff-only column.
  columns: z.string().max(4000).optional(),
  // Only honored for admins; staff can never opt into staff-only columns.
  include_staff_only: z
    .union([z.literal("1"), z.literal("0"), z.literal("true"), z.literal("false")])
    .optional(),
});

export type ReportQueryInput = z.infer<typeof reportQuerySchema>;

// The filter subset that a Saved View persists (everything except the form).
export const reportFiltersSchema = z.object({
  school_id: z.number().int().positive().nullable().optional(),
  status: z.enum(SUBMISSION_STATUS).nullable().optional(),
  from: z.string().max(40).nullable().optional(),
  to: z.string().max(40).nullable().optional(),
  q: z.string().max(200).nullable().optional(),
  // Persisted with the search so a saved View reopens on the same column.
  q_field_id: z.number().int().positive().nullable().optional(),
  include_staff_only: z.boolean().optional(),
});

const reportColumnKey = z.string().regex(/^field_\d+$/, { message: "Invalid column key" });

export const createReportViewSchema = z.object({
  name: z.string().min(1).max(120),
  form_id: z.number().int().positive(),
  filters: reportFiltersSchema.default({}),
  // null / omitted means "all columns currently visible to me".
  columns: z.array(reportColumnKey).nullable().optional(),
  format: z.enum(REPORT_FORMATS).default("csv"),
  is_default: z.boolean().default(false),
});

export const updateReportViewSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    form_id: z.number().int().positive().optional(),
    filters: reportFiltersSchema.optional(),
    columns: z.array(reportColumnKey).nullable().optional(),
    format: z.enum(REPORT_FORMATS).optional(),
    is_default: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

// -----------------------------------------------------------------------------
// Saved field Views (docs/plans/views-page.md)
// -----------------------------------------------------------------------------

// One condition in a View: a form field, an operator, and (for the value-taking
// operators) a value. `is_blank` / `is_not_blank` take no value — a supplied
// one is ignored (normalised to null) rather than rejected, so a client that
// always sends a value still validates.
export const fieldConditionSchema = z
  .object({
    field_id: z.number().int().positive(),
    op: z.enum(FIELD_CONDITION_OPS),
    value: z.string().max(500).nullable().optional(),
  })
  .transform((c) => ({
    field_id: c.field_id,
    op: c.op,
    value: c.op === "is_blank" || c.op === "is_not_blank" ? null : (c.value ?? ""),
  }));

export const createFieldViewSchema = z.object({
  name: z.string().trim().min(1).max(120),
  form_id: z.number().int().positive(),
  conditions: z.array(fieldConditionSchema).max(50).default([]),
  is_default: z.boolean().default(false),
});

export const updateFieldViewSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    form_id: z.number().int().positive().optional(),
    conditions: z.array(fieldConditionSchema).max(50).optional(),
    is_default: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

// -----------------------------------------------------------------------------
// System Messages
// -----------------------------------------------------------------------------
// The audience list. `.max(64)` is a pure abuse guard at a generous absolute
// bound, deliberately not derived from the number of roles that exist — deriving
// it made the cap equal to the widest legitimate value, so at four roles and up
// the length check fired before anything could name the offending entry, and the
// caller was told "too many roles" for a list of four. Existence is a handler
// question (the route looks each key up), not a schema one, because a schema
// cannot answer it: the valid set is a database table.
const audienceSchema = z.array(roleKeySchema).max(64);

// Create. `body` defaults to "" because the column is NOT NULL and the UI makes
// the description optional; the read path in `queries.ts` relies on that "" being
// a real string and never null.
export const systemMessageSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(4000).default(""),
  active: z.boolean().default(false),
  // null / omitted means "every role", which is the same stored form a message
  // authored before audiences existed carries (see schema.messageAudienceRoles).
  // An empty array is a VALID and meaningful value here — it means nobody — so
  // this must accept `[]` and must never coerce it to null.
  audience: audienceSchema.nullable().optional(),
});

// Update. Every field optional, plus the same non-empty guard the other update
// schemas use so a `{}` body is a 400 rather than a no-op that reads as success.
export const updateSystemMessageSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    body: z.string().max(4000).optional(),
    active: z.boolean().optional(),
    audience: audienceSchema.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: "At least one field is required" });

export type SystemMessageInput = z.infer<typeof systemMessageSchema>;
