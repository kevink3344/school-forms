import { useState, useEffect, useRef, type ReactNode } from "react";
import { NavLink, Navigate, useNavigate, useLocation } from "react-router-dom";
import {
  Menu,
  X,
  LogOut,
  LayoutDashboard,
  FileStack,
  FileText,
  BarChart3,
  Filter,
  Settings,
  Download,
  KeyRound,
  ChevronDown,
  ListChecks,
  Inbox,
  Eye,
  Undo2,
} from "lucide-react";
import { useAuth } from "../context/AuthContext";
import { FORCED_PASSWORD_PATH } from "../pages/account/ChangePasswordPage";
import { api } from "../lib/api";
import {
  parseMenuItems,
  defaultMenuItems,
  type MenuItemKey,
} from "../lib/settings";
import { useDocumentsEnabled } from "../lib/useDocumentsEnabled";
import { SystemMessageBar } from "./SystemMessageBar";
import { FormAccessNoticeBar } from "./FormAccessNoticeBar";
import { NotificationBell } from "./NotificationBell";
import type { Role } from "../types";

// ---------------------------------------------------------------------------
// Status badge color mapping
// ---------------------------------------------------------------------------
export function statusBadge(status: string): { cls: string; label: string } {
  switch (status) {
    case "submitted":
      return { cls: "badge-blue", label: "Submitted" };
    case "in_review":
      return { cls: "badge-amber", label: "In Review" };
    case "flagged":
      return { cls: "badge-red", label: "Flagged" };
    case "completed":
      return { cls: "badge-green", label: "Completed" };
    default:
      return { cls: "badge-slate", label: status };
  }
}

export function formStatusBadge(status: string): { cls: string; label: string } {
  switch (status) {
    case "published":
      return { cls: "badge-green", label: "Published" };
    case "draft":
      return { cls: "badge-slate", label: "Draft" };
    case "archived":
      return { cls: "badge-gray", label: "Archived" };
    default:
      return { cls: "badge-slate", label: status };
  }
}

