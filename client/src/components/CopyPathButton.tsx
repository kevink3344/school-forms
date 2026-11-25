import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

// -----------------------------------------------------------------------------
// A small "copy this string" button (docs/plans/document-naming.md §4.3).
//
// One button, one string: the "where is it saved?" answer is a single path, and a
// menu of "copy folder" / "copy name" / "copy link" would be three decisions for
// a task staff do once per student.
//
// `navigator.clipboard` is unavailable on an insecure origin (a LAN IP over
// http, which a school could plausibly use), so there is a textarea fallback —
// without it the button would silently do nothing there.
// -----------------------------------------------------------------------------

interface CopyPathButtonProps {
  value: string;
  /** Accessible name, e.g. "Copy folder path". */
  label: string;
  /** Optional visible text; when omitted the button is icon-only. */
  text?: string;
}

export function CopyPathButton({ value, label, text }: CopyPathButtonProps) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, []);

  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
      } else {
        const area = document.createElement("textarea");
        area.value = value;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        document.body.removeChild(area);
      }
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // A refused clipboard (permissions policy) is not worth an error banner:
      // the path is on screen and selectable, which is the fallback that matters.
    }
  };

  return (
    <button
      type="button"
      className="doc-copy-btn"
      onClick={() => void copy()}
      title={copied ? "Copied" : label}
      aria-label={label}
    >
      {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
      {text ? <span>{copied ? "Copied" : text}</span> : null}
    </button>
  );
}
