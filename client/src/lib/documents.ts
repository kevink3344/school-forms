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

/**
 * Completed documents grouped into one packet per student, for Print All.
 *
 * A student's documents are printed together and in a stable order (school, then
 * name, then the course title), so a stack of printouts can be handed out
 * student by student rather than interleaved across the whole school. The
 * submission's public id is the grouping key: one submission is one student's
 * set of forms, and two students can share a name.
 *
 * Only rows that HAVE a document are returned — a row with no Drive file has
 * nothing to print, and a blank page in the middle of a packet is worse than
 * leaving it out.
 */
export interface DocumentPacket {
  publicId: string;
  studentName: string;
  schoolName: string | null;
  documents: DocumentRow[];
}

export function documentPackets(documents: DocumentRow[]): DocumentPacket[] {
  const bySubmission = new Map<string, DocumentPacket>();
  for (const doc of documents) {
    if (!doc.document_id) continue;
    const packet = bySubmission.get(doc.public_id) ?? {
      publicId: doc.public_id,
      studentName: doc.student_name || "Unnamed submission",
      schoolName: doc.school_name,
      documents: [],
    };
    packet.documents.push(doc);
    bySubmission.set(doc.public_id, packet);
  }
  const packets = [...bySubmission.values()];
  for (const p of packets) {
    p.documents.sort((a, b) => (a.course_title ?? "").localeCompare(b.course_title ?? ""));
  }
  packets.sort(
    (a, b) =>
      (a.schoolName ?? "").localeCompare(b.schoolName ?? "") ||
      a.studentName.localeCompare(b.studentName) ||
      a.publicId.localeCompare(b.publicId)
  );
  return packets;
}
