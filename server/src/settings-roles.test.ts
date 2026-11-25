import { describe, it, expect } from "vitest";
import {
  parseDocumentsAccess,
  documentCapabilitiesFor,
  canViewDocuments,
  canGenerateDocuments,
  canOverwriteDocuments,
  defaultDocumentsAccess,
  DEFAULT_DOCUMENT_ROLES,
  attachmentsEnabledFor,
} from "./settings-roles.js";

// -----------------------------------------------------------------------------
// Documents Link capability model (docs/plans/google-doc.md §17).
//
// The brief:
//   * an "enabled" switch for the feature as a whole
//   * three per-role capabilities: View, Generate, Overwrite
//   * Admins all three, Staff View + Generate, School Contact and Reviewer View only
//
// These cases are the contract the Settings panel writes and the /api/documents
// routes enforce, so they are asserted directly rather than through a route.
// -----------------------------------------------------------------------------

const stored = (value: unknown) => JSON.stringify(value);

describe("defaults", () => {
  it("matches the brief for the four built-in roles", () => {
    expect(DEFAULT_DOCUMENT_ROLES.admin).toEqual(["view", "generate", "overwrite"]);
    expect(DEFAULT_DOCUMENT_ROLES.staff).toEqual(["view", "generate"]);
    expect(DEFAULT_DOCUMENT_ROLES.cdm_contact).toEqual(["view"]);
    expect(DEFAULT_DOCUMENT_ROLES.reviewer).toEqual(["view"]);
  });

  it("is ON by default", () => {
    expect(defaultDocumentsAccess().enabled).toBe(true);
  });
});

describe("parseDocumentsAccess", () => {
  it("reads the current object shape", () => {
    const raw = stored({
      enabled: true,
      roles: { admin: ["view", "generate", "overwrite"], staff: ["view", "generate"] },
    });
    expect(parseDocumentsAccess(raw)).toEqual({
      enabled: true,
      roles: { admin: ["view", "generate", "overwrite"], staff: ["view", "generate"] },
    });
  });

  it("honours enabled: false", () => {
    const raw = stored({ enabled: false, roles: { admin: ["view"] } });
    expect(parseDocumentsAccess(raw).enabled).toBe(false);
  });

  it("normalises capability order and drops unknown names", () => {
    const raw = stored({ enabled: true, roles: { staff: ["overwrite", "bogus", "view"] } });
    expect(parseDocumentsAccess(raw).roles.staff).toEqual(["view", "overwrite"]);
  });

  it("keeps a role that is present with no capabilities as an explicit empty grant", () => {
    const raw = stored({ enabled: true, roles: { reviewer: [] } });
    // Present-but-empty is NOT the same as absent: the role is known and granted
    // nothing, which is what the panel shows as three unticked boxes.
    expect(parseDocumentsAccess(raw).roles).toHaveProperty("reviewer");
    expect(parseDocumentsAccess(raw).roles.reviewer).toEqual([]);
  });

  it("keeps the switch when the object carries no roles", () => {
    expect(parseDocumentsAccess(stored({ enabled: false }))).toEqual({
      enabled: false,
      roles: DEFAULT_DOCUMENT_ROLES,
    });
  });

  // ---- legacy shapes -------------------------------------------------------
  it("migrates a bare role array to View + Generate for those roles", () => {
    // The pre-§17 stored value. Those roles could see and generate, and must not
    // silently gain Overwrite from a migration.
    const access = parseDocumentsAccess(stored(["admin", "staff"]));
    expect(access.enabled).toBe(true);
    expect(access.roles.admin).toEqual(["view", "generate"]);
    expect(access.roles.staff).toEqual(["view", "generate"]);
    expect(access.roles.reviewer).toBeUndefined();
  });

  it("treats a legacy null (unrestricted) as the defaults, not as 'everyone can overwrite'", () => {
    const access = parseDocumentsAccess("null");
    expect(access.enabled).toBe(true);
    expect(access.roles.staff).not.toContain("overwrite");
  });

  it("falls back to the defaults for a blank or corrupt value", () => {
    expect(parseDocumentsAccess(null)).toEqual(defaultDocumentsAccess());
    expect(parseDocumentsAccess("")).toEqual(defaultDocumentsAccess());
    expect(parseDocumentsAccess("{not json")).toEqual(defaultDocumentsAccess());
  });
});

describe("capability checks", () => {
  const raw = stored({
    enabled: true,
    roles: {
      admin: ["view", "generate", "overwrite"],
      staff: ["view", "generate"],
      cdm_contact: ["view"],
      reviewer: ["view"],
      ghost: [],
    },
  });

  it("gives each role exactly what the brief says", () => {
    expect(canViewDocuments(raw, "admin")).toBe(true);
    expect(canGenerateDocuments(raw, "admin")).toBe(true);
    expect(canOverwriteDocuments(raw, "admin")).toBe(true);

    expect(canViewDocuments(raw, "staff")).toBe(true);
    expect(canGenerateDocuments(raw, "staff")).toBe(true);
    expect(canOverwriteDocuments(raw, "staff")).toBe(false);

    for (const role of ["cdm_contact", "reviewer"]) {
      expect(canViewDocuments(raw, role)).toBe(true);
      expect(canGenerateDocuments(raw, role)).toBe(false);
      expect(canOverwriteDocuments(raw, role)).toBe(false);
    }
  });

  it("grants nothing to a role that is absent", () => {
    expect(documentCapabilitiesFor(raw, "not_a_role")).toEqual([]);
  });

  it("grants nothing to a role present with an empty list", () => {
    expect(documentCapabilitiesFor(raw, "ghost")).toEqual([]);
  });

  it("grants nothing to ANY role when the feature is off — not even an admin", () => {
    const off = stored({ enabled: false, roles: { admin: ["view", "generate", "overwrite"] } });
    expect(documentCapabilitiesFor(off, "admin")).toEqual([]);
    expect(canViewDocuments(off, "admin")).toBe(false);
    expect(canGenerateDocuments(off, "admin")).toBe(false);
    expect(canOverwriteDocuments(off, "admin")).toBe(false);
  });
});

describe("attachments are unaffected", () => {
  it("still uses the role-list contract, not the capability object", () => {
    // Attachments and Documents share a module but NOT a shape; a change to one
    // must not silently re-interpret the other's stored value.
    expect(attachmentsEnabledFor(stored(["admin", "staff"]), "staff")).toBe(true);
    expect(attachmentsEnabledFor(stored(["admin", "staff"]), "reviewer")).toBe(false);
    expect(attachmentsEnabledFor("null", "reviewer")).toBe(true);
  });
});
