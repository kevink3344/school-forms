import { describe, it, expect } from "vitest";
import { buildLabelMappings } from "./docs.js";
import { DEFAULT_DOC_OPTIONS } from "../db/schema.js";

// docs/plans/document-variants.md V8: the Gov letters end their salutation with a
// bare "Dear " and nothing after it, so the letter must be addressed from the
// submission's Student Name answer.
describe("buildLabelMappings", () => {
  const values = [
    { field_id: 1, field_label: "Student Name", value: "Jane Doe" },
    { field_id: 2, field_label: "School", value: "Broughton High School" },
  ];

  it("fills Dear from the Student Name answer", () => {
    const m = buildLabelMappings({ public_id: "X-1" }, values, { course_title: null, report_status: null });
    expect(m.find((x) => x.label === "Dear")?.value).toBe("Jane Doe");
  });

  it("exposes the same recipient as [Name] for the bracket syntax", () => {
    // The Gov letters read `Dear [Name],`; the token is replaced in place so the
    // comma after it survives (docs/plans/document-variants.md §2.1).
    const m = buildLabelMappings({ public_id: "X-1" }, values, { course_title: null, report_status: null });
    expect(m.find((x) => x.label === "Name")?.value).toBe("Jane Doe");
  });

  it("fills [SchoolName] from a form whose field is called 'School'", () => {
    const m = buildLabelMappings({ public_id: "X-1" }, values, { course_title: null, report_status: null });
    expect(m.find((x) => x.label === "School Name")?.value).toBe("Broughton High School");
  });

  it("fills [SchoolName] from a form whose field is called 'School Name'", () => {
    // ★ Forms disagree on this label: CDM asks for "School", the Gov School form
    // asks for "School Name". A single-label map rendered the Gov letters'
    // [SchoolName] blank while the same token worked on CDM.
    const gov = [
      { field_id: 1, field_label: "First Name", value: "Kevin" },
      { field_id: 2, field_label: "Last Name", value: "Testing" },
      { field_id: 3, field_label: "School Name", value: "Enloe High School" },
    ];
    const m = buildLabelMappings({ public_id: "X-1" }, gov, { course_title: null, report_status: null });
    expect(m.find((x) => x.label === "School Name")?.value).toBe("Enloe High School");
  });

  it("prefers 'School Name' when a form answers both spellings", () => {
    const both = [
      { field_id: 1, field_label: "School", value: "Wrong School" },
      { field_id: 2, field_label: "School Name", value: "Right School" },
    ];
    const m = buildLabelMappings({ public_id: "X-1" }, both, { course_title: null, report_status: null });
    expect(m.find((x) => x.label === "School Name")?.value).toBe("Right School");
  });

  it("falls back to First + Last Name when there is no Student Name field", () => {
    // The Gov School form asks for the two halves separately; reading only the
    // combined label left its letters addressed to nobody.
    const split = [
      { field_id: 1, field_label: "First Name", value: "Kevin" },
      { field_id: 2, field_label: "Last Name", value: "Testing" },
    ];
    const m = buildLabelMappings({ public_id: "X-1" }, split, { course_title: null, report_status: null });
    expect(m.find((x) => x.label === "Dear")?.value).toBe("Kevin Testing");
  });

  it("fills each option's own template label", () => {
    const gov = [
      { ...DEFAULT_DOC_OPTIONS[0], label: "Discipline", doc_label: "Discipline" },
      { ...DEFAULT_DOC_OPTIONS[1], doc_label: "Status", options: ["Selected", "Not Selected"], default: "Selected" },
    ];
    const m = buildLabelMappings(
      { public_id: "X-1" },
      values,
      { course_title: "Math I", report_status: "Selected" },
      gov
    );
    expect(m.find((x) => x.label === "Discipline")?.value).toBe("Math I");
    expect(m.find((x) => x.label === "Status")?.value).toBe("Selected");
    // The CDM labels are NOT emitted for a form that does not ask for them.
    expect(m.some((x) => x.label === "Phase 1 Result")).toBe(false);
  });

  it("keeps the CDM labels for an unconfigured form", () => {
    const m = buildLabelMappings(
      { public_id: "X-1" },
      values,
      { course_title: "Math I", report_status: "Met" }
    );
    expect(m.find((x) => x.label === "Course Title")?.value).toBe("Math I");
    expect(m.find((x) => x.label === "Phase 1 Result")?.value).toBe("Met");
  });
});
