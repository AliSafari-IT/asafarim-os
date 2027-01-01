/** Choose or change the name on your articles. Never filled in from, or compared with, the learner username. */
import { saveAuthorNameAction } from "@/app/account/profile-actions";
import { MAX_NAME } from "@/lib/authors";

export function AuthorNameForm({ name }: { name: string | null }) {
  return (
    <form action={saveAuthorNameAction} className="inline-form" data-testid="author-name-form">
      <label>
        Author name
        <input
          name="name"
          defaultValue={name ?? ""}
          maxLength={MAX_NAME}
          autoComplete="name"
          spellCheck={false}
          aria-describedby="author-name-help"
          required
        />
      </label>
      <button type="submit">{name ? "Change author name" : "Save author name"}</button>
      <p className="muted" id="author-name-help">
        Everyone can see it on every article you own, in the news feed and when an article is shared. Use a different
        name from your public username if you don&apos;t want people to connect the two.
      </p>
    </form>
  );
}
