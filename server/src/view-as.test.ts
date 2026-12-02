import { describe, it, expect, vi, beforeEach } from "vitest";
import jwt from "jsonwebtoken";
import type { Request, Response } from "express";
import { requireAdmin, requireAuth, signAccessToken, verifyAccessToken } from "./auth.js";
import { env } from "./config/env.js";
import type { Role } from "./db/schema.js";

// -----------------------------------------------------------------------------
// View As (docs/plans/view-as.md).
//
// Two properties carry the whole feature and are asserted here:
//
//   1. The token splits ACTOR from EFFECTIVE identity. `sub` stays the
//      administrator so /auth/refresh restores them; `role`/`school_id`/
//      `organization_id` become the target's so every existing scoping site
//      keeps working untouched.
//   2. An impersonated session is NEVER administrator, whatever the target's
//      role says (decision D5). Without it, an administrator viewing as a
//      second administrator keeps admin power.
// -----------------------------------------------------------------------------

const findRoleByKey = vi.hoisted(() => vi.fn());
vi.mock("./db/roles-cache.js", () => ({
  findRoleByKey,
  roleHasCapability: () => true,
  schoolScopedFromCache: () => false,
  capabilitiesFor: async () => ({}),
}));

const ACTOR = {
  id: 1,
  email: "admin@schoolforms.local",
  role: "admin" as Role,
  school_id: null,
  organization_id: 1,
};

const TARGET = {
  id: 42,
  email: "staff@schoolforms.local",
  role: "school_staff",
  school_id: 7,
  organization_id: 1,
  display_name: "Role-SchoolStaff",
};

function impersonationToken() {
  return signAccessToken({ ...ACTOR, ...TARGET, id: ACTOR.id, email: ACTOR.email, impersonating: TARGET });
}

function invoke(middleware: (req: Request, res: Response, next: () => void) => unknown, token: string) {
  const req = { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
  let statusCode: number | null = null;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  let nextCalled = false;
  const result = middleware(req, res, () => {
    nextCalled = true;
  });
  return { req, statusCode, body, nextCalled, result };
}

// requireAdmin() assumes requireAuth has already populated `req.user`, so the
// guarded routes are exercised as the app composes them: auth first, then the
// admin check, and only the second one is observed.
async function invokeAdmin(token: string) {
  const req = { headers: { authorization: `Bearer ${token}` } } as unknown as Request;
  let statusCode: number | null = null;
  let body: unknown = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  let nextCalled = false;
  let authed = false;
  requireAuth(req, res, () => {
    authed = true;
  });
  if (!authed) return { req, statusCode, body, nextCalled, authed };
  await requireAdmin()(req, res, () => {
    nextCalled = true;
  });
  return { req, statusCode, body, nextCalled, authed };
}

beforeEach(() => {
  findRoleByKey.mockReset();
});

describe("signAccessToken — the impersonation claim", () => {
  it("writes `act` and keeps the actor in `sub`", () => {
    const payload = verifyAccessToken(impersonationToken());
    expect(payload.sub).toBe(ACTOR.id);
    expect(payload.email).toBe(ACTOR.email);
    expect(payload.act).toEqual({
      sub: TARGET.id,
      email: TARGET.email,
      role: TARGET.role,
      display_name: TARGET.display_name,
    });
  });

  it("carries the EFFECTIVE identity in role / school_id / organization_id", () => {
    const payload = verifyAccessToken(impersonationToken());
    expect(payload.role).toBe("school_staff");
    expect(payload.school_id).toBe(7);
    expect(payload.organization_id).toBe(1);
  });

  it("omits `act` entirely for a normal token", () => {
    // Not `act: undefined` — an absent key is what every `if (payload.act)`
    // check in the codebase reads, and it keeps a normal token byte-identical
    // to what this function produced before View As existed.
    const payload = verifyAccessToken(signAccessToken(ACTOR));
    expect(payload.act).toBeUndefined();
    expect("act" in payload).toBe(false);
  });
});

describe("requireAuth — populating req.user while impersonating", () => {
  it("exposes the actor as `impersonating` and the target as the effective identity", () => {
    const r = invoke(requireAuth, impersonationToken());
    expect(r.nextCalled).toBe(true);
    expect(r.req.user?.id).toBe(ACTOR.id);
    expect(r.req.user?.role).toBe("school_staff");
    expect(r.req.user?.school_id).toBe(7);
    expect(r.req.user?.impersonating).toEqual({
      id: TARGET.id,
      email: TARGET.email,
      role: TARGET.role,
      display_name: TARGET.display_name,
    });
  });

  it("leaves `impersonating` unset for a normal token", () => {
    const r = invoke(requireAuth, signAccessToken(ACTOR));
    expect(r.nextCalled).toBe(true);
    expect(r.req.user?.impersonating).toBeUndefined();
  });
});

describe("requireAdmin — decision D5, an impersonated session is never admin", () => {
  it("refuses an impersonated session even when the TARGET's role is admin", async () => {
    // The dangerous case: viewing as a second administrator. If the guard only
    // looked at `req.user.role` this would pass.
    findRoleByKey.mockResolvedValue({ key: "admin", is_admin: true });
    const token = signAccessToken({
      ...ACTOR,
      role: "admin",
      impersonating: { id: 2, email: "admin2@schoolforms.local", role: "admin", display_name: "Second Admin" },
    });
    const r = await invokeAdmin(token);
    expect(r.nextCalled).toBe(false);
    expect(r.statusCode).toBe(403);
    expect(String((r.body as { error: string }).error)).toMatch(/viewing as another user/i);
    // The catalog was never consulted — the guard is about the SESSION.
    expect(findRoleByKey).not.toHaveBeenCalled();
  });

  it("still allows a real administrator", async () => {
    findRoleByKey.mockResolvedValue({ key: "admin", is_admin: true });
    const r = await invokeAdmin(signAccessToken(ACTOR));
    expect(r.nextCalled).toBe(true);
    expect(r.statusCode).toBeNull();
  });

  it("still refuses a non-admin role", async () => {
    findRoleByKey.mockResolvedValue({ key: "school_staff", is_admin: false });
    const r = await invokeAdmin(signAccessToken({ ...ACTOR, role: "school_staff" }));
    expect(r.nextCalled).toBe(false);
    expect(r.statusCode).toBe(403);
  });
});

describe("refresh — an impersonation does not survive a token refresh", () => {
  it("re-derives a clean actor token from `sub`", () => {
    // /auth/refresh does `getUserById(payload.sub)` then `signAccessToken(user)`.
    // Because `sub` is the ACTOR, the result carries no `act` — impersonation
    // ends at the 15-minute mark rather than silently renewing.
    const impersonated = verifyAccessToken(impersonationToken());
    const refreshed = verifyAccessToken(signAccessToken(ACTOR));
    expect(impersonated.act).toBeDefined();
    expect(refreshed.act).toBeUndefined();
    expect(refreshed.sub).toBe(impersonated.sub);
  });

  it("a token minted with a raw payload that includes act verifies", () => {
    // Guards the jwt round-trip against a future `act` rename.
    const raw = jwt.sign(
      {
        sub: ACTOR.id,
        email: ACTOR.email,
        role: TARGET.role,
        school_id: TARGET.school_id,
        organization_id: ACTOR.organization_id,
        type: "access",
        act: { sub: TARGET.id, email: TARGET.email, role: TARGET.role, display_name: TARGET.display_name },
      },
      env.auth.accessSecret,
      { expiresIn: "15m" }
    );
    expect(verifyAccessToken(raw).act?.sub).toBe(TARGET.id);
  });
});
