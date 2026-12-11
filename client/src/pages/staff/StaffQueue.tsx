import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Columns3, Download, Archive } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import type { Form, SubmissionRow } from "../../types";
import { PageHead } from "../../components/layout";
import { Toggle } from "../../components/Toggle";
import ExportModal from "../../components/ExportModal";
import ColumnsDrawer from "../../components/ColumnsDrawer";
import SubmissionsGrid, { ColumnEditBar, courseChoiceFieldIdsByForm, useCourseChoiceFilter, useSubmissionDocuments } from "../../components/SubmissionsGrid";
import { DocumentsDrawer } from "../../components/DocumentsDrawer";
import { useDocumentsEnabled } from "../../lib/useDocumentsEnabled";
import { useSubmissionGrid } from "../../lib/useSubmissionGrid";
import { formLabel, selectableForms } from "../../lib/forms";
import { ARCHIVE_TOGGLE_LABEL, archivedMatches, submissionNoun } from "../../lib/archive";
import { LockedFormPanel } from "../../components/LockedFormPanel";
import type { AvailableForm } from "../../types";

// ---------------------------------------------------------------------------
// The staff and School Contact queue.
//
// This uses the same SubmissionsGrid as the admin dashboard, on purpose: staff
// are the people who fill in the staff-only fields, and that grid is where those
// fields are editable in place. The hand-rolled table this replaced could not do
// that at all, and would have drifted from the admin grid over time.
//
// The table/cards toggle went with it. The grid already stacks into cards on
// mobile (each cell carries a data-label), and a cards view cannot host inline
// editing — so it would have been a second-class view that hid the new feature.
//
// What stays staff-specific is the headline (a School Contact is tied to one
// school; staff cover the whole organization) and the status chips, which are a
// faster way into the common filters than the admin's dropdowns.
// ---------------------------------------------------------------------------
export default function StaffQueue() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [rows, setRows] = useState<SubmissionRow[]>([]);
  const [forms, setForms] = useState<Form[]>([]);
  const [exportOpen, setExportOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState("");
  // "" means "all forms". A school normally has exactly one form, in which
  // case we select it outright rather than offering a choice that isn't one.
  //
  // ★ The dropdown that changes this is rendered whenever any published form
  // exists (see `showFormDropdown`). It used to be hidden when there was only
  // one form, which made this auto-select INVISIBLE — and the queue then
  // narrowed to a form whose id did not match the submissions' form_id (every
  // seeded form is school_id=1, so a School Contact at another school saw only
  // the form that happened to be listed first). The result was "No submissions
  // for this form yet" for a school that plainly has submissions, with no
  // control on screen to widen the scope again.
  const [formFilter, setFormFilter] = useState("");
  // The Course Choice #1 exact-answer filter. Offered whenever the selected form
  // asks that question, resolved by the same shared hook the admin dashboard
  // uses — so staff and School Contacts get the dropdown too, not only admins.
  const [courseChoice, setCourseChoice] = useState("");
  // Archived submissions are put away, not deleted — so the queue has to be able
  // to show them, and has to SAY how many it is hiding. Staff are the people who
  // notice a submission they were working on has gone; this is the two controls
  // that let them find out where it went.
  const [showArchived, setShowArchived] = useState(false);
  // Both sides of the flag, so the strip can say what is hidden whichever view
  // you are in. Null until they arrive: rendering "0 archived" before the request
  // lands is a false all-clear on the one number whose job is to reveal an
  // omission.
  const [archiveCounts, setArchiveCounts] = useState<{ active: number; archived: number } | null>(null);

  // ★ A FAILED LOAD IS NOT AN EMPTY LOAD, and this page used to conflate them.
  // The list request's `.catch` set `rows` to `[]`, so a 500, a 403, an expired
  // session or a dead connection rendered the grid's empty message — which is a
  // claim about the DATA ("your school has no submissions"). The catch has no
  // evidence for that claim: it never read anything. A School Contact chasing a
  // missing submission would then be told, in the app's own words, that there is
  // nothing there. So the failure gets its own state and its own branch below,
  // and the empty message is reachable only from a request that actually
  // succeeded and really returned nothing.
  const [loadError, setLoadError] = useState<{ status: number | null; message: string } | null>(null);
  // Bumped by "Try again". The error box REPLACES the grid, so there is nothing
  // on screen to retry in place — the only way back is a fresh request.
  const [reloadKey, setReloadKey] = useState(0);

  // The private forms this account cannot read (docs/plans/public-private-forms.md
  // §10.1). Empty for staff and admin, because nothing is locked to them.
  //
  // ★ This is what makes the locked panel reachable at all. It used to render
  // only from the zero-forms empty state — which a person with ANY other visible
  // form never sees, so the request workflow was unreachable for exactly the
  // person it was built for. `/staff/forms` (Available Forms) is the full list;
  // this is the inline notice for a deep link straight to a locked form.
  const [lockedForms, setLockedForms] = useState<AvailableForm[]>([]);

  // ★ The caller's relationship to EVERY published form, so an empty queue can
  // say why it is empty. `listForms()` returns only the forms this account may
  // READ, so a School Contact whose school's submissions all live under private
  // forms they hold no grant on sees one form with none of their rows — and the
  // page used to stop there, at "No submissions". The reason was invisible and
  // the remedy (request access) was two clicks away in a menu they had no cause
  // to open. Null until it arrives, so the empty state does not claim "nothing
  // is locked" before it has looked.
  const [formAccess, setFormAccess] = useState<AvailableForm[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listLockedForms()
      .then((l) => {
        if (!cancelled) setLockedForms(l);
      })
      .catch(() => {
        /* not fatal — the queue still works without the notice */
      });
    api
      .listAvailableForms()
      .then((a) => {
        if (!cancelled) setFormAccess(a);
      })
      .catch(() => {
        /* not fatal — the empty state falls back to its plain wording */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // The locked form the caller has explicitly asked for, if any. A deep link
  // (`/staff?form_id=2`) or a saved view can name one.
  const lockedHere = formFilter
    ? lockedForms.find((f) => String(f.id) === formFilter) ?? null
    : null;

  const formId = formFilter ? Number(formFilter) : 0;

  // ★ The auto-select in the forms effect below must not fire before the FIRST
  // list request. It re-runs that request with a form filter, so the caller sees
  // "All forms" (loading with no form) and then a scoped list, and on a school
  // whose only form has no submissions of its own the page settles on "No
  // submissions for this form yet" — a claim about the data that the first,
  // unfiltered request had already disproved. This holds the grid until the form
  // list is known, so the first request is the one the auto-select would make.
  //
  // Declared up here, with the other state, because the hooks below run in
  // render order and must not read a `const` that is still in its temporal dead
  // zone (that throws, and a throwing render retries forever).
  const [formsResolved, setFormsResolved] = useState(false);

  // Only published forms are offered in the Forms dropdown — drafts are still
  // being written and archived forms have been retired, so neither is a sensible
  // "form" to scope the queue to. Submissions belonging to an unpublished form
  // are still reachable: they stay in the queue under "All forms". The
  // auto-select above deliberately keys off the *unfiltered* list so that one
  // live form beside an archived one does not silently scope the queue and hide
  // the archived form's submissions.
  //
  // Declared here rather than below because the Course Choice filter resolves
  // its field ids across exactly this list.
  const selectable = selectableForms(forms);
  const selectableIds = selectable.map((f) => f.id);


  // Course Choice #1: which forms ask the question, each one's field id, and the
  // answers the current filter selects. The same hook the admin dashboard uses,
  // so the filter exists for every role the server lets see that column.
  const courseChoiceFilter = useCourseChoiceFilter({
    formId,
    formIds: selectableIds,
    status: statusFilter || undefined,
    value: courseChoice,
    reloadKey,
  });
  // Memoised on the Map, not rebuilt per render: this object is an effect
  // dependency of the list request, and a fresh object each render would re-run
  // that effect (and its `setLoading(true)`) forever — the page never left
  // "Loading submissions…". The Map itself is stable between loads.
  const courseChoiceIdsByForm = useMemo(
    () => courseChoiceFieldIdsByForm(courseChoiceFilter.fieldIdByForm),
    [courseChoiceFilter.fieldIdByForm]
  );

  // Column choice, the picker selection and inline editing — identical to the
  // admin dashboard because it is literally the same code. School Contacts and
  // staff each keep their own selection: the store is keyed on the user, so one
  // reviewer ticking boxes never changes anyone else's grid.
  const {
    visibleColumns,
    pickerColumns,
    hiddenBase,
    valuesByPublicId,
    fieldMeta,
    valuesByFormId,
    fieldMetaByFormId,
    extrasLoading,
    pickerOpen,
    openPicker,
    closePicker,
    checked,
    toggleColumn,
    toggleAll,
    edit,
    columnEdit,
  } = useSubmissionGrid({
    formId,
    formIds: selectableIds,
    status: statusFilter || undefined,
    answerFieldId: formId ? courseChoiceFilter.fieldId : undefined,
    answerFieldIdByForm: formId ? undefined : courseChoiceIdsByForm,
    answerValue: courseChoice || undefined,
  });

  useEffect(() => {
    // Wait for the form list: the auto-select below can change `formFilter`, and
    // requesting before it settles would show "All forms" rows and then replace
    // them with a scoped list (see `formsResolved`).
    if (!formsResolved) return;
    let cancelled = false;
    setLoading(true);
    // Clear the previous failure on every run, so a retry that succeeds cannot
    // leave a stale error box behind it.
    setLoadError(null);
    api
      .listSubmissions({
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(formFilter ? { form_id: Number(formFilter) } : {}),
        ...(courseChoiceFilter.fieldId
          ? { answer_field_id: courseChoiceFilter.fieldId }
          : {}),
        ...(!formId && courseChoice
          ? { answer_field_id_by_form: courseChoiceIdsByForm }
          : {}),
        ...(courseChoice ? { answer_value: courseChoice } : {}),
        archived: showArchived,
      })
      .then((s) => {
        if (!cancelled) setRows(s);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // Clear the rows as well: if a filter change failed, showing the
        // previous filter's rows under the new filter would be a second false
        // claim. The error branch hides the grid either way.
        setRows([]);
        setLoadError(
          err instanceof ApiError
            ? { status: err.status, message: err.message }
            : { status: null, message: "The request did not reach the server." }
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [statusFilter, formFilter, courseChoice, courseChoiceFilter.fieldId, courseChoiceIdsByForm, showArchived, reloadKey, formsResolved]);

  // What the list above cannot tell us — a filtered list is the wrong instrument
  // for reporting its own omissions, because with the archived rows hidden they
  // are absent by construction.
  //
  // `showArchived` is deliberately neither a dependency nor a parameter: the
  // pair is the answer to "how many on each side", so this is the one request
  // that must see both lists at once. Narrowing it by the flag it is measuring
  // would return whichever half is already on screen and neither number useful.
  useEffect(() => {
    let cancelled = false;
    api
      .getSubmissionArchiveCounts({
        ...(statusFilter ? { status: statusFilter } : {}),
        ...(formFilter ? { form_id: Number(formFilter) } : {}),
      })
      .then((c) => {
        if (!cancelled) setArchiveCounts(c);
      })
      .catch(() => {
        // Null, not zero — an unreachable count must not render as "nothing is
        // hidden", which is a claim about the data this page cannot make.
        if (!cancelled) setArchiveCounts(null);
      });
    return () => {
      cancelled = true;
    };
  }, [statusFilter, formFilter, reloadKey]);

  // Load forms so the queue can be scoped to one form and the Export drawer
  // can present a form selector (both scoped to this school).
  useEffect(() => {
    let cancelled = false;
    api
      .listForms()
      .then((f) => {
        if (cancelled) return;
        setForms(f);
        // One form is not a choice — land on it. The dropdown still renders
        // (offering "All forms") and the empty message names the form rather
        // than blaming the school.
        if (f.length === 1) {
          setFormFilter(String(f[0].id));
        }
      })
      .catch(() => {
        /* the queue still works unscoped */
      })
      .finally(() => {
        if (!cancelled) setFormsResolved(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // ★ The private forms this account cannot read. When the queue is empty, these
  // are the likeliest reason: their school's submissions are filed under a form
  // the account has no grant on, so those rows are absent from every list it can
  // request. Naming them turns a dead end into a request.
  const lockedForMe = (formAccess ?? []).filter(
    (f) => f.access === "none" || f.access === "denied"
  );

  // The form the queue is currently narrowed to, if any. Drives the dropdown's
  // visibility and the empty message, so both describe the same scope the list
  // request used.
  const selectedForm = formFilter
    ? forms.find((f) => String(f.id) === formFilter) ?? null
    : null;

  // Offer the choice whenever there is at least one published form. The earlier
  // rule — hide it when there is only one form — is what stranded the caller:
  // the auto-select scoped the queue to a form with none of their school's rows,
  // and the only way back to "All forms" was a dropdown that was not rendered.
  // "All forms" must always be reachable, so the dropdown is too.
  const showFormDropdown = selectable.length > 0;

  const counts = {
    submitted: rows.filter((r) => r.status === "submitted").length,
    in_review: rows.filter((r) => r.status === "in_review").length,
    flagged: rows.filter((r) => r.status === "flagged").length,
    completed: rows.filter((r) => r.status === "completed").length,
  };

  const openSubmission = (publicId: string) => navigate(`/staff/${publicId}`);

  // Documents in place, so viewing them does not cost the staff member their
  // place in the filtered queue. Same gate and same list as the detail page.
  const [documentsFor, setDocumentsFor] = useState<string | null>(null);
  const documentsEnabled = useDocumentsEnabled(user?.role);
  const documentsByPublicId = useSubmissionDocuments(documentsEnabled);

  // Both loads re-run, because the error box replaces the grid and the archive
  // strip together — one retry should restore the whole page, not half of it.
  const retryLoad = () => setReloadKey((k) => k + 1);

  // Only a School Contact is tied to one school; staff work across the entire
  // organization, so their headline is the organization, not a school.
  const schoolScoped = user?.role === "cdm_contact";

  // `extrasLoading` covers the frame where the form changed but its columns
  // have not arrived yet, so the grid does not flash the previous form's.
  const busy = loading || extrasLoading;

  return (
    <div>
      <PageHead
        title={schoolScoped ? user?.school_name || "My School's Submissions" : "All Submissions"}
        subtitle={
          schoolScoped
            ? "Submissions from your school, ready for you to review."
            : "Submissions from every school in your organization, ready for you to review."
        }
        actions={
          <>
            {/* With "All forms" selected there are no field columns, but the
                standard ones can still be turned off, so the button stays
                available and the drawer lists just those. */}
            <button
              className="secondary-button"
              title={
                formId
                  ? "Choose which form fields appear as columns"
                  : "Choose which standard columns appear"
              }
              onClick={openPicker}
            >
              <Columns3 size={14} />
              Columns
            </button>
            <button className="primary-button" onClick={() => setExportOpen(true)}>
              <Download size={14} />
              Export
            </button>
          </>
        }
      />

      <div
        style={{
          display: "flex",
          gap: 10,
          marginBottom: 16,
          flexWrap: "wrap",
          alignItems: "flex-end",
        }}
      >
        {showFormDropdown && (
          <div className="filter-group">
            <label htmlFor="sq-form">Forms</label>
            <select
              id="sq-form"
              value={formFilter}
              onChange={(e) => {
                setFormFilter(e.target.value);
                // A course choice belongs to one form's field, so it cannot
                // survive a form change — the new form's options are a different
                // list (the same rule the admin dashboard applies).
                setCourseChoice("");
              }}
            >
              <option value="">All forms</option>
              {selectable.map((f) => (
                <option key={f.id} value={f.id}>
                  {formLabel(f)}
                </option>
              ))}
            </select>
          </div>
        )}
        {/* Course Choice #1 — an exact match on the form's own Course Choice #1
            answer, offered to every role the server lets see that column. The
            options are the answers the rows actually hold under the other
            filters, so the list can never offer one that selects nothing. */}
        {courseChoiceFilter.offered && (
          <div className="filter-group">
            <label htmlFor="sq-course-choice">Course Choice #1</label>
            <select
              id="sq-course-choice"
              value={courseChoice}
              onChange={(e) => setCourseChoice(e.target.value)}
            >
              <option value="">All choices</option>
              {courseChoiceFilter.options.map((o) => (
                <option key={o} value={o}>
                  {o}
                </option>
              ))}
            </select>
          </div>
        )}
        {[
          { value: "", label: "All" },
          { value: "submitted", label: "Submitted" },
          { value: "in_review", label: "In Review" },
          { value: "flagged", label: "Flagged" },
          { value: "completed", label: "Completed" },
        ].map((t) => (
          <button
            key={t.value}
            className="badge-button filter-chip"
            style={
              statusFilter === t.value
                ? { background: "var(--accent)", color: "#fff", borderColor: "var(--accent)" }
                : {}
            }
            onClick={() => setStatusFilter(t.value)}
          >
            {t.label}
            {t.value === "submitted" && counts.submitted > 0 && ` (${counts.submitted})`}
          </button>
        ))}
        {/* Pushed to the right: the chips are "narrow the queue", this switch is
            "look at the other list". Its label is its children, so the visible
            words are the checkbox's accessible name. */}
        <div style={{ marginLeft: "auto" }}>
          <Toggle checked={showArchived} onChange={setShowArchived}>
            {ARCHIVE_TOGGLE_LABEL}
          </Toggle>
        </div>
      </div>

      {/* What this filter is hiding.
          Rendered unconditionally in the archive view, because there the EMPTY
          queue is the case that needs explaining: "nothing archived here, 12
          still active" is a complete answer, whereas a bare table says nothing.
          With the toggle off it appears only when something IS hidden — a strip
          reading "0 archived" on every ordinary visit would be noise, and here
          0 genuinely means nothing is being withheld. */}
      {archiveCounts &&
        (showArchived ? (
          <div className="archive-note">
            <Archive size={14} />
            <span className="an-text">
              Showing <strong>archived</strong> submissions only — {archivedMatches(archiveCounts.archived)}{" "}
              these filters.
              {archiveCounts.active > 0
                ? ` ${archiveCounts.active} active ${submissionNoun(archiveCounts.active)} are hidden; switch off “${ARCHIVE_TOGGLE_LABEL}” to go back to them.`
                : " No active submissions match these filters."}
            </span>
          </div>
        ) : archiveCounts.archived > 0 ? (
          <div className="archive-note">
            <Archive size={14} />
            <span className="an-text">
              <strong>{archiveCounts.archived}</strong> archived{" "}
              {submissionNoun(archiveCounts.archived)} hidden by these filters — switch on
              “{ARCHIVE_TOGGLE_LABEL}” to list them.
            </span>
          </div>
        ) : null)}

      {lockedHere && (
        <LockedFormPanel
          form={lockedHere}
          onChanged={() => {
            // Re-read both: the panel's state changed AND the form may now be
            // readable, which changes what the queue can show.
            void api.listLockedForms().then(setLockedForms).catch(() => undefined);
            setReloadKey((k) => k + 1);
          }}
        />
      )}

      {busy ? (
        <div className="loading-state">
          <div className="spinner" /> Loading submissions...
        </div>
      ) : loadError ? (
        /* ★ Deliberately NOT the grid's `emptyMessage`. That string is a claim
           about the data, and this branch has no data — the request failed. It
           names what went wrong and offers the one thing that can fix it. */
        <div className="alert-error" role="alert">
          <div>
            <strong>Could not load submissions.</strong>{" "}
            {loadError.status !== null && `(HTTP ${loadError.status}) `}
            {loadError.message}
          </div>
          <div style={{ marginTop: 6 }}>
            This is a failed request, not an empty queue — nothing was read, so an
            empty list here says nothing about your school's submissions.
          </div>
          <button className="secondary-button" style={{ marginTop: 10 }} onClick={retryLoad}>
            Try again
          </button>
        </div>
      ) : (
        <SubmissionsGrid
          rows={rows}
          columns={visibleColumns}
          hiddenBase={hiddenBase}
          valuesByPublicId={valuesByPublicId}
          fieldMeta={fieldMeta}
          valuesByFormId={valuesByFormId}
          fieldMetaByFormId={fieldMetaByFormId}
          onOpen={openSubmission}
          submissionPath={(publicId) => `/staff/${publicId}`}
          edit={edit}
          columnEdit={columnEdit}
          courseChoice={
            courseChoiceFilter.offered
              ? {
                  fieldId: formId ? courseChoiceFilter.fieldId : 0,
                  fieldIdByForm: courseChoiceFilter.fieldIdByForm,
                }
              : undefined
          }
          documents={
            documentsEnabled
              ? { byPublicId: documentsByPublicId, onOpen: setDocumentsFor }
              : undefined
          }
          emptyMessage={
            showArchived
              ? "No archived submissions match these filters."
              : formFilter
                ? // Name the form and say how many submissions it holds
                  // org-wide. "No submissions for this form yet" read as a claim
                  // about the school, which is exactly wrong when the school's
                  // data sits under a different form.
                  `No submissions for ${
                    selectedForm ? formLabel(selectedForm) : "this form"
                  } for your school.${
                    selectedForm && (selectedForm.submission_count ?? 0) > 0
                      ? ` That form has ${selectedForm.submission_count} submission${
                          selectedForm.submission_count === 1 ? "" : "s"
                        } elsewhere in the organization — choose “All forms” to see every submission for your school.`
                      : ""
                  }`
                : schoolScoped
                  ? // The count comes from the archive strip, which is read with
                    // the same filters as this list. Saying "no submissions" while
                    // that number is above zero would be the page contradicting
                    // itself; say what was actually found instead.
                    archiveCounts && archiveCounts.active > 0
                    ? `None of your school's ${archiveCounts.active} submission${
                        archiveCounts.active === 1 ? " is" : "s are"
                      } attached to a form you can list — choose “All forms” to see them.`
                    : "No submissions for your school yet."
                  : "No submissions yet."
          }
        />
      )}

      {/* ★ Why an empty queue is empty (docs/plans/public-private-forms.md).
          A School Contact is limited to their own school, but their school's
          submissions may all be filed under PRIVATE forms they hold no grant on
          — those rows are absent from every list they can request, so the queue
          reads "No submissions for your school yet" while the school plainly has
          some. This names the forms and points at the page where access is
          requested, which is otherwise reachable only by knowing to look. */}
      {!busy && !loadError && !showArchived && rows.length === 0 && lockedForMe.length > 0 && (
        <div className="alert-info" role="note" style={{ marginTop: 12 }}>
          <div>
            <strong>
              {lockedForMe.length === 1
                ? "1 private form is"
                : `${lockedForMe.length} private forms are`}{" "}
              not readable by your account.
            </strong>{" "}
            If your school's submissions are filed under{" "}
            {lockedForMe.length === 1 ? "it" : "one of them"}, they cannot appear
            here until you have access.
          </div>
          <div style={{ marginTop: 6 }}>
            {lockedForMe.map((f) => f.title).join(", ")}
          </div>
          <button
            className="secondary-button"
            style={{ marginTop: 10 }}
            onClick={() => navigate("/staff/forms")}
          >
            Request access
          </button>
        </div>
      )}

      {/* The bulk column editor's save bar (docs/plans/column-bulk-edit.md) —
          rendered only while a staff-only column is in edit mode. */}
      <ColumnEditBar
        columnEdit={columnEdit}
        label={
          visibleColumns.find((c) => c.key === `field_${columnEdit.activeFieldId}`)?.label ?? null
        }
      />

      <ColumnsDrawer
        open={pickerOpen}
        columns={pickerColumns}
        checked={checked}
        onToggle={toggleColumn}
        onToggleAll={toggleAll}
        onClose={closePicker}
        scopeLabel={formId ? "this form" : "all forms"}
      />

      <ExportModal
        open={exportOpen}
        onClose={() => setExportOpen(false)}
        formId={formFilter || (selectable[0] ? String(selectable[0].id) : "")}
        forms={forms}
        isStaff
      />

      <DocumentsDrawer publicId={documentsFor} onClose={() => setDocumentsFor(null)} />
    </div>
  );
}