function initials(name: string): string {
  if (!name) return "?";
  return name
    .split(" ")
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

// ---------------------------------------------------------------------------
// Page header
// ---------------------------------------------------------------------------
export function PageHead({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="page-head">
      <div className="title-block">
        <h1>{title}</h1>
        {subtitle && <p>{subtitle}</p>}
      </div>
      {actions && <div className="head-actions">{actions}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Status badge
// ---------------------------------------------------------------------------
export function StatusBadge({ status }: { status: string }) {
  const b = statusBadge(status);
  return <span className={`badge ${b.cls}`}>{b.label}</span>;
}

export function FormStatusBadge({ status }: { status: string }) {
  const b = formStatusBadge(status);
  return <span className={`badge ${b.cls}`}>{b.label}</span>;
}

// The numeric form ID, as a chip to sit in front of a form title.
//
// This number has to match the one an Apps Script is configured with, so it is
// rendered as its own element wherever a form is named rather than folded into
// the title text. Monospace and brand-tinted (see .form-id-badge) because it is
// read digit by digit, next to titles that differ by a single trailing word.
// Not a status, so it does not use one of the badge-* status colours.
export function FormIdBadge({ id }: { id: number }) {
  return (
    <span className="badge form-id-badge" title={`Form ID ${id}`}>
      #{id}
    </span>
  );
}

// ---------------------------------------------------------------------------
// App shell (banner + sidebar + main)
// ---------------------------------------------------------------------------
export function AppShell({ children }: { children: ReactNode }) {
  const { user, logout, stopViewAs } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  // The left menu is an off-canvas drawer at every width and starts closed;
  // the hamburger in the banner opens it.
  const [sidebarOpen, setSidebarOpen] = useState(false);
  // The account dropdown on the user's name in the banner.
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const userMenuRef = useRef<HTMLDivElement>(null);
  // The "Viewing as" dropdown, present only while impersonating.
  const [viewAsOpen, setViewAsOpen] = useState(false);
  const viewAsRef = useRef<HTMLDivElement>(null);
  const [stoppingViewAs, setStoppingViewAs] = useState(false);

  // Which roles currently see the Documents link, from the public
  // `documents_link` setting (see lib/useDocumentsEnabled). This is the ONLY
  // gate for Documents — it is intentionally absent from MENU_ITEMS, so there is
  // exactly one per-role switch for the link and no way for a second one to
  // override it.
  const showDocuments = useDocumentsEnabled(user?.role);

  // Menu visibility per item, from the `menu_items` setting. `null` for an item is
  // the setting's UNRESTRICTED value — visible to every role, including roles
  // created after it was saved — and it is not the same as an empty list, which
  // hides the item from everyone. Defaults to `null` per item while loading so
  // items don't flash away (see lib/settings).
  const [menuItems, setMenuItems] = useState<Record<MenuItemKey, string[] | null>>(defaultMenuItems);

  // Deployment label (PLATFORM env var) shown beside the title so it is obvious
  // at a glance which environment is on screen. Blank means no badge, and a
  // failed read leaves it blank rather than showing a placeholder.
  const [platform, setPlatform] = useState("");
  useEffect(() => {
    let cancelled = false;
    api
      .getInfo()
      .then((info) => {
        if (!cancelled) setPlatform((info.platform ?? "").trim());
      })
      .catch(() => {
        // no badge if the read fails
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .getPublicSetting("menu_items")
      .then((s) => {
        if (!cancelled) setMenuItems(parseMenuItems(s.value));
      })
      .catch(() => {
        // keep the default (all items visible) if the read fails
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Whether a given menu item is visible to the current user's role. Roles are
  // admin-managed data, so the stored list is matched against `user.role` by VALUE
  // — there is no compile-time set of roles to check membership in.
  const menuVisible = (item: MenuItemKey): boolean => {
    if (!user) return false;
    const allowed = menuItems[item];
    // `null` first: it is the default on every fresh installation, and reading
    // `.includes` off it would throw rather than hide anything.
    return allowed === null || allowed.includes(user.role);
  };

  // Close the drawer and the account menu whenever the route changes.
  useEffect(() => {
    setSidebarOpen(false);
    setUserMenuOpen(false);
    setViewAsOpen(false);
  }, [location.pathname]);

  // Close the account menu on an outside click. `mousedown` (not `click`) so the
  // menu is gone before the click resolves on whatever was underneath it.
  useEffect(() => {
    if (!userMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target as Node)) {
        setUserMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [userMenuOpen]);

  // Same for the "Viewing as" dropdown.
  useEffect(() => {
    if (!viewAsOpen) return;
    const onDown = (e: MouseEvent) => {
      if (viewAsRef.current && !viewAsRef.current.contains(e.target as Node)) {
        setViewAsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [viewAsOpen]);

  // Lock body scroll while the drawer is open.
  useEffect(() => {
    document.body.style.overflow = sidebarOpen ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [sidebarOpen]);

  // Esc closes the drawer or either menu.
  useEffect(() => {
    if (!sidebarOpen && !userMenuOpen && !viewAsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSidebarOpen(false);
        setUserMenuOpen(false);
        setViewAsOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen, userMenuOpen, viewAsOpen]);

  const handleLogout = async () => {
    setSidebarOpen(false);
    await logout();
    navigate("/login");
  };

  // Returning to the administrator's own profile replaces the token, so the
  // page has to leave whatever the impersonated session was looking at — that
  // route may not exist for the administrator, and the admin-only pages the
  // target could not reach are exactly where they want to go back to.
  const handleStopViewAs = async () => {
    setStoppingViewAs(true);
    try {
      await stopViewAs();
      setViewAsOpen(false);
      navigate("/");
    } catch {
      // The chip stays; a failed stop is visible as "nothing happened" rather
      // than as a session that silently half-changed.
    } finally {
      setStoppingViewAs(false);
    }
  };

  return (
    <div className="app-shell">
      <header className="banner">
        <button
          className="icon-button banner-toggle"
          title={sidebarOpen ? "Close menu" : "Open menu"}
          aria-label={sidebarOpen ? "Close menu" : "Open menu"}
          aria-expanded={sidebarOpen}
          onClick={() => setSidebarOpen((o) => !o)}
        >
          {sidebarOpen ? (
            <X size={18} />
          ) : (
            <Menu size={20} />
          )}
        </button>
        <div className="logo">
          <div className="logo-badge">SF</div>
          <span className="logo-text">School Forms</span>
          {platform && (
            <span className="platform-badge" title={`Environment: ${platform}`}>
              {platform}
            </span>
          )}
        </div>
        <div className="actions">
          {/* ★ Deliberately NOT behind a menu_items key. Every other sidebar link
              can be switched off because a missing link is only a shortcut lost;
              hiding this one would leave work waiting with no signal at all. The
              sidebar link below IS toggleable. See
              docs/plans/access-requests.md §5.4. */}
          <NotificationBell />
          {/* "Viewing as" (docs/plans/view-as.md). Sits BEFORE the account chip
              so the account chip never moves when it appears, and is tinted as a
              warning state rather than a control: it is the only thing that says
              the session is impersonated, so it must not read as decoration. */}
          {user?.viewing_as && (
            <div className="view-as-wrap" ref={viewAsRef}>
              <button
                type="button"
                className="view-as-chip"
                aria-haspopup="menu"
                aria-expanded={viewAsOpen}
                title={`You are viewing the app as ${user.viewing_as.display_name}. Changes you make are recorded as theirs.`}
                onClick={() => setViewAsOpen((o) => !o)}
              >
                <Eye size={15} aria-hidden="true" />
                <span className="va-text">
                  Viewing as <strong>{user.viewing_as.display_name}</strong> ({user.role})
                </span>
                <ChevronDown size={14} className="va-caret" aria-hidden="true" />
              </button>
              {viewAsOpen && (
                <div className="user-menu view-as-menu" role="menu">
                  <div className="user-menu-head">
                    <div className="um-name">{user.viewing_as.display_name}</div>
                    <div className="um-email">{user.viewing_as.email}</div>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="user-menu-item"
                    disabled={stoppingViewAs}
                    onClick={handleStopViewAs}
                  >
                    <Undo2 size={16} />
                    {stoppingViewAs ? "Returning…" : "Return to my profile"}
                  </button>
                </div>
              )}
            </div>
          )}
          {user && (
            <div className="user-menu-wrap" ref={userMenuRef}>
              <button
                type="button"
                className="user-chip"
                title="Account"
                aria-haspopup="menu"
                aria-expanded={userMenuOpen}
                onClick={() => setUserMenuOpen((o) => !o)}
              >
                <div className="avatar">{initials(user.display_name || user.email)}</div>
                <div className="u-meta">
                  <div className="u-name">{user.display_name || user.email}</div>
                  {user.school_name && <div className="u-school">{user.school_name}</div>}
                </div>
                <ChevronDown size={15} className="u-caret" aria-hidden="true" />
              </button>

              {userMenuOpen && (
                <div className="user-menu" role="menu">
                  <div className="user-menu-head">
                    <div className="um-name">{user.display_name || user.email}</div>
                    <div className="um-email">{user.email}</div>
                  </div>
                  <button
                    type="button"
                    role="menuitem"
                    className="user-menu-item"
                    onClick={() => {
                      setUserMenuOpen(false);
                      navigate("/account/password");
                    }}
                  >
                    <KeyRound size={16} />
                    Change password
                  </button>
                </div>
              )}
            </div>
          )}
          <button className="icon-button" title="Log out" onClick={handleLogout}>
            <LogOut size={18} />
          </button>
        </div>
      </header>

      <div className="body-flex">
        {/* Backdrop behind the open drawer */}
        <div
          className={`sidebar-overlay${sidebarOpen ? " open" : ""}`}
          onClick={() => setSidebarOpen(false)}
          aria-hidden="true"
        />

        <nav className={`sidebar${sidebarOpen ? " open" : ""}`}>
          <div className="nav-label">Menu</div>
          {user?.role === "admin" && (
            <>
              <NavLink to="/admin" className="sidebar-link" end onClick={() => setSidebarOpen(false)}>
                <LayoutDashboard size={18} />
                <span className="s-label">Dashboard</span>
              </NavLink>
              {showDocuments && (
                <NavLink to="/admin/documents" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <FileStack size={18} />
                  <span className="s-label">Documents</span>
                </NavLink>
              )}
              {menuVisible("forms") && (
                <NavLink to="/admin/forms" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <FileText size={18} />
                  <span className="s-label">Forms</span>
                </NavLink>
              )}
              {/* Available Forms — a sibling of the queue, not of Settings, so it
                  sits with the other form-related links. Gated by its own
                  `menu_items` key (it has no `documents_link`-style setting). */}
              {menuVisible("available_forms") && (
                <NavLink to="/staff/forms" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <ListChecks size={18} />
                  <span className="s-label">Available Forms</span>
                </NavLink>
              )}
              {/* Access Requests — the queue for private forms. Sits next to
                  Available Forms because that is where a request comes from. The
                  LINK can be switched off; the bell in the banner cannot. */}
              {menuVisible("access_requests") && (
                <NavLink to="/admin/access-requests" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <Inbox size={18} />
                  <span className="s-label">Access Requests</span>
                </NavLink>
              )}
              {/* Schools is no longer a sidebar item — it renders as a
                  collapsible section on the Settings page. */}
              {menuVisible("reports") && (
                <NavLink to="/admin/reports" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <BarChart3 size={18} />
                  <span className="s-label">Reports</span>
                </NavLink>
              )}
              {/* Views (docs/plans/views-page.md) — admin-only, directly below
                  Reports. The link is gated by the `views` menu key like Reports;
                  the page itself is admin-only, so it only renders here. */}
              {menuVisible("views") && (
                <NavLink to="/admin/views" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <Filter size={18} />
                  <span className="s-label">Views</span>
                </NavLink>
              )}
              {/* The Webhook Log is no longer a sidebar item — it opens from the
                  Webhook Log section on the Settings page. It is still always
                  available to admins and cannot be switched off (Q2). */}
              <NavLink to="/admin/settings" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                <Settings size={18} />
                <span className="s-label">Settings</span>
              </NavLink>
            </>
          )}
          {(user?.role === "staff" || user?.role === "cdm_contact") && (
            <>
              <NavLink to="/staff" className="sidebar-link" end onClick={() => setSidebarOpen(false)}>
                <Download size={18} />
                <span className="s-label">Submissions</span>
              </NavLink>
              {menuVisible("available_forms") && (
                <NavLink to="/staff/forms" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <ListChecks size={18} />
                  <span className="s-label">Available Forms</span>
                </NavLink>
              )}
              {showDocuments && (
                <NavLink to="/staff/documents" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <FileStack size={18} />
                  <span className="s-label">Documents</span>
                </NavLink>
              )}
              {menuVisible("reports") && (
                <NavLink to="/staff/reports" className="sidebar-link" onClick={() => setSidebarOpen(false)}>
                  <BarChart3 size={18} />
                  <span className="s-label">Reports</span>
                </NavLink>
              )}
            </>
          )}
        </nav>
        {/* System Messages — admin-authored notices, above the page content and
            below the banner, on every authenticated page. It is inside <main>
            rather than between the banner and .body-flex because .sidebar and
            .sidebar-overlay are `position: fixed` from --banner-h downwards, so
            flow content above the body row would be overlapped by the open
            drawer instead of pushing it down. The component itself decides
            whether anything renders: it returns null when this user has no open
            messages, so there is no empty wrapper taking up space. */}
        <main className="main">
          <FormAccessNoticeBar />
          <SystemMessageBar />
          {children}
        </main>
      </div>
    </div>
  );
}

// Protected route wrapper
//
// Also the single enforcement point for the "admin reset your password" state.
// Every authenticated page in the app is wrapped in this component, so gating
// here means there is exactly one place to reason about — and no route that can
// be forgotten and left reachable. The server is what actually protects the data
// (`must_change_password` accounts can still call the API); this stops such a user
// from *using* the app normally, which is the point of a temporary password.
//
// Enforced on the path rather than by hiding pages, so a bookmarked deep link or
// a typed URL is gated identically to a nav click. See
// docs/plans/password-recovery.md.
export function ProtectedRoute({
  roles,
  children,
}: {
  roles?: Role[];
  children: ReactNode;
}) {
  const { user, loading } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <div className="loading-state">
        <div className="spinner" /> Loading...
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  if (user.must_change_password && location.pathname !== FORCED_PASSWORD_PATH) {
    return <Navigate to={FORCED_PASSWORD_PATH} replace />;
  }
  if (roles && !roles.includes(user.role)) return <Navigate to="/" replace />;
  return <>{children}</>;
}
