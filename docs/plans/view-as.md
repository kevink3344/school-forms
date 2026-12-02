# View As — an administrator viewing the app as another user

Status: **implemented**
Owner: admin tooling
Depends on: `auth.ts`, `roles-cache.ts`, Settings → Users

---

## 1. What the feature is

An administrator opens **Settings → Users**, picks a user, and chooses **View As**.
The application then behaves as that user: their role, their capabilities, their
school scope, their menus, their data. A chip appears next to the signed-in name
in the top bar reading *"Viewing as Role-SchoolStaff (school_staff)"* with a
dropdown to return to the administrator's own profile.

The chip is the only thing that says a session is impersonated, so it must be
impossible to miss and impossible to lose.

---

## 2. Decisions

| # | Decision | Choice |
|---|---|---|
| D1 | Read-only or full impersonation | **Full.** Writes are allowed as the target user. |
| D2 | Audit trail | **None.** No audit row, no notification to the target user. |
| D3 | Who may use it | **Administrators only** (`requireAdmin()`, i.e. the catalog's `is_admin`). |
| D4 | Where the impersonation lives | **In the access token**, as a claim. |
| D5 | Can an impersonated session reach admin routes | **No.** Always denied. |

### D1 — full impersonation

Chosen deliberately. It means an administrator can submit a form, generate a
document, or revoke an access request *as* the target user, producing rows
attributed to someone who did not do it. That is the point: it makes View As a
true reproduction of the target's experience, including the actions they can
take.

### D2 — no audit trail

Also deliberate. Nothing is written when a View As session starts or ends, and
the target user is never told. **This is the one decision with a compliance
consequence**: with D1, a write made while impersonating is indistinguishable
from one made by the target user. If that ever needs to change, the cheapest
place to add it is §7.

### D4 — the claim travels in the token

The alternative was a server-side session table, which would need a migration,
a lookup on every request, and its own expiry story. A claim is stateless and
expires with the token it lives in. The cost is that the client must re-mint the
token to start or stop impersonating, which §4 covers.

### D5 — why admin routes stay closed

`requireAdmin()` reads `is_admin` from the role catalog, not a role string. If
impersonation simply swapped `req.user.role`, an administrator viewing as a
*second administrator* would keep admin power — and worse, an administrator
viewing as a role they had just granted `is_admin` would find the settings pages
that let them undo it still open. The guard in §5.3 closes that: an impersonated
request is never administrator, whatever the target's role says.

---

## 3. The token shape

```ts
export interface AccessPayload {
  sub: number;                    // the ACTOR — the administrator's user id
  email: string;                  // the ACTOR's email
  role: string;                   // the EFFECTIVE role (the target's)
  school_id: number | null;       // the EFFECTIVE school
  organization_id: number | null; // the EFFECTIVE organization
  type: "access";
  act?: {                         // present only while impersonating
    sub: number;                  // the target user's id
    email: string;
    role: string;
    display_name: string;
  };
}
```

Two identities, one token:

- `sub` / `email` stay the **actor**. This is what makes the session
  recoverable: `/auth/refresh` re-derives everything from `sub`, so the
  administrator's own account is always the thing being authenticated.
- `role` / `school_id` / `organization_id` become the **effective** identity.
  Every existing scoping site (`req.user.organization_id`, `scopedSchoolId`,
  `canAccessSchool`, the 34 org comparisons) keeps working untouched, because
  it reads the effective values it always read.
- `act` is the marker. Its presence *is* "this session is impersonated".

`req.user` gains the same shape:

```ts
interface JwtUser {
  id: number;              // actor id
  email: string;           // actor email
  role: string;            // effective role
  school_id: number | null;
  organization_id: number | null;
  impersonating?: { id: number; email: string; role: string; display_name: string };
}
```

---

## 4. Server

### 4.1 `POST /api/auth/view-as`

Admin-only. Body `{ user_id: number }`.

1. `requireAuth`, then `requireAdmin()` — checked against the **actor**, before
   any impersonation exists.
2. Reject if the caller is already impersonating (no nesting).
3. Load the target. Reject when: not found, `active = 0`, or
   `organization_id !== req.user.organization_id`. The org check mirrors
   `routes/users.ts`: an administrator may only view users in their own tenant.
4. Mint an access token with the actor's `sub`/`email` and the target's
   effective `role`/`school_id`/`organization_id`, plus `act`.
5. **Do not touch the refresh cookie.** It stays the actor's, which is what
   makes `/auth/refresh` restore the administrator rather than the target.
6. Return `{ access_token, user }` where `user` is `toUserDto(target)` plus the
   `viewing_as` block from §6.1.

### 4.2 `POST /api/auth/view-as/stop`

Requires auth but **not** admin — the caller is impersonating, so their
effective role is the target's. It authorizes on `act` being present:

1. If `act` is absent, 400 ("Not viewing as another user").
2. Re-load the actor by `req.user.id`, re-check `active` and `is_admin`.
3. Mint a normal access token for the actor and return it with their DTO.

Step 2 is the important one: it re-reads the database rather than trusting the
token, so an administrator who was demoted mid-session cannot use "stop" to
climb back into an admin token.

### 4.3 `/auth/refresh`

Unchanged in shape, but it must now **end** an impersonation rather than
silently continue it:

```ts
const accessToken = signAccessToken(user);   // user is the ACTOR, from payload.sub
```

Because `payload.sub` is the actor, a refresh naturally produces a clean actor
token with no `act`. That is the desired behaviour — a 15-minute impersonation
does not silently renew — and it needs no code change, only a test asserting it.

### 4.4 `/auth/me`

`toUserDto` gains the `viewing_as` block (§6.1) so a page reload restores the
chip. The block is built from `req.user.impersonating`, which `requireAuth`
populates from the `act` claim.

### 4.5 `requireAdmin()` — the D5 guard

```ts
if (req.user.impersonating) {
  res.status(403).json({
    error: "Forbidden: not available while viewing as another user. Return to your own profile first.",
  });
  return;
}
```

Placed before the catalog lookup. This is the single line that keeps an
impersonated session out of Settings, Users, and every other admin surface.

---

## 5. Client

### 5.1 Starting a View As

`Settings → Users` gains an action per row. The row is already click-to-edit, so
the action is a button in a new trailing cell that stops propagation:

```
[ View As ]
```

Disabled for the administrator's own row (labelled "You") and for inactive
users, with a `title` explaining why.

`AuthContext` gains:

```ts
viewAs: (userId: number) => Promise<User>;
stopViewAs: () => Promise<User>;
```

Both store the new token via `setToken` and replace `user`, exactly like
`login` does. `viewAs` navigates to `/` afterwards, because the administrator's
current page (Settings) is an admin route the impersonated session cannot see —
leaving them there would render a 403 or an empty shell.

### 5.2 The chip

In `layout.tsx`, beside the existing user chip:

```
[ 👁 Viewing as Role-SchoolStaff (school_staff) ⌄ ]
```

- Rendered only when `user.viewing_as` is set.
- Label: `Viewing as <display_name> (<role>)`, matching the requested design.
- The dropdown holds one item: **Return to my profile** → `stopViewAs()`.
- Visually distinct from the account chip (amber/warning tint) so it reads as a
  state, not a button.
- It sits **before** the account chip in the actions row, so the account chip
  never moves.

### 5.3 Route guards

`RequireRole` in `layout.tsx` already checks `user.role`. Nothing else changes:
the impersonated `user` object carries the target's role and capabilities, so
every existing guard, menu filter, and `capabilities` check follows
automatically. That is the payoff of putting the effective identity in the DTO
rather than layering a second "pretend" system on top.

---

## 6. Data shapes

### 6.1 `viewing_as` on the user DTO

```ts
viewing_as?: {
  id: number;
  display_name: string;
  email: string;
  role: string;
} | null;
```

`null` and absent are both "not impersonating". The client treats it as falsy.

### 6.2 No schema change

No table, no column, no migration. The whole feature is a token claim plus two
routes, which is why it can ship without touching either dialect.

---

## 7. Where an audit trail would go

Recorded here so the decision is reversible without re-deriving it. A single
`view_as_sessions` table (`actor_id`, `target_id`, `started_at`, `ended_at`,
`organization_id`) written in §4.1 and closed in §4.2 would be enough to answer
"who was viewing as whom, when". Nothing in the design above depends on it
being absent.

---

## 8. Edge cases

| Case | Behaviour |
|---|---|
| Administrator views as another administrator | Allowed. D5 still denies admin routes. |
| Administrator views as themselves | Rejected (400) — the row's button is disabled. |
| Target deactivated mid-session | Writes fail on the next request that loads the user; the 15-minute token expires. `/view-as/stop` still works because it re-checks the **actor**. |
| Target's role deleted mid-session | Effective role holds no capability (`requireCapability` denies unknown keys), which is the correct outcome. |
| Refresh fires while impersonating | Impersonation ends; the administrator is signed in as themselves. §4.3. |
| Token expires while impersonating | Same as above — the client's 401 → refresh → replay path lands on the actor's token. |
| Administrator's own account deactivated | `/view-as/stop` re-checks `active` and refuses; the session dies at token expiry. |
| Nested View As | Rejected — `act` already present. |

---

## 9. Test plan

Server (`server/src/view-as.test.ts`):

- `signAccessToken` with `act` round-trips through `verifyAccessToken`.
- `requireAuth` populates `req.user.impersonating` from `act`.
- `requireAdmin` returns 403 when `impersonating` is set, **even for a target
  whose role has `is_admin`** — the D5 guard.
- `/view-as` rejects a cross-organization target.
- `/view-as` rejects an inactive target.
- `/view-as` rejects nesting.
- `/view-as/stop` rejects a non-impersonated caller.
- `/view-as/stop` re-checks the actor's admin flag.
- `/auth/refresh` while impersonating returns a token **without** `act`.

Client: typecheck + build. Browser check of the chip, the dropdown, and that
the impersonated session sees the target's menus.

---

## 10. Files

| File | Change |
|---|---|
| `server/src/auth.ts` | `act` on `AccessPayload`; `impersonating` on `JwtUser`; populate in `requireAuth` and `optionalAuth`; D5 guard in `requireAdmin` |
| `server/src/routes/auth.ts` | `POST /view-as`, `POST /view-as/stop`; `viewing_as` in `toUserDto` |
| `server/src/schemas.ts` | body schema for `/view-as` |
| `server/src/swagger.ts` | document both routes |
| `client/src/types/index.ts` | `viewing_as` on `User` |
| `client/src/lib/api.ts` | `viewAs`, `stopViewAs` |
| `client/src/context/AuthContext.tsx` | `viewAs`, `stopViewAs` |
| `client/src/components/layout.tsx` | the Viewing-as chip |
| `client/src/pages/admin/AdminSettings.tsx` | View As action in the Users grid |
| `client/src/styles/global.css` | chip styles |
