import { describe, it, expect } from "vitest";
import { noTemplateMessage } from "./docs.js";

// A form with no variant, no form template and no global default used to fail
// with Google's bare "Required" — the row now names the problem instead.
describe("noTemplateMessage", () => {
  it("names the form, the status and where to fix it", () => {
    const msg = noTemplateMessage("CDM Submissions", "Selected");
    expect(msg).toContain('"CDM Submissions"');
    expect(msg).toContain('for status "Selected"');
    expect(msg).toContain("Form Designer");
  });

  it("omits the status when the row has none", () => {
    const msg = noTemplateMessage("CDM Submissions", null);
    expect(msg).not.toContain("for status");
    expect(msg).toContain('"CDM Submissions"');
  });

  it("still reads sensibly when the form is unknown", () => {
    expect(noTemplateMessage(null, "  ")).toContain("No Google Doc template is configured for this form.");
  });
});
