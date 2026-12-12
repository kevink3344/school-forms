import { describe, it, expect } from "vitest";
import {
  renderDocumentName,
  legacyDocumentName,
  withDuplicateSuffix,
  sanitizeFileName,
  formatNameDate,
  formatGeneratedStamp,
  schoolYearFor,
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
  // The halves, for a form that asks for them separately (the Gov School form).
  firstName: "Amy",
  lastName: "Anderson",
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

  it("builds a name from First + Last on a form with no combined Student Name", () => {
    // The Gov School form asks for the two halves and has no "Student Name"
    // field at all, so `{Student Name}` rendered empty there and the file name
    // lost the person it is about.
    const gov = { ...ctx, studentName: "", firstName: "Amara", lastName: "Okafor" };
    expect(renderDocumentName("{First Name}-{Last Name}-{Status}", gov).name).toBe(
      "Amara-Okafor-Met"
    );
    // The combined token stays EMPTY on that form — which is why the halves
    // exist. (Empty segments collapse, so a bare `{Student Name}` yields "".)
    expect(renderDocumentName("{Student Name}", gov).name).toBe("");
  });

  it("renders every documented token", () => {
    // `{Generated}` is the one token that describes the generation, so it needs
    // a generation time; every other token reads from the submission.
    const full = { ...ctx, generatedAt: new Date(2026, 11, 4, 17, 3, 0) };
    for (const token of DOC_NAME_TOKENS) {
      const { name, unknown } = renderDocumentName(`{${token}}`, full);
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
      "AmyAnder:son"
    );
  });

  it("keeps the colon a token is formatted with, but not one the template types", () => {
    // `:` is legal in a Drive name and is what `{Generated}` is built from, so a
    // token value keeps it; a literal `:` in the template is still cleaned, as
    // it always was.
    const at = new Date(2026, 11, 4, 17, 3, 0);
    expect(renderDocumentName("{Generated}", { ...ctx, generatedAt: at }).name).toBe(
      "12.04.26 5:03PM"
    );
    expect(renderDocumentName("Name: {Student Name}", ctx).name).toBe("Name Amy Anderson");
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

describe("formatGeneratedStamp", () => {
  it("is MM.DD.YY h:MMAM in LOCAL time", () => {
    // Built from local parts so the assertion holds in any timezone: the stamp
    // is what the person reading the folder sees on their own clock.
    const d = new Date(2026, 11, 4, 17, 3, 0);
    expect(formatGeneratedStamp(d)).toBe("12.04.26 5:03PM");
  });

  it("uses 12 for midnight and noon, with no leading zero on the hour", () => {
    expect(formatGeneratedStamp(new Date(2026, 0, 9, 0, 5, 0))).toBe("01.09.26 12:05AM");
    expect(formatGeneratedStamp(new Date(2026, 0, 9, 12, 0, 0))).toBe("01.09.26 12:00PM");
  });

  it("is empty when there is no generation time", () => {
    expect(formatGeneratedStamp(null)).toBe("");
  });

  it("renders through the {Generated} token and collapses when absent", () => {
    const at = new Date(2026, 11, 4, 17, 3, 0);
    expect(
      renderDocumentName("{Generated}-CDM-{Student Name}", { ...ctx, generatedAt: at }).name
    ).toBe("12.04.26 5:03PM-CDM-Amy Anderson");
    // A caller that only previews a name has no generation time; the segment
    // must collapse rather than leave a leading "-".
    expect(renderDocumentName("{Generated}-CDM-{Student Name}", ctx).name).toBe("CDM-Amy Anderson");
  });
});

describe("schoolYearFor", () => {
  it("prefers the stored school_year", () => {
    expect(schoolYearFor(new Date("2026-09-01T12:00:00Z"), "2025-2026")).toBe("2025-2026");
  });

  it("derives Aug 1 – Jul 31 from the submission date when it is not stored", () => {
    // Legacy rows predate the column; filing under the wrong year is worse than
    // computing it.
    expect(schoolYearFor(new Date("2026-08-01T12:00:00Z"), null)).toBe("2026-2027");
    expect(schoolYearFor(new Date("2026-07-31T12:00:00Z"), null)).toBe("2025-2026");
    expect(schoolYearFor(new Date("2027-01-15T12:00:00Z"), "")).toBe("2026-2027");
  });

  it("is empty when there is neither a year nor a date", () => {
    expect(schoolYearFor(null, null)).toBe("");
  });
});

describe("sanitizeFileName", () => {
  it("collapses whitespace and trims", () => {
    expect(sanitizeFileName("  Amy   Anderson  ")).toBe("Amy Anderson");
  });
});
