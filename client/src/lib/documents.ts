import type { DocumentRow } from "../types";

/**
 * One document as a short phrase: "Math I (Met)".
 *
 * The Status shown is `report_status`, falling back to `phase1_result` — the
 * same pair the Generate Document table prints in its Status column, so the
 * summary and the drawer never disagree. A row missing both reads as the title
 * alone rather than as "Math I ()".
 */
export function documentSummaryLabel(doc: Pick<DocumentRow, "course_title" | "report_status" | "phase1_result">): string {
  const title = (doc.course_title ?? "").trim() || "Untitled";
  const status = (doc.report_status ?? doc.phase1_result ?? "").trim();
  return status ? `${title} (${status})` : title;
}

/**
 * The comma-delimited list of a submission's documents, shown under the grid's
 * Documents button: "Math I (Met), Spanish I (Not Met)".
 *
 * Empty string when the submission has no rows — the caller decides whether to
 * render a placeholder or a "no documents" note. Order is the server's (the
 * submission's own document order), not re-sorted here, so the list matches the
 * drawer it opens.
 */
export function documentSummary(
  documents: Pick<DocumentRow, "course_title" | "report_status" | "phase1_result">[]
): string {
  return documents.map(documentSummaryLabel).join(", ");
}
