import { FlashToast } from "@asafarim/notify/react";
import { DONE, ERRORS } from "@/lib/messages";

/**
 * The outcome of the last action (from the redirect's query, ?done= or ?error=). It pops up as a toast from the OS
 * notification centre (@asafarim/notify), wherever the page has scrolled to (a form further down the page, #settings),
 * and leaves the address bar clean. An error also stays in the page as an alert, next to what it is about.
 */
export function Notices({
  error,
  done,
  detail,
  errorParam = "error",
}: {
  error?: string;
  done?: string;
  detail?: string;
  errorParam?: string;
}) {
  const errorText = error ? (ERRORS[error] ?? "Something went wrong.") : null;
  const doneText = done ? DONE[done] : undefined;
  // New on every server render, so a second identical outcome (save the same settings twice) pops up again.
  const occurrence = errorText || doneText ? crypto.randomUUID() : undefined;
  return (
    <>
      {errorText ? (
        <>
          <div className="notice bad" role="alert" data-testid="error">
            {errorText}
            {detail ? (
              <>
                {" "}
                (<code>{detail.slice(0, 60)}</code>)
              </>
            ) : null}
          </div>
          <FlashToast variant="error" message={errorText} occurrence={occurrence} params={["done", errorParam]} />
        </>
      ) : null}
      {doneText ? <FlashToast variant="success" message={doneText} occurrence={occurrence} /> : null}
    </>
  );
}
