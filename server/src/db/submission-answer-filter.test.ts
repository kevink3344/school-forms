import { describe, expect, it } from "vitest";
import { submissionFilterClauses } from "./queries.js";

// The dashboard's "Course Choice #1" dropdown sends an exact-answer filter. The
// field id is per form, so with "All forms" a single id names a column most rows
// do not have — the filter then matches nothing and the list comes back
// unfiltered. These pin the per-form shape that fixes it.

function answerClause(clauses: string[]): string {
  const found = clauses.find((c) => c.includes("dbo.submission_values"));
  if (!found) throw new Error("no answer clause built");
  return found;
}

describe("exact-answer filter — one field id per form", () => {
  it("matches a row against its OWN form's field id", () => {
    const { clauses, p } = submissionFilterClauses({
      answerFieldIdByForm: { 2: 14 },
      answerValue: "NC Math I",
    });
    const sql = answerClause(clauses);
    expect(sql).toContain("answer_fields.form_id = s.form_id");
    expect(sql).toContain("answer_fields.field_id = sva.field_id");
    expect(p.answerFormId0).toBe(2);
    expect(p.answerFieldIdForForm0).toBe(14);
    expect(p.answerValue).toBe("NC Math I");
  });

  it("binds every form/field pair as a parameter, never interpolated", () => {
    const { clauses, p } = submissionFilterClauses({
      answerFieldIdByForm: { 2: 14, 7: 31 },
      answerValue: "Algebra",
    });
    const sql = answerClause(clauses);
    expect(sql).not.toMatch(/\(2,\s*14\)/);
    expect(sql).not.toMatch(/\(7,\s*31\)/);
    expect(p.answerFormId0).toBe(2);
    expect(p.answerFieldIdForForm0).toBe(14);
    expect(p.answerFormId1).toBe(7);
    expect(p.answerFieldIdForForm1).toBe(31);
  });

  it("still matches a checkbox option exactly, not as a prefix", () => {
    const { clauses, p } = submissionFilterClauses({
      answerFieldIdByForm: { 2: 14 },
      answerValue: "NC Math",
    });
    expect(answerClause(clauses)).toContain("LIKE @answerValuePattern");
    expect(p.answerValuePattern).toBe('%"NC Math"%');
  });

  it("narrows nothing without an answer value", () => {
    const { clauses } = submissionFilterClauses({
      answerFieldIdByForm: { 2: 14 },
      answerValue: null,
    });
    expect(clauses.some((c) => c.includes("dbo.submission_values"))).toBe(false);
  });

  it("prefers the single-form id when both are supplied", () => {
    const { clauses } = submissionFilterClauses({
      answerFieldId: 14,
      answerFieldIdByForm: { 2: 14 },
      answerValue: "NC Math I",
    });
    expect(answerClause(clauses)).toContain("sva.field_id = @answerFieldId");
  });
});
