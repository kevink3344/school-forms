import { useEffect, useState } from "react";
import { api } from "./api";
import { documentCapabilitiesFor, type DocumentCapability } from "./settings";

// The viewer's Documents capabilities, per the public `documents_link` setting
// (docs/plans/google-doc.md §17): which of `view` / `generate` / `overwrite`
// their role holds.
//
// This is THE gate for all document UI. It is the same setting the server
// enforces on /api/documents and the same one the sidebar uses, so anything
// document-related should ask this hook rather than testing the role directly:
// an admin who grants a role View + Generate gets that role's document UI back
// for free, with no code change.
//
// ★ An empty array is a real answer ("nothing"), not "still loading". The state
// is `DocumentCapability[] | null` where `null` means NOT YET KNOWN, and the
// caller decides what to do with that — the sidebar treats unknown as "show",
// the panel treats unknown as "don't render write controls". Conflating the two
// is how a View-only role would flash a Generate button it cannot use.
export function useDocumentCapabilities(role: string | undefined): DocumentCapability[] | null {
  const [caps, setCaps] = useState<DocumentCapability[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getPublicSetting("documents_link")
      .then((s) => {
        if (!cancelled) setCaps(documentCapabilitiesFor(s.value, role));
      })
      .catch(() => {
        // A failed read leaves the state UNKNOWN rather than granting anything:
        // the server is the authority and will refuse what it must.
        if (!cancelled) setCaps(null);
      });
    return () => {
      cancelled = true;
    };
  }, [role]);

  return caps;
}

/**
 * Whether the viewer may see the Documents feature at all — the sidebar link and
 * the Generate Document card. Defaults to SHOWN while the setting loads (and if
 * the read fails), matching the sidebar's long-standing contract: a control that
 * appears 200 ms late is a wart; one that flickers a feature away is a bug report.
 */
export function useDocumentsEnabled(role: string | undefined): boolean {
  const caps = useDocumentCapabilities(role);
  if (caps === null) return !!role;
  return caps.includes("view");
}
