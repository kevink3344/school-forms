import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { api, getToken, setToken, clearToken } from "../lib/api";
import type { User } from "../types";

interface AuthContextValue {
  user: User | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<User>;
  loginSelect: (userId: number, organizationId?: number | null) => Promise<User>;
  registerStaff: (input: {
    email: string;
    password: string;
    display_name: string;
    school_id: number;
  }) => Promise<User>;
  logout: () => Promise<void>;
  setUser: (u: User) => void;
  /** Start viewing the app as another user (administrators only). */
  viewAs: (userId: number) => Promise<User>;
  /** Return to the administrator's own profile. */
  stopViewAs: () => Promise<User>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  // On mount, if there's a token, fetch /me to restore the session.
  useEffect(() => {
    let cancelled = false;
    async function restore() {
      const token = getToken();
      if (!token) {
        if (!cancelled) setLoading(false);
        return;
      }
      try {
        const me = await api.me();
        if (!cancelled) {
          setUser(me);
          setLoading(false);
        }
      } catch {
        clearToken();
        if (!cancelled) setLoading(false);
      }
    }
    restore();
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const res = await api.login(email, password);
    setToken(res.access_token);
    setUser(res.user);
    return res.user;
  }, []);

  const loginSelect = useCallback(async (userId: number, organizationId?: number | null) => {
    const res = await api.loginSelect(userId, organizationId);
    setToken(res.access_token);
    setUser(res.user);
    return res.user;
  }, []);

  const registerStaff = useCallback(
    async (input: { email: string; password: string; display_name: string; school_id: number }) => {
      const res = await api.registerStaff(input);
      setToken(res.access_token);
      setUser(res.user);
      return res.user;
    },
    []
  );

  const logout = useCallback(async () => {
    await api.logout();
    setUser(null);
  }, []);

  // View As (docs/plans/view-as.md). The impersonation lives in the access
  // token, so storing the new one is the whole switch — every subsequent
  // request carries the target's effective identity.
  const viewAs = useCallback(async (userId: number) => {
    const res = await api.viewAs(userId);
    setToken(res.access_token);
    setUser(res.user);
    return res.user;
  }, []);

  const stopViewAs = useCallback(async () => {
    const res = await api.stopViewAs();
    setToken(res.access_token);
    setUser(res.user);
    return res.user;
  }, []);

  const value = useMemo(
    () => ({ user, loading, login, loginSelect, registerStaff, logout, setUser, viewAs, stopViewAs }),
    [user, loading, login, loginSelect, registerStaff, logout, viewAs, stopViewAs]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
}
