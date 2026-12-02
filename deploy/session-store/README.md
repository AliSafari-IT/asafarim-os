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

Read-only inventory: two passes; `stableKeySet` says whether they saw the same key _names_. That is a sanity check
only: values can change and keys can appear while the names stay equal, so it never proves writers have stopped. A
live inventory is never a snapshot.

```bash
docker run --rm --network asafarim-os_os_core -v "$PWD/deploy/session-store:/t:ro" node:24-alpine \
  node /t/session-store.mjs inventory --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge
```

Reset plan (a dry run: deletes nothing):

```bash
docker run --rm --network asafarim-os_os_core -v "$PWD/deploy/session-store:/t:ro" node:24-alpine \
  node /t/session-store.mjs reset --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge
```

Execute only within the runbook. That means inside the operator's critical-section shell that **holds the deploy
lock**, with the app's container **stopped**:

```bash
docker run --rm --network asafarim-os_os_core -v "$PWD/deploy/session-store:/t:ro" \
  -v /var/repos/asafarim-os/.vps-deploy.lock:/deploy.lock node:24-alpine \
  node /t/session-store.mjs reset --redis redis://os-session-redis:6379/0 --prefix central-auth:knowledge \
  --execute --confirm central-auth:knowledge --deploy-lock /deploy.lock --writers-stopped central-auth:knowledge
```

The lock check runs `flock -n` inside the container. Confirm once, during the rehearsal, that the image has `flock`
(`docker run --rm node:24-alpine flock -h`) and that a lock held on the host is seen through the bind mount.

## Rules the tool enforces

- `--prefix` must be exactly one of the production prefixes: `central-auth:docs`, `central-auth:flow`,
  `central-auth:knowledge`, `central-auth:core-admin`. Wildcards, spaces and partial prefixes are refused.
- `--redis` must name host, port **and** DB. There is no default target.
- A reset deletes only that prefix's sessions (`s:`), refresh locks (`l:`) and pending sign-in flows (`f:`). Flows go
  too: with the app stopped, an in-flight sign-in then cannot create a session after the reset. It keeps logout markers (`m:`), replay guards
  (`j:`), every other prefix and every other DB.
- `--execute` needs all of the following. Otherwise it refuses (exit 3) and deletes nothing.
  - `--confirm` with the same prefix;
  - `--writers-stopped` with the same prefix: **your attestation** that the app's container is stopped. The tool cannot
    see containers, so this records your check; it is not automatic proof;
  - `--deploy-lock <path>` naming a lock that is **currently held**, by your critical-section shell. The tool checks it
    with `flock -n` and refuses when the lock is free;
  - two passes with the same key set, as an extra sanity check.
- Deletion runs in batches (`--batch` 1–1000, default 100; `UNLINK`) and stops at the first error.
  - The report gives `acknowledgedDeleted`, the keys Redis confirmed deleting.
  - If the connection fails while a batch is in flight, that batch's outcome is **unknown** (`unknownOutcomeKeys`), and
    the tool exits 4. Re-inventory, with writers still excluded, before retrying. A rerun is idempotent.
- After deleting, the tool re-inventories. Any session, lock or flow key left means a **failed** reset (exit 4), never
  success.
- `--max-delete` caps one run: an integer from 1 to 1 000 000, default 100 000. Malformed, empty, zero, negative,
  fractional and non-finite values are refused before connecting.
- Deleting stored flows stops in-flight sign-ins from completing **only because the app is stopped**: a callback that
  has already consumed its flow can still finish if the app runs. Stopping writers is essential.
- Session classes: `current_piat` (a numeric provider time), `legacy_iat_only` (written by runtime ≤ 0.1.3),
  `piat_invalid` (empty or non-numeric), `no_time`, `malformed`, and `vanished` (expired between scan and read).

Exit codes: 0 ok, 2 usage, 3 refused (preconditions or limits), 4 reset incomplete or outcome unknown, 1 error.
