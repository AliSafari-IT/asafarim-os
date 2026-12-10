import { analyzeRepositoryAction } from "@/app/actions";
import { PendingSubmit } from "@/components/architecture/PendingSubmit";
import { ErrorNotice, SavedNotice, Unavailable } from "@/components/Notice";
import { Shell } from "@/components/Shell";
import { MAX_FILES } from "@/lib/architecture/files";
import { repoPageUrl } from "@/lib/architecture/repo-url";
import { listAnalyses, PER_HOUR } from "@/lib/architecture/store";
import { listCredentials } from "@/lib/credentials/store";
import { db } from "@/lib/db";
import { at } from "@/lib/format";
import { pageAccess } from "@/lib/page";
import "./architecture.css";

export const dynamic = "force-dynamic";

/** Architecture (#499; flow.architecture.analyze): analyse a repository, and the analyses so far. */
export default async function ArchitecturePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const access = await pageAccess("flow.architecture.analyze");
  if (!access.ok) {
    return (
      <Shell current="/architecture">
        <Unavailable message={access.message} />
      </Shell>
    );
  }
  const { error, permission, saved } = await searchParams;
  const pool = await db();
  const [analyses, credentials] = await Promise.all([listAnalyses(pool), listCredentials(pool)]);
  const tokens = credentials.filter((c) => c.kind === "github-token" || c.kind === "gitlab-token");
  return (
    <Shell current="/architecture">
      <h1>Architecture</h1>
      <p className="muted">
        Point Flow at a GitHub or GitLab repository and get its system architecture, package dependencies, folder
        structure, startup order and request paths as diagrams.
      </p>
      <ErrorNotice error={error} permission={permission} />
      <SavedNotice saved={saved} />

      <form
        action={analyzeRepositoryAction}
        className="card"
        data-testid="arch-form"
        aria-labelledby="arch-form-heading"
      >
        <h2 id="arch-form-heading">Analyse a repository</h2>
        <label htmlFor="repo-url">Repository URL</label>
        <input
          id="repo-url"
          name="repoUrl"
          type="url"
          required
          maxLength={2048}
          placeholder="https://github.com/owner/repo"
          spellCheck={false}
          autoComplete="off"
          data-testid="arch-url"
        />
        <label htmlFor="repo-ref">Branch, tag or commit (optional)</label>
        <input
          id="repo-ref"
          name="ref"
          maxLength={200}
          placeholder="The default branch"
          spellCheck={false}
          autoComplete="off"
          data-testid="arch-ref"
        />
        <label htmlFor="repo-credential">Token for a private repository (optional)</label>
        <select id="repo-credential" name="credential" defaultValue="" data-testid="arch-credential">
          <option value="">None: the repository is public</option>
          {tokens.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name} ({t.kind === "gitlab-token" ? "GitLab" : "GitHub"})
            </option>
          ))}
        </select>
        <p className="muted hint">
          For a private repository, add a read-only GitHub or GitLab token in <a href="/credentials">Credentials</a>{" "}
          that lists the repository. Flow reads the file tree and up to {MAX_FILES} manifests (package.json, compose
          files, go.mod, Cargo.toml, pyproject.toml, *.csproj, pom.xml, proxy configs) through the host&apos;s API; it
          never reads source code, and nothing is sent to an AI unless you ask for it on the analysis. {PER_HOUR}{" "}
          analyses an hour.
        </p>
        <PendingSubmit
          label="Analyse"
          pendingLabel="Analysing…"
          hint="Large repositories can take up to a minute."
          pendingHint="Reading the repository and drawing its diagrams; this can take up to a minute."
          testId="arch-submit"
        />
      </form>

      <h2>Analyses</h2>
      {analyses.length ? (
        <div className="table-wrap">
          <table data-testid="arch-list">
            <thead>
              <tr>
                <th scope="col">Repository</th>
                <th scope="col">Branch / commit</th>
                <th scope="col">Components</th>
                <th scope="col">Packages</th>
                <th scope="col">Analysed</th>
              </tr>
            </thead>
            <tbody>
              {analyses.map((a) => (
                <tr key={a.id}>
                  <td>
                    <a href={`/architecture/${a.id}`}>{a.repo}</a>{" "}
                    <span className="status">{a.host === "github" ? "GitHub" : "GitLab"}</span>
                    {a.private ? <span className="status"> private</span> : null}
                  </td>
                  <td>
                    <span className="mono">{a.ref}</span> @{" "}
                    <a className="mono" href={repoPageUrl(a.host, a.repo, a.commit)} rel="noreferrer noopener">
                      {a.commit.slice(0, 8)}
                    </a>
                  </td>
                  <td>{a.components}</td>
                  <td>{a.packages}</td>
                  <td>{at(a.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted" data-testid="arch-none">
          No analyses yet.
        </p>
      )}
    </Shell>
  );
}
