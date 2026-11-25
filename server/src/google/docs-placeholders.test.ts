import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DOCS = readFileSync(join(HERE, "docs.ts"), "utf8");

// -----------------------------------------------------------------------------
// `replacePlaceholders` must never send an EMPTY insertText.
//
// Measured against the live Google Docs API (2026-11-09): a batch containing
// `{ insertText: { location, text: "" } }` is rejected wholesale with
//
//   Invalid requests[3].insertText: Insert text requests must specify text to insert
//
// and the document row goes to `Failed`. The trigger was mundane — a template
// label whose answer is blank (a form with no "Course Title" answer at all), so
// `buildLabelMappings` produced an empty value. One blank label failed the whole
// document, which is why this is a guard and not a convention.
//
// A SOURCE guard: the defect is the SHAPE of one expression, and reproducing it
// needs a real Google Doc.
// -----------------------------------------------------------------------------
describe("replacePlaceholders — empty values", () => {
  it("guards the insertText push on a non-empty value", () => {
    // The push must sit inside `if (e.value !== "")` (or an equivalent guard).
    expect(DOCS).toMatch(/if \(e\.value !== ""\) \{\s*requests\.push\(\{\s*insertText:/);
  });

  it("still pushes the delete for an empty value", () => {
    // Emptying the value after the colon is the whole point: the label is left
    // as a bare `Label:`. Skipping the delete would leave the template's sample
    // text in place.
    expect(DOCS).toMatch(/if \(e\.end > e\.start\) \{[\s\S]{0,200}deleteContentRange/);
  });
});
