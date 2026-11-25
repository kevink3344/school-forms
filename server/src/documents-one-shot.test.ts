import { describe, it, expect } from "vitest";
import { canGenerateDocument, documentIsUsed } from "./db/schema.js";

// -----------------------------------------------------------------------------
// The one-shot rule (docs/plans/google-doc.md §16.2 R11):
//
//   "Staff can only generate the document once. Only an admin can override."
//
// The predicate is the single source of truth for that sentence: the route uses
// it to answer 403, and the client's copy of the same function decides which
// control to draw. So the cases here are the contract, not an implementation
// detail — a row that has been ATTEMPTED is used up, because the failure is
// usually the Drive folder or the credentials, which a staff member cannot fix
// by pressing it again.
// -----------------------------------------------------------------------------

const fresh = { status: "Pending" as const, document_id: null };
const completed = { status: "Completed" as const, document_id: "drive-file-id" };
const failed = { status: "Failed" as const, document_id: null };
// A Pending row that somehow carries an id (a regeneration in flight, or a retry
// that has not yet been reset): the id alone means a document exists.
const pendingWithFile = { status: "Pending" as const, document_id: "drive-file-id" };

describe("documentIsUsed", () => {
  it("treats a never-generated row as unused", () => {
    expect(documentIsUsed(fresh)).toBe(false);
  });

  it("treats a completed row as used", () => {
    expect(documentIsUsed(completed)).toBe(true);
  });

  it("treats a FAILED row as used — the attempt happened", () => {
    expect(documentIsUsed(failed)).toBe(true);
  });

  it("treats any row carrying a Drive file id as used", () => {
    expect(documentIsUsed(pendingWithFile)).toBe(true);
  });
});

describe("canGenerateDocument", () => {
  it("lets staff generate a row they have not used yet", () => {
    expect(canGenerateDocument(fresh, "staff")).toBe(true);
    expect(canGenerateDocument(fresh, "cdm_contact")).toBe(true);
  });

  it("stops staff generating a row that is used up", () => {
    expect(canGenerateDocument(completed, "staff")).toBe(false);
    expect(canGenerateDocument(failed, "staff")).toBe(false);
  });

  it("lets an admin override a used-up row", () => {
    expect(canGenerateDocument(completed, "admin")).toBe(true);
    expect(canGenerateDocument(failed, "admin")).toBe(true);
  });

  it("lets an admin generate a fresh row too", () => {
    expect(canGenerateDocument(fresh, "admin")).toBe(true);
  });
});
