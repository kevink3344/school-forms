import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import App from "./App";
import { AuthProvider } from "./context/AuthContext";
import { AccessRequestsProvider } from "./context/AccessRequestsContext";
import "./styles/global.css";
import { applySiteTheme, cachedSiteTheme, loadAndApplySiteTheme } from "./lib/siteTheme";

// Apply the cached style BEFORE the first paint, then correct it from the
// server. Doing it the other way round shows the default style for a frame and
// then swaps it, which reads as a flicker on every load
// (docs/plans/site-themes.md §4).
const cached = cachedSiteTheme();
if (cached) applySiteTheme(cached);
void loadAndApplySiteTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <AuthProvider>
        {/* Inside AuthProvider (the bell is admin-only) and inside
            BrowserRouter (it re-reads on navigation) — but ABOVE <App />, so the
            badge survives every route change instead of resetting to zero. */}
        <AccessRequestsProvider>
          <App />
        </AccessRequestsProvider>
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>
);
