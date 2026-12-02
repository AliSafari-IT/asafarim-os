# Session-store inventory and reset

`session-store.mjs` inspects, and only when separately chosen resets, **one app's** browser sessions in the
auth-runtime Redis store (`os-session-redis`). Dependency-free Node 24. It prints counts only, never key names,
record contents, tokens or identity values. Tests: `session-store.test.mjs` (in `pnpm test:scripts`, real Redis) and
`packages/auth-runtime/test/session-store-tool.test.ts` (against records the runtime writes).

The operating procedure, including when a reset is allowed at all, is in the private docs runbook. **Do not run a
reset from this README alone.**

## Run on the VPS (from the repository folder)

The session Redis is only on the stack's private network, so the tool runs in a throwaway `node` container on that
network. First confirm the network name; with the `asafarim-os` Compose project it is normally `asafarim-os_os_core`:

```bash
docker network ls --format '{{.Name}}' | grep os_core
```

Read-only inventory: two passes; `quiescent` says whether they saw the same keys.

```bash
docker run --rm --network asafarim-os_os_core -v "$PWD/deploy/session-store:/t:ro" node:24-alpine \
  node /t/session-store.mjs inventory --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge
```

Reset plan (a dry run: deletes nothing):

```bash
docker run --rm --network asafarim-os_os_core -v "$PWD/deploy/session-store:/t:ro" node:24-alpine \
  node /t/session-store.mjs reset --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge
```

Execute only within the runbook, with the app drained:

```bash
docker run --rm --network asafarim-os_os_core -v "$PWD/deploy/session-store:/t:ro" node:24-alpine \
  node /t/session-store.mjs reset --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge \
  --execute --confirm central-auth:knowledge
```

## Rules the tool enforces

- `--prefix` must be exactly one of the production prefixes: `central-auth:docs`, `central-auth:flow`,
  `central-auth:knowledge`, `central-auth:core-admin`. Wildcards, spaces and partial prefixes are refused.
- `--redis` must name host, port **and** DB. There is no default target.
- A reset deletes only that prefix's sessions (`s:`), refresh locks (`l:`) and pending sign-in flows (`f:`). Flows go
  too, so an in-flight sign-in cannot create a session after the reset. It keeps logout markers (`m:`), replay guards
  (`j:`), every other prefix and every other DB.
- `--execute` needs `--confirm` with the same prefix, **and** two consecutive full `SCAN` passes that see the identical
  key set. Otherwise it refuses (exit 3) and deletes nothing. `SCAN` is not a snapshot: under writes, counts are
  approximate.
- Deletion runs in batches (`--batch`, default 100; `UNLINK`), stops at the first error and reports the exact count
  deleted. A rerun finishes the job (idempotent). `--max-delete` (default 100 000) caps one run.
- Session classes: `current_piat` (a numeric provider time), `legacy_iat_only` (written by runtime ≤ 0.1.3),
  `piat_invalid` (empty or non-numeric), `no_time`, `malformed`, and `vanished` (expired between scan and read).

Exit codes: 0 ok, 2 usage, 3 refused, 1 error.
