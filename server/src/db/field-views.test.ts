import { describe, expect, it } from "vitest";
import { submissionFilterClauses } from "./queries.js";
import { createFieldViewSchema, fieldConditionSchema, updateFieldViewSchema } from "../schemas.js";

// Saved field Views (docs/plans/views-page.md §6.2): each condition becomes an
// EXISTS / NOT EXISTS against submission_values, AND-ed with every other filter.
// The field id and value are bound parameters — never interpolated.

function conditionClauses(clauses: string[]): string[] {
  return clauses.filter((c) => c.includes("dbo.submission_values svc"));
}

describe("fieldConditions filter", () => {
  it("is_blank is a NOT EXISTS on a non-blank answer", () => {
    const { clauses, p } = submissionFilterClauses({
      fieldConditions: [{ fieldId: 16, op: "is_blank", value: null }],
    });
    const sql = conditionClauses(clauses)[0];
    expect(sql).toMatch(/^NOT EXISTS/);
    expect(sql).toContain("svc.field_id = @fcField0");
    expect(sql).toContain("LTRIM(RTRIM(CAST(svc.value AS NVARCHAR(MAX)))) <> ''");
    expect(p.fcField0).toBe(16);
  });

  it("is_not_blank is an EXISTS", () => {
    const { clauses } = submissionFilterClauses({
      fieldConditions: [{ fieldId: 37, op: "is_not_blank", value: null }],
    });
    expect(conditionClauses(clauses)[0]).toMatch(/^EXISTS/);
  });

  it("equals matches the exact value or a JSON-array option", () => {
    const { clauses, p } = submissionFilterClauses({
      fieldConditions: [{ fieldId: 14, op: "equals", value: "NC Math" }],
    });
    const sql = conditionClauses(clauses)[0];
    expect(sql).toMatch(/^EXISTS/);
    expect(sql).toContain("svc.value = @fcValue0");
    expect(sql).toContain("LIKE @fcPattern0 ESCAPE");
    expect(p.fcValue0).toBe("NC Math");
    expect(p.fcPattern0).toBe('%"NC Math"%');
  });

  it("not_equals is a NOT EXISTS", () => {
    const { clauses } = submissionFilterClauses({
      fieldConditions: [{ fieldId: 14, op: "not_equals", value: "Algebra" }],
    });
    expect(conditionClauses(clauses)[0]).toMatch(/^NOT EXISTS/);
  });

  it("contains is a LIKE with escaped wildcards", () => {
    const { clauses, p } = submissionFilterClauses({
      fieldConditions: [{ fieldId: 14, op: "contains", value: "50%" }],
    });
    const sql = conditionClauses(clauses)[0];
    expect(sql).toContain("LIKE @fcLike0 ESCAPE");
    expect(p.fcLike0).toBe("%50\\%%");
  });

  it("ANDs multiple conditions and binds each separately", () => {
    const { clauses, p } = submissionFilterClauses({
      fieldConditions: [
        { fieldId: 16, op: "is_blank", value: null },
        { fieldId: 37, op: "is_blank", value: null },
      ],
    });
    expect(conditionClauses(clauses)).toHaveLength(2);
    expect(p.fcField0).toBe(16);
    expect(p.fcField1).toBe(37);
  });

  it("adds nothing when the list is empty or absent", () => {
    expect(conditionClauses(submissionFilterClauses({ fieldConditions: [] }).clauses)).toHaveLength(0);
    expect(conditionClauses(submissionFilterClauses({}).clauses)).toHaveLength(0);
  });
});

describe("field view schemas", () => {
  it("accepts the five operators and nulls the value for blank ops", () => {
    const blank = fieldConditionSchema.parse({ field_id: 16, op: "is_blank", value: "ignored" });
    expect(blank.value).toBeNull();
    const eq = fieldConditionSchema.parse({ field_id: 14, op: "equals", value: "NC Math" });
    expect(eq.value).toBe("NC Math");
  });

  it("rejects an unknown operator and a non-positive field id", () => {
    expect(fieldConditionSchema.safeParse({ field_id: 16, op: "starts_with", value: "x" }).success).toBe(false);
    expect(fieldConditionSchema.safeParse({ field_id: 0, op: "is_blank" }).success).toBe(false);
  });

  it("create requires a name and a form; conditions default to []", () => {
    const ok = createFieldViewSchema.safeParse({ name: "Students Not Completed", form_id: 2 });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.conditions).toEqual([]);
    expect(createFieldViewSchema.safeParse({ name: "", form_id: 2 }).success).toBe(false);
    expect(createFieldViewSchema.safeParse({ name: "X" }).success).toBe(false);
  });

  it("update requires at least one field", () => {
    expect(updateFieldViewSchema.safeParse({}).success).toBe(false);
    expect(updateFieldViewSchema.safeParse({ name: "Renamed" }).success).toBe(true);
  });
});
