// deploy/lib/disk-space.sh: a deploy checks the server's free space, frees some when it is low, and stops when that is
// not enough. The real functions run here against a stand-in docker and df; the disk gains 1 GB per removed image.
//
//   node --test deploy/disk-space.test.mjs          (needs bash and flock)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";

const deploy = import.meta.dirname;
const REPO = "ghcr.io/alisafari-it/asafarim-os";
const image = (kind, n) => `${REPO}:${kind}-${String(n).repeat(40)}`;

const DOCKER = `#!/usr/bin/env bash
case "$1 $2" in
  "info -f") echo / ;;
  "ps -a") [[ -e "$DIR/ps-fails" ]] && exit 1; cat "$DIR/used" ;;
  "image ls") [[ "$3" == ${REPO} ]] && grep "^$3:" "$DIR/images" ;;
  "image rm") shift 2
    for ref; do
      grep -vxF -- "$ref" "$DIR/images" > "$DIR/next"; mv "$DIR/next" "$DIR/images"
      echo $(( $(cat "$DIR/free") + 1 )) > "$DIR/free"
    done ;;
  "builder prune") ;;
  *) echo "docker $*" >> "$DIR/unexpected"; exit 1 ;;
esac
`;

let dir;
const file = (name) => path.join(dir, name);
const images = () => readFileSync(file("images"), "utf8").trim().split("\n");
const setup = (free, refs, used = []) => {
  writeFileSync(file("free"), `${free}\n`);
  writeFileSync(file("images"), `${refs.join("\n")}\n`);
  writeFileSync(file("used"), `${used.join("\n")}\n`);
};
const run = (body, env = {}) =>
  spawnSync("bash", ["-c", `set -euo pipefail\nsource "${deploy}/lib/disk-space.sh"\n${body}`], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, DIR: dir, PATH: `${dir}:${process.env.PATH}`, DEPLOY_MIN_FREE_GB: "10", ...env },
  });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "disk-space-"));
  writeFileSync(file("docker"), DOCKER, { mode: 0o755 });
  writeFileSync(
    file("df"),
    '#!/usr/bin/env bash\nprintf "H\\nd 0 0 %s 0%% /\\n" "$(($(cat "$DIR/free") * 1048576 + 900000))"\n',
    { mode: 0o755 },
  );
});
afterEach(() => {
  const unexpected = existsSync(file("unexpected")) ? readFileSync(file("unexpected"), "utf8") : "";
  rmSync(dir, { recursive: true, force: true });
  assert.equal(unexpected, "", "only the expected docker commands ran");
});

const docs = [5, 4, 3, 2, 1].map((n) => image("docs", n)); // newest first, as `docker image ls` lists them
const deployAfterCheck = "ensure_deploy_space reclaim_os_space || exit 1; echo deploying";

test("enough space: nothing is removed", () => {
  setup(10, docs);
  const r = run(deployAfterCheck);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /deploying/);
  assert.deepEqual(images(), docs);
});

test("low space: removes old images, keeps the two newest of each kind, then goes on", () => {
  const coreApi = [2, 1].map((n) => image("core-api", n));
  setup(8, [...docs, ...coreApi]);
  const r = run(deployAfterCheck);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /11 GB free after the clean-up[^]*deploying/);
  assert.deepEqual(images(), [docs[0], docs[1], ...coreApi]);
});

test("still low after the clean-up: stops", () => {
  setup(1, docs);
  const r = run(deployAfterCheck);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /only 4 GB free on this server, 10 GB needed/);
  assert.doesNotMatch(r.stdout, /deploying/);
});

test("images a container uses, other stacks' images and hand-made tags stay", () => {
  const others = ["ghcr.io/alisafari-it/asafarim-platform:web-1", "postgres:16-alpine", `${REPO}:docs-mine`];
  setup(1, [...docs, ...others], [docs[4]]);
  run("reclaim_os_space");
  assert.deepEqual(images(), [docs[0], docs[1], docs[4], ...others]);
});

test("when the containers can't be listed, no image is removed", () => {
  setup(1, docs);
  writeFileSync(file("ps-fails"), "");
  run("reclaim_os_space");
  assert.deepEqual(images(), docs);
});

test("a caller without the deploy lock leaves the images alone while a deploy runs", () => {
  setup(1, docs);
  const busy = run("exec 9>.vps-deploy.lock; flock -n 9; reclaim_os_space_unlocked");
  assert.match(busy.stdout, /Another deploy is running/);
  assert.deepEqual(images(), docs);
  run("reclaim_os_space_unlocked");
  assert.deepEqual(images(), [docs[0], docs[1]]);
});

test("DEPLOY_MIN_FREE_GB sets the limit; a bad value, or a disk that can't be read, stops the deploy", () => {
  setup(8, docs);
  assert.equal(run(deployAfterCheck, { DEPLOY_MIN_FREE_GB: "8" }).status, 0);
  assert.equal(run(deployAfterCheck, { DEPLOY_MIN_FREE_GB: "lots" }).status, 1);
  writeFileSync(file("df"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  assert.equal(run(deployAfterCheck).status, 1);
});

test("every deploy script checks space before it fetches, writes or pulls anything", () => {
  for (const [name, later] of [
    ["ci-deploy.sh", ["\n  git fetch"]],
    ["vps-deploy.sh", ["\n  git fetch", "age -d -i", '\n    if ! pull_with_retry "${compose[@]}" pull']],
    ["qa-deploy.sh", ["docker pull", "openssl rand", '"${compose[@]}" pull']],
  ]) {
    const script = readFileSync(path.join(deploy, name), "utf8");
    const check = script.indexOf("\n  ensure_deploy_space ");
    assert.ok(check > 0, name);
    for (const step of later) assert.ok(check < script.indexOf(step), `${name}: before ${step.trim()}`);
  }
  const vps = readFileSync(path.join(deploy, "vps-deploy.sh"), "utf8");
  assert.ok(vps.indexOf("\n  prune_old_os_images") > vps.indexOf("\n  publish_live_site"), "old images go last");
});

test("the clean-up has no command that removes volumes, containers or logs", () => {
  const code = readFileSync(path.join(deploy, "lib/disk-space.sh"), "utf8").replace(/^\s*#.*$/gm, "");
  assert.doesNotMatch(
    code,
    /docker (volume|container|system|rm|compose)\b|--volumes|--force|image prune|journalctl|\brm -/,
  );
});
