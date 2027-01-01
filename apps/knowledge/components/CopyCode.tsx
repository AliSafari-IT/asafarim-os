"use client";
/** Copies the code block it stands in, exactly as shown, and says so. The text comes from the page, not a second copy. */
import { useEffect, useRef, useState } from "react";

export function CopyCode() {
  const ref = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<"" | "Copied" | "Couldn't copy">("");
  useEffect(() => {
    if (!state) return;
    const t = setTimeout(() => setState(""), 2500);
    return () => clearTimeout(t);
  }, [state]);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className="copy-code"
        data-testid="copy-code"
        onClick={async () => {
          const code = ref.current?.closest("figure")?.querySelector("pre code")?.textContent;
          try {
            await navigator.clipboard.writeText(code ?? "");
            setState("Copied");
          } catch {
            setState("Couldn't copy");
          }
        }}
      >
        {state || "Copy"}
      </button>
      <span className="visually-hidden" role="status">
        {state}
      </span>
    </>
  );
}
