"use client";
/**
 * A submit button that says what it is doing while its server action runs (#499: analysing a repository
 * or asking the AI can take a minute), with the same indeterminate bar as generating a draft (#288).
 * Without JavaScript the form still posts; only the hint shows.
 */
import { LinearProgress } from "@asafarim/progress-bars";
import "@asafarim/progress-bars/dist/style.css";
import { useFormStatus } from "react-dom";

export function PendingSubmit({
  label,
  pendingLabel,
  hint,
  pendingHint,
  disabled = false,
  testId,
}: {
  label: string;
  pendingLabel: string;
  hint: string;
  pendingHint: string;
  disabled?: boolean;
  testId: string;
}) {
  const { pending } = useFormStatus();
  return (
    <div className="actions gen-actions">
      <button type="submit" disabled={disabled || pending} data-testid={testId}>
        {pending ? pendingLabel : label}
      </button>
      <div className="gen-status" role="status">
        {pending ? (
          <div className="gen-progress">
            <LinearProgress variant="indeterminate" size="sm" ariaLabel={pendingLabel} ariaValueText={pendingHint} />
          </div>
        ) : null}
        <span className="muted hint">{pending ? pendingHint : hint}</span>
      </div>
    </div>
  );
}
