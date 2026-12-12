import { useEffect, useState } from "react";
import { api } from "../lib/api";
import type { DocumentEvent } from "../types";

// -----------------------------------------------------------------------------
// A document row's history (docs/plans/regenerate-reason.md R6).
//
// Shown inside the edit drawer for a generated row, and only there (Q2). The
// point of recording a reason is that somebody can read it afterwards — a trail
// nobody can see is a formality, not an audit.
//
// Read by everyone who can open the document (Q1): the reason is internal
// correspondence about a decision, and the people who need it are the ones
// looking at the letter.
// -----------------------------------------------------------------------------

/** "Who regenerated this, when, and why" — the words the panel uses. */
function eventLabel(event: DocumentEvent["event"]): string {
  switch (event) {
    case "generated":
      return "Generated";
    case "regenerated":
      return "Regenerated";
    case "retried":
      return "Retried after a failure";
    case "removed":
      return "Removed";
    default:
      return event;
  }
}

function formatWhen(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleString("en-US", {
    month: "numeric",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function DocumentHistory({ documentRowId }: { documentRowId: number }) {
  const [events, setEvents] = useState<DocumentEvent[] | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setEvents(null);
    setError("");
    api
      .listDocumentEvents(documentRowId)
      .then((rows) => {
        if (!cancelled) setEvents(rows);
      })
      .catch(() => {
        // A failed read must not look like "no history" — say so instead.
        if (!cancelled) setError("Could not load this document's history.");
      });
    return () => {
      cancelled = true;
    };
  }, [documentRowId]);

  return (
    <section className="doc-history" aria-label="Document history">
      <h3 className="doc-history-title">History</h3>
      {error ? (
        <div className="alert-error" role="alert">
          {error}
        </div>
      ) : events === null ? (
        <div className="muted-note" style={{ marginLeft: 0 }}>
          Loading history…
        </div>
      ) : events.length === 0 ? (
        <div className="muted-note" style={{ marginLeft: 0 }}>
          No history recorded for this document yet.
        </div>
      ) : (
        <ol className="doc-history-list">
          {events.map((e) => (
            <li key={e.id} className="doc-history-item">
              <div className="doc-history-head">
                <strong>{eventLabel(e.event)}</strong>
                <span className="muted-note" style={{ marginLeft: 0 }}>
                  {formatWhen(e.created_at)}
                  {e.actor_name ? ` · ${e.actor_name}` : ""}
                </span>
              </div>
              {e.reason && <p className="doc-history-reason">{e.reason}</p>}
              {e.previous_file_name && (
                <p className="doc-history-previous">Replaced: {e.previous_file_name}</p>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
