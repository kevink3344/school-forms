import { describe, it, expect } from "vitest";
import {
  renderDocumentName,
  legacyDocumentName,
  withDuplicateSuffix,
  sanitizeFileName,
  formatNameDate,
  DOC_NAME_TOKENS,
  type NameContext,
} from "./document-name.js";

// -----------------------------------------------------------------------------
// Configurable document file names (docs/plans/document-naming.md §5, §7.1).
//
// These cases are the contract the admin panel previews and the generator
// applies. The renderer is pure precisely so this can be asserted without a
// database or a Drive — which is also what lets the preview endpoint reuse it.
// -----------------------------------------------------------------------------

const ctx: NameContext = {
  studentName: "Amy Anderson",
  status: "Met",
  courseTitle: "Math I",
  schoolName: "Broughton High School",
  submissionId: "CDM2-00001",
  formTitle: "CDM Google Form",
  schoolYear: "2026-2027",
  submittedAt: new Date("2026-11-08T15:30:00Z"),
};

describe("legacyDocumentName (decision D2)", () => {
  it("is today's name, unchanged", () => {
    expect(legacyDocumentName(ctx)).toBe("CDM2-00001-Amy Anderson-Math I-Met");
  });

  it("is what a null or blank template produces — a true no-op", () => {
    for (const t of [null, undefined, "", "   "]) {
      expect(renderDocumentName(t, ctx).name).toBe(legacyDocumentName(ctx));
    }
  });
});

describe("renderDocumentName", () => {
  it("renders the brief's example", () => {
    expect(renderDocumentName("{Student Name}-{Status}-{Date}", ctx).name).toBe(
      "Amy Anderson-Met-2026-11-08"
    );
  });

  it("matches tokens case-insensitively", () => {
    expect(renderDocumentName("{student name}-{STATUS}", ctx).name).toBe("Amy Anderson-Met");
  });

  it("renders every documented token", () => {
    for (const token of DOC_NAME_TOKENS) {
      const { name, unknown } = renderDocumentName(`{${token}}`, ctx);
      expect(unknown, token).toEqual([]);
      expect(name, token).not.toBe("");
    }
  });

  it("leaves an unknown token LITERAL and reports it", () => {
    // The whole point of the preview: a typo must be visible, not silent.
    const { name, unknown } = renderDocumentName("{Student Name}-{Studnet Name}", ctx);
    expect(unknown).toEqual(["Studnet Name"]);
    expect(name).toBe("Amy Anderson-{Studnet Name}");
  });

  it("keeps literal text around tokens", () => {
    expect(renderDocumentName("CDM {Student Name} ({Status})", ctx).name).toBe(
      "CDM Amy Anderson (Met)"
    );
  });

  it("collapses a segment left empty by a missing value", () => {
    // The date is null for an unsubmitted draft; the name must not become
    // "Amy Anderson-Met-".
    const { name } = renderDocumentName("{Student Name}-{Status}-{Date}", {
      ...ctx,
      submittedAt: null,
    });
    expect(name).toBe("Amy Anderson-Met");
  });

  it("strips characters Drive refuses", () => {
    expect(renderDocumentName("{Student Name}", { ...ctx, studentName: "Amy/Ander:son" }).name).toBe(
      "AmyAnderson"
    );
  });
});

describe("formatNameDate (decision D3)", () => {
  it("is the SUBMISSION date in YYYY-MM-DD, not the generation date", () => {
    // A submission dated in November, generated in December, must carry the
    // November date — the file name identifies the submission.
    expect(formatNameDate(new Date("2026-11-08T23:00:00Z"))).toBe("2026-11-08");
  });

  it("is empty for a submission that has not been submitted", () => {
    expect(formatNameDate(null)).toBe("");
  });
});

describe("withDuplicateSuffix (decision D4)", () => {
  it("leaves the first attempt alone", () => {
    expect(withDuplicateSuffix("Amy Anderson-Met", 1)).toBe("Amy Anderson-Met");
  });

  it("appends -2, -3, … so the name sorts next to the original", () => {
    expect(withDuplicateSuffix("Amy Anderson-Met", 2)).toBe("Amy Anderson-Met-2");
    expect(withDuplicateSuffix("Amy Anderson-Met", 3)).toBe("Amy Anderson-Met-3");
  });
});

describe("sanitizeFileName", () => {
  it("collapses whitespace and trims", () => {
    expect(sanitizeFileName("  Amy   Anderson  ")).toBe("Amy Anderson");
  });
});
