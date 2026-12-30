/** Choose or change the public username. `back` is where the action returns to. */
import { saveUsernameAction } from "@/app/account/profile-actions";
import { USERNAME } from "@/lib/profile";

export function UsernameForm({
  username,
  back,
}: {
  username: string | null;
  back: "/account" | `/courses/${string}/rankings`;
}) {
  return (
    <form action={saveUsernameAction} className="inline-form" data-testid="username-form">
      <input type="hidden" name="back" value={back} />
      <label>
        Public username
        <input
          name="username"
          defaultValue={username ?? ""}
          minLength={USERNAME.min}
          maxLength={USERNAME.max}
          pattern="[A-Za-z0-9_]+"
          title="Letters, digits and underscores"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby="username-help"
          required
        />
      </label>
      <button type="submit">{username ? "Change username" : "Save username"}</button>
      <p className="muted" id="username-help">
        {USERNAME.min} to {USERNAME.max} letters, digits or underscores. Everyone can see it in a ranking you join, so
        don&apos;t use your email address or any part of it.
      </p>
    </form>
  );
}
