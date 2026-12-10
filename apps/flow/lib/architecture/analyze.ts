/**
 * Turn a repository's tree and manifests into its architecture (#499). Pure and deterministic: the same
 * files give the same diagrams, nothing is guessed by an AI here.
 *
 *   packages   each manifest is a package (package.json, go.mod, Cargo.toml, pyproject.toml or
 *              requirements.txt, *.csproj, pom.xml); an edge when one depends on another of the repo's.
 *              Its client libraries say which infrastructure it talks to (pg → PostgreSQL, ioredis → Redis)
 *              and its frameworks what it is (Next.js → an entry point, celery → a worker).
 *   system     compose services, when there are any: depends_on, links, and environment values that name
 *              another service (postgres://db:5432, REDIS_HOST=cache); a service built from a package
 *              inherits that package's (and its libraries') infrastructure. Reverse proxies (Caddyfile,
 *              nginx) add edges from the proxy to what it routes to. Without compose: the deployable
 *              packages (and Procfile processes) with their infrastructure.
 *   structure  the folder tree, three levels, with file counts and languages.
 *   startup    the order compose starts services in (depends_on), stage by stage.
 *
 * Anything a file doesn't say is left out rather than invented; the notes say what was cut.
 */
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { requestPaths } from "./behaviour";
import { isIgnored, languageOf, MAX_FILES, type TreeEntry } from "./files";
import type { ArchEdge, ArchNode, Architecture, ComponentKind, EdgeVia, Environment, Graph, TreeDir } from "./types";

export interface AnalyzeInput {
  /** The repository's name, for the tree's root. */
  name: string;
  tree: readonly TreeEntry[];
  files: ReadonlyMap<string, string>;
  treeTruncated?: boolean;
  skippedFiles?: number;
}

/** The most nodes a diagram keeps (the most connected ones). */
export const MAX_SYSTEM_NODES = 150;
export const MAX_PACKAGE_NODES = 200;
const TREE_DEPTH = 3;
const TREE_WIDTH = 30;

// ---------------------------------------------------------------------------------------------------
// Infrastructure: what a client library or an image says a component talks to.

interface Tech {
  name: string;
  kind: ComponentKind;
  /** The protocol label on an edge to it. */
  label: string;
}

const TECHS: Record<string, Tech> = {
  postgres: { name: "PostgreSQL", kind: "data", label: "postgres" },
  mysql: { name: "MySQL", kind: "data", label: "mysql" },
  sqlserver: { name: "SQL Server", kind: "data", label: "tds" },
  mongodb: { name: "MongoDB", kind: "data", label: "mongodb" },
  redis: { name: "Redis", kind: "data", label: "redis" },
  memcached: { name: "Memcached", kind: "data", label: "memcached" },
  elasticsearch: { name: "Elasticsearch", kind: "data", label: "http" },
  clickhouse: { name: "ClickHouse", kind: "data", label: "clickhouse" },
  s3: { name: "Object storage (S3)", kind: "data", label: "s3" },
  kafka: { name: "Kafka", kind: "messaging", label: "kafka" },
  rabbitmq: { name: "RabbitMQ", kind: "messaging", label: "amqp" },
  nats: { name: "NATS", kind: "messaging", label: "nats" },
  sqs: { name: "AWS SQS", kind: "messaging", label: "sqs" },
  smtp: { name: "Email (SMTP)", kind: "external", label: "smtp" },
  stripe: { name: "Stripe", kind: "external", label: "https" },
  ai: { name: "AI provider", kind: "external", label: "https" },
};

type Ecosystem = "node" | "go" | "rust" | "python" | "dotnet" | "java";

const ECOSYSTEM_LABEL: Record<Ecosystem, string> = {
  node: "Node.js",
  go: "Go",
  rust: "Rust",
  python: "Python",
  dotnet: ".NET",
  java: "Java",
};

/** [pattern on a dependency's name, tech key], per ecosystem. */
const CLIENTS: Record<Ecosystem, [RegExp, string][]> = {
  node: [
    [/^(?:pg|postgres|pg-promise|@neondatabase\/serverless|@vercel\/postgres)$/, "postgres"],
    [/^mysql2?$/, "mysql"],
    [/^(?:mssql|tedious)$/, "sqlserver"],
    [/^(?:mongodb|mongoose)$/, "mongodb"],
    [/^(?:ioredis|redis|@upstash\/redis|bullmq|bull|@redis\/client)$/, "redis"],
    [/^kafkajs$/, "kafka"],
    [/^(?:amqplib|amqp-connection-manager)$/, "rabbitmq"],
    [/^(?:nats|@nats-io\/transport-node)$/, "nats"],
    [/^@elastic\/elasticsearch$/, "elasticsearch"],
    [/^(?:@aws-sdk\/client-s3|minio)$/, "s3"],
    [/^@aws-sdk\/client-sqs$/, "sqs"],
    [/^nodemailer$/, "smtp"],
    [/^stripe$/, "stripe"],
    [/^(?:@anthropic-ai\/sdk|openai)$/, "ai"],
  ],
  go: [
    [/^github\.com\/(?:jackc\/pgx|lib\/pq)/, "postgres"],
    [/^github\.com\/go-sql-driver\/mysql/, "mysql"],
    [/^go\.mongodb\.org\/mongo-driver/, "mongodb"],
    [/^github\.com\/(?:redis\/go-redis|go-redis\/redis|gomodule\/redigo)/, "redis"],
    [/^github\.com\/(?:segmentio\/kafka-go|IBM\/sarama|Shopify\/sarama|confluentinc\/confluent-kafka-go)/, "kafka"],
    [/^github\.com\/(?:rabbitmq\/amqp091-go|streadway\/amqp)/, "rabbitmq"],
    [/^github\.com\/nats-io\/nats\.go/, "nats"],
    [/^github\.com\/minio\/minio-go/, "s3"],
  ],
  rust: [
    [/^(?:tokio-postgres|postgres|deadpool-postgres)$/, "postgres"],
    [/^(?:mysql|mysql_async)$/, "mysql"],
    [/^mongodb$/, "mongodb"],
    [/^(?:redis|deadpool-redis|fred)$/, "redis"],
    [/^rdkafka$/, "kafka"],
    [/^lapin$/, "rabbitmq"],
    [/^async-nats$/, "nats"],
    [/^lettre$/, "smtp"],
  ],
  python: [
    [/^(?:psycopg|psycopg2|psycopg2-binary|asyncpg|pg8000)$/, "postgres"],
    [/^(?:pymysql|mysqlclient|aiomysql)$/, "mysql"],
    [/^(?:pymongo|motor|mongoengine)$/, "mongodb"],
    [/^(?:redis|aioredis|rq)$/, "redis"],
    [/^(?:kafka-python|confluent-kafka|aiokafka)$/, "kafka"],
    [/^(?:pika|aio-pika|kombu)$/, "rabbitmq"],
    [/^nats-py$/, "nats"],
    [/^elasticsearch$/, "elasticsearch"],
    [/^(?:boto3|minio)$/, "s3"],
    [/^stripe$/, "stripe"],
    [/^(?:anthropic|openai)$/, "ai"],
  ],
  dotnet: [
    [/^Npgsql/i, "postgres"],
    [/^(?:MySql\.Data|MySqlConnector|Pomelo\.EntityFrameworkCore\.MySql)/i, "mysql"],
    [/^(?:Microsoft\.EntityFrameworkCore\.SqlServer|Microsoft\.Data\.SqlClient|System\.Data\.SqlClient)/i, "sqlserver"],
    [/^MongoDB\.Driver/i, "mongodb"],
    [/^(?:StackExchange\.Redis|Microsoft\.Extensions\.Caching\.StackExchangeRedis)/i, "redis"],
    [/^(?:RabbitMQ\.Client|MassTransit\.RabbitMQ)/i, "rabbitmq"],
    [/^Confluent\.Kafka/i, "kafka"],
    [/^NATS(?:\.[\w.]+)?$/i, "nats"],
    [/^(?:MailKit|FluentEmail)/i, "smtp"],
    [/^Stripe\.net$/i, "stripe"],
  ],
  java: [
    [/^postgresql$/, "postgres"],
    [/^mysql-connector-(?:java|j)$/, "mysql"],
    [/^mssql-jdbc$/, "sqlserver"],
    [/^spring-boot-starter-data-mongodb|^mongodb-driver/, "mongodb"],
    [/^(?:spring-boot-starter-data-redis|jedis|lettuce-core|redisson)$/, "redis"],
    [/^(?:spring-kafka|kafka-clients)$/, "kafka"],
    [/^(?:spring-boot-starter-amqp|amqp-client)$/, "rabbitmq"],
    [/^spring-boot-starter-mail$/, "smtp"],
  ],
};

type Role = "frontend" | "server" | "worker";

/** [pattern, label, role], per ecosystem: what a package is. */
const FRAMEWORKS: Record<Ecosystem, [RegExp, string, Role][]> = {
  node: [
    [/^next$/, "Next.js", "frontend"],
    [/^nuxt$/, "Nuxt", "frontend"],
    [/^@sveltejs\/kit$/, "SvelteKit", "frontend"],
    [/^@remix-run\/(?:node|react)$/, "Remix", "frontend"],
    [/^astro$/, "Astro", "frontend"],
    [/^@angular\/core$/, "Angular", "frontend"],
    [/^vue$/, "Vue", "frontend"],
    [/^react-dom$/, "React", "frontend"],
    [/^@nestjs\/core$/, "NestJS", "server"],
    [/^express$/, "Express", "server"],
    [/^fastify$/, "Fastify", "server"],
    [/^hono$/, "Hono", "server"],
    [/^koa$/, "Koa", "server"],
    [/^@hapi\/hapi$/, "hapi", "server"],
    [/^(?:bullmq|bull|agenda|node-cron)$/, "jobs", "worker"],
  ],
  go: [
    [/^github\.com\/gin-gonic\/gin/, "Gin", "server"],
    [/^github\.com\/labstack\/echo/, "Echo", "server"],
    [/^github\.com\/gofiber\/fiber/, "Fiber", "server"],
    [/^github\.com\/go-chi\/chi/, "chi", "server"],
    [/^github\.com\/gorilla\/mux/, "gorilla/mux", "server"],
    [/^google\.golang\.org\/grpc$/, "gRPC", "server"],
  ],
  rust: [
    [/^axum$/, "axum", "server"],
    [/^actix-web$/, "Actix Web", "server"],
    [/^rocket$/, "Rocket", "server"],
    [/^warp$/, "warp", "server"],
    [/^(?:leptos|yew|dioxus)$/, "Rust UI", "frontend"],
  ],
  python: [
    [/^django$/, "Django", "server"],
    [/^fastapi$/, "FastAPI", "server"],
    [/^flask$/, "Flask", "server"],
    [/^starlette$/, "Starlette", "server"],
    [/^streamlit$/, "Streamlit", "frontend"],
    [/^(?:celery|rq|dramatiq|huey)$/, "background jobs", "worker"],
  ],
  dotnet: [],
  java: [
    [/^spring-boot-starter-(?:web|webflux)$/, "Spring Boot", "server"],
    [/^quarkus-resteasy/, "Quarkus", "server"],
    [/^micronaut-http-server/, "Micronaut", "server"],
  ],
};

/** An image's infrastructure, from its name (postgres:16, bitnami/redis, docker.io/library/nats). */
function imageTech(image: string): string | undefined {
  const name = image.toLowerCase().replace(/[:@].*$/, "");
  const last = name.slice(name.lastIndexOf("/") + 1);
  const table: [RegExp, string][] = [
    [/^(?:postgres|postgis|timescaledb|pgvector|supabase-postgres)/, "postgres"],
    [/^(?:mysql|mariadb|percona)/, "mysql"],
    [/^(?:mssql|sqlserver|mssql-server)/, "sqlserver"],
    [/^mongo/, "mongodb"],
    [/^(?:redis|valkey|keydb|dragonfly)/, "redis"],
    [/^memcached/, "memcached"],
    [/^(?:elasticsearch|opensearch)/, "elasticsearch"],
    [/^clickhouse/, "clickhouse"],
    [/^minio/, "s3"],
    [/^(?:kafka|cp-kafka|redpanda)/, "kafka"],
    [/^rabbitmq/, "rabbitmq"],
    [/^nats/, "nats"],
    [/^(?:mailpit|mailhog|maildev)/, "smtp"],
  ];
  return table.find(([re]) => re.test(last))?.[1];
}

const PROXY_IMAGE = /^(?:caddy|nginx|traefik|haproxy|envoy|kong|openresty)/;
const isProxyImage = (image: string) =>
  PROXY_IMAGE.test(
    image
      .toLowerCase()
      .replace(/[:@].*$/, "")
      .replace(/^.*\//, ""),
  );
const WORKER_NAME = /(?:^|[-_.])(?:worker|workers|consumer|scheduler|cron|jobs?|queue|beat)(?:$|[-_.])/i;

// ---------------------------------------------------------------------------------------------------
// Packages.

interface Pkg {
  id: string;
  name: string;
  /** The folder it lives in ("" for the root). */
  dir: string;
  file: string;
  ecosystem: Ecosystem;
  /** Every dependency's name, as written. */
  deps: string[];
  /** Ids of the repository's own packages it depends on. */
  internal: string[];
  techs: Set<string>;
  frameworks: string[];
  roles: Set<Role>;
  deployable: boolean;
  /** Names it's also known by (go module path, csproj file name, normalised python name). */
  aliases: string[];
}

const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const topOf = (dir: string) => (dir ? dir.split("/")[0]! : "root");
const pyName = (n: string) => n.toLowerCase().replace(/[-_.]+/g, "-");

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function newPkg(file: string, ecosystem: Ecosystem, name: string, deps: string[]): Pkg {
  return {
    id: `pkg:${ecosystem}:${dirOf(file) || "."}:${name}`,
    name,
    dir: dirOf(file),
    file,
    ecosystem,
    deps: [...new Set(deps)],
    internal: [],
    techs: new Set(),
    frameworks: [],
    roles: new Set(),
    deployable: false,
    aliases: [],
  };
}

function nodePackage(file: string, text: string): Pkg | undefined {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(j)) return undefined;
  const deps = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((k) =>
    isRecord(j[k]) ? Object.keys(j[k]) : [],
  );
  const name = typeof j.name === "string" && j.name ? j.name : baseOf(dirOf(file)) || "root";
  const p = newPkg(file, "node", name, deps);
  const scripts = isRecord(j.scripts) ? j.scripts : {};
  // A workspace root lists its packages; it isn't one of the system's components itself.
  const workspaceRoot = Array.isArray(j.workspaces) || isRecord(j.workspaces);
  p.deployable = !workspaceRoot && (typeof scripts.start === "string" || typeof scripts.serve === "string");
  if (workspaceRoot) p.aliases.push("__workspace_root__");
  // Runtime dependencies say what it talks to; only `dependencies` say what it is (a UI library lists
  // react-dom as a peer or dev dependency, an app as a dependency).
  const own = isRecord(j.dependencies) ? Object.keys(j.dependencies) : [];
  const peers = isRecord(j.peerDependencies) ? Object.keys(j.peerDependencies) : [];
  for (const d of own) classifyDep(p, d);
  for (const d of peers) classifyDep(p, d, { clients: true, frameworks: false });
  return p;
}

function classifyDep(p: Pkg, dep: string, what = { clients: true, frameworks: true }): void {
  if (what.clients) for (const [re, key] of CLIENTS[p.ecosystem]) if (re.test(dep)) p.techs.add(key);
  if (!what.frameworks) return;
  for (const [re, label, role] of FRAMEWORKS[p.ecosystem]) {
    if (!re.test(dep)) continue;
    if (!p.frameworks.includes(label)) p.frameworks.push(label);
    p.roles.add(role);
  }
}

function goPackage(file: string, text: string): Pkg | undefined {
  const module = /^module\s+(\S+)/m.exec(text)?.[1];
  if (!module) return undefined;
  const deps: string[] = [];
  for (const m of text.matchAll(/^require\s*\(([\s\S]*?)^\)/gm))
    for (const line of m[1]!.split("\n")) {
      const d = line.trim().split(/\s+/)[0];
      if (d && !d.startsWith("//")) deps.push(d);
    }
  for (const m of text.matchAll(/^require\s+([^\s(]+)\s/gm)) deps.push(m[1]!);
  const p = newPkg(file, "go", baseOf(module), deps);
  p.aliases.push(module);
  for (const m of text.matchAll(/^\s*(?:replace\s+)?(\S+)(?:\s+\S+)?\s+=>\s+(\.{1,2}\/\S*)/gm))
    p.aliases.push(`replace:${m[1]}=>${path.posix.normalize(path.posix.join(p.dir, m[2]!))}`);
  for (const d of deps) classifyDep(p, d);
  // A Go module with a main package can't be told from go.mod; cmd/ is the convention.
  return p;
}

/** The [section] → lines of a TOML file, enough for names and dependency keys. */
function tomlSections(text: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current = "";
  out.set(current, []);
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    const h = /^\[\[?([^\]]+)\]\]?$/.exec(line);
    if (h) {
      current = h[1]!.trim();
      if (!out.has(current)) out.set(current, []);
      continue;
    }
    out.get(current)!.push(line);
  }
  return out;
}

const tomlString = (lines: readonly string[] | undefined, key: string) =>
  lines?.map((l) => new RegExp(`^${key}\\s*=\\s*["']([^"']+)["']`).exec(l)?.[1]).find(Boolean);
const tomlKeys = (lines: readonly string[] | undefined) =>
  (lines ?? []).map((l) => /^([A-Za-z0-9_.-]+)\s*=/.exec(l)?.[1]).filter((k): k is string => !!k);

function cargoPackage(file: string, text: string): Pkg | undefined {
  const s = tomlSections(text);
  const name = tomlString(s.get("package"), "name");
  if (!name) return undefined; // a workspace root
  const deps = [...s.keys()]
    .filter((k) => /^(?:target\..+\.)?(?:dev-|build-)?dependencies$/.test(k))
    .flatMap((k) => tomlKeys(s.get(k)));
  for (const k of s.keys()) {
    const m = /^(?:dev-|build-)?dependencies\.([A-Za-z0-9_-]+)$/.exec(k);
    if (m) deps.push(m[1]!);
  }
  const p = newPkg(file, "rust", name, deps);
  p.deployable = s.has("bin") || s.has("[bin]");
  for (const d of deps) classifyDep(p, d);
  return p;
}

const pyDepName = (spec: string) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)?.[1];

function pythonPackage(file: string, text: string, requirements: string[]): Pkg | undefined {
  const s = tomlSections(text);
  const name = tomlString(s.get("project"), "name") ?? tomlString(s.get("tool.poetry"), "name");
  if (!name) return undefined;
  const deps = [...requirements];
  const m = /^dependencies\s*=\s*\[([\s\S]*?)\]/m.exec(text);
  if (m) for (const q of m[1]!.matchAll(/["']([^"']+)["']/g)) deps.push(pyDepName(q[1]!) ?? "");
  deps.push(...tomlKeys(s.get("tool.poetry.dependencies")).filter((k) => k !== "python"));
  const p = newPkg(file, "python", name, deps.filter(Boolean));
  p.aliases.push(pyName(name));
  for (const d of p.deps) classifyDep(p, pyName(d));
  return p;
}

function requirementsOf(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("-"))
    .map((l) => pyDepName(l) ?? "")
    .filter(Boolean);
}

function dotnetPackage(file: string, text: string): Pkg {
  const name = baseOf(file).replace(/\.[cf]sproj$/i, "");
  const refs = [...text.matchAll(/<ProjectReference\s+Include="([^"]+)"/gi)].map((m) =>
    baseOf(m[1]!.replace(/\\/g, "/")).replace(/\.[cf]sproj$/i, ""),
  );
  const packages = [...text.matchAll(/<PackageReference\s+Include="([^"]+)"/gi)].map((m) => m[1]!);
  const p = newPkg(file, "dotnet", name, [...refs, ...packages]);
  const sdk = /<Project\s+Sdk="([^"]+)"/i.exec(text)?.[1] ?? "";
  if (/\.Web$/i.test(sdk)) {
    p.frameworks.push("ASP.NET Core");
    p.roles.add("server");
  }
  if (/\.Worker$/i.test(sdk)) {
    p.frameworks.push(".NET worker");
    p.roles.add("worker");
  }
  if (
    /\.BlazorWebAssembly$/i.test(sdk) ||
    packages.some((d) => /^Microsoft\.AspNetCore\.Components\.WebAssembly$/i.test(d))
  ) {
    p.frameworks.push("Blazor");
    p.roles.add("frontend");
  }
  p.deployable = /<OutputType>\s*(?:Win)?Exe\s*<\/OutputType>/i.test(text);
  for (const d of packages) classifyDep(p, d);
  return p;
}

function javaPackage(file: string, text: string): Pkg | undefined {
  const own = text
    .replace(/<parent>[\s\S]*?<\/parent>/g, "")
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, "")
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, "")
    .replace(/<build>[\s\S]*?<\/build>/g, "")
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, "");
  const name = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(own)?.[1];
  if (!name) return undefined;
  const deps = [...text.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)]
    .map((m) => /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(m[1]!)?.[1])
    .filter((d): d is string => !!d);
  const p = newPkg(file, "java", name, deps);
  p.deployable = /<packaging>\s*(?:jar|war)\s*<\/packaging>/.test(text) && /spring-boot-maven-plugin/.test(text);
  for (const d of deps) classifyDep(p, d);
  return p;
}

function readPackages(files: ReadonlyMap<string, string>): Pkg[] {
  const pkgs: Pkg[] = [];
  const requirements = new Map<string, string[]>();
  for (const [file, text] of files)
    if (baseOf(file).toLowerCase() === "requirements.txt") requirements.set(dirOf(file), requirementsOf(text));
  const pythonDirs = new Set<string>();
  for (const [file, text] of files) {
    const base = baseOf(file).toLowerCase();
    let p: Pkg | undefined;
    if (base === "package.json") p = nodePackage(file, text);
    else if (base === "go.mod") p = goPackage(file, text);
    else if (base === "cargo.toml") p = cargoPackage(file, text);
    else if (base === "pyproject.toml") {
      p = pythonPackage(file, text, requirements.get(dirOf(file)) ?? []);
      if (p) pythonDirs.add(p.dir);
    } else if (base.endsWith(".csproj") || base.endsWith(".fsproj")) p = dotnetPackage(file, text);
    else if (base === "pom.xml") p = javaPackage(file, text);
    if (p) pkgs.push(p);
  }
  // A requirements.txt without a pyproject next to it is a Python package named after its folder.
  for (const [dir, deps] of requirements) {
    if (pythonDirs.has(dir)) continue;
    const p = newPkg(dir ? `${dir}/requirements.txt` : "requirements.txt", "python", baseOf(dir) || "app", deps);
    p.aliases.push(pyName(p.name));
    for (const d of deps) classifyDep(p, pyName(d));
    pkgs.push(p);
  }
  // The same name twice (copies in examples): keep ids unique.
  const seen = new Set<string>();
  for (const p of pkgs) {
    while (seen.has(p.id)) p.id += "'";
    seen.add(p.id);
  }
  return pkgs;
}

/** Which of the repository's packages each package depends on, and the infrastructure it reaches through them. */
function linkPackages(pkgs: Pkg[], tree: readonly TreeEntry[]): void {
  const byName = new Map<string, Pkg>();
  for (const p of pkgs) {
    if (p.aliases.includes("__workspace_root__")) continue;
    byName.set(`${p.ecosystem}:${p.ecosystem === "python" ? pyName(p.name) : p.name}`, p);
    for (const a of p.aliases) byName.set(`${p.ecosystem}:${a}`, p);
  }
  const goByDir = new Map(pkgs.filter((p) => p.ecosystem === "go").map((p) => [p.dir, p]));
  for (const p of pkgs) {
    const internal = new Set<string>();
    for (const d of p.deps) {
      const key = `${p.ecosystem}:${p.ecosystem === "python" ? pyName(d) : d}`;
      const target = byName.get(key);
      if (target && target !== p) internal.add(target.id);
    }
    // Go: a `replace module => ./dir` points at another module of the repository.
    for (const a of p.aliases) {
      const m = /^replace:(.+)=>(.*)$/.exec(a);
      const target = m ? goByDir.get(m[2] === "." ? "" : m[2]!) : undefined;
      if (target && target !== p && p.deps.includes(m![1]!)) internal.add(target.id);
    }
    p.internal = [...internal];
  }
  // Deployable: a framework that serves or runs, a Dockerfile next to it, or a folder that says so.
  const dockerDirs = new Set(
    tree.filter((e) => e.type === "blob" && /^dockerfile/i.test(baseOf(e.path))).map((e) => dirOf(e.path)),
  );
  for (const p of pkgs) {
    if (p.aliases.includes("__workspace_root__")) continue;
    if (p.roles.size || dockerDirs.has(p.dir)) p.deployable = true;
    if (/^(?:apps|services|cmd|servers?|workers?)\//.test(p.dir) && p.ecosystem !== "dotnet") p.deployable = true;
    if (p.ecosystem === "go" && tree.some((e) => e.path.startsWith(p.dir ? `${p.dir}/cmd/` : "cmd/")))
      p.deployable = true;
    if (p.ecosystem === "rust" && tree.some((e) => e.path === (p.dir ? `${p.dir}/src/main.rs` : "src/main.rs")))
      p.deployable = true;
  }
}

/** The infrastructure a package reaches, its own and through the repository's packages it uses. */
function reachTechs(pkgs: readonly Pkg[]): Map<string, Set<string>> {
  const byId = new Map(pkgs.map((p) => [p.id, p]));
  const memo = new Map<string, Set<string>>();
  const visit = (p: Pkg, stack: Set<string>): Set<string> => {
    const done = memo.get(p.id);
    if (done) return done;
    const out = new Set(p.techs);
    stack.add(p.id);
    for (const id of p.internal) {
      const q = byId.get(id);
      if (q && !stack.has(id)) for (const t of visit(q, stack)) out.add(t);
    }
    stack.delete(p.id);
    memo.set(p.id, out);
    return out;
  };
  for (const p of pkgs) visit(p, new Set());
  return memo;
}

function pkgKind(p: Pkg): ComponentKind {
  // An app people open (a frontend, server-rendered or not) is where requests come in.
  if (p.roles.has("frontend")) return "edge";
  if (p.roles.has("worker") && !p.roles.has("server")) return "worker";
  if (p.roles.has("server") || p.deployable) return "service";
  return "library";
}

function pkgDescription(p: Pkg): string {
  const what = p.frameworks.filter((f) => f !== "jobs" && f !== "background jobs")[0] ?? ECOSYSTEM_LABEL[p.ecosystem];
  const kind = pkgKind(p);
  const noun = kind === "edge" ? "app" : kind === "worker" ? "worker" : kind === "service" ? "service" : "library";
  return `${what} ${noun} in ${p.dir || "the repository root"}.`;
}

function techLabels(p: Pkg): string[] {
  const labels = [...p.frameworks.filter((f) => f !== "jobs" && f !== "background jobs")];
  if (!labels.length) labels.push(ECOSYSTEM_LABEL[p.ecosystem]);
  return labels.slice(0, 4);
}

// ---------------------------------------------------------------------------------------------------
// Compose.

interface Service {
  name: string;
  file: string;
  image?: string;
  /** Folders it is built from: the build context and the Dockerfile's folder, repository-relative. */
  buildDirs: string[];
  dependsOn: { name: string; condition?: string }[];
  links: string[];
  env: [string, string][];
  ports: string[];
  aliases: string[];
  command: string;
  /** Compose profiles: an optional service, started only when asked for. */
  profiles: string[];
}

const COMPOSE_FILE = /^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i;

/**
 * The repository's compose environments: each compose file is one, and an override file
 * (docker-compose.override.yml, compose.override.yaml, compose.prod.override.yml) joins the file it
 * overrides. Compose files for tests and examples aren't environments (isAsideCompose).
 */
export function composeEnvironments(paths: Iterable<string>): { name: string; files: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const f of paths) {
    if (!COMPOSE_FILE.test(baseOf(f)) || isAsideCompose(f)) continue;
    const key = f.replace(/\.override(?=\.ya?ml$)/i, "").replace(/\.yaml$/i, ".yml");
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.values()].map((files) => {
    files.sort((a, b) => Number(/\.override\./i.test(a)) - Number(/\.override\./i.test(b)) || a.localeCompare(b));
    return { name: files[0]!, files };
  });
}

/** A compose file for tests, CI or an example describes another system: left out of the diagram. */
export function isAsideCompose(file: string): boolean {
  return (
    /(?:^|\/)(?:tests?|e2e|examples?|samples?|fixtures?|ci)\//i.test(file) ||
    /(?:^|[.-])(?:test|tests|e2e|ci)(?:[.-]|$)/i.test(baseOf(file).replace(/\.ya?ml$/i, ""))
  );
}

const asStrings = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.filter((x): x is string | number => typeof x === "string" || typeof x === "number").map(String)
    : [];

function readCompose(file: string, text: string): Service[] {
  let doc: unknown;
  try {
    doc = parseYaml(text, { maxAliasCount: 50, prettyErrors: false });
  } catch {
    return [];
  }
  if (!isRecord(doc) || !isRecord(doc.services)) return [];
  const dir = dirOf(file);
  const out: Service[] = [];
  for (const [name, raw] of Object.entries(doc.services)) {
    if (!isRecord(raw) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name)) continue;
    const buildDirs: string[] = [];
    const build = raw.build;
    const context =
      typeof build === "string"
        ? build
        : isRecord(build) && typeof build.context === "string"
          ? build.context
          : undefined;
    if (context !== undefined && !/^[a-z]+:\/\//i.test(context)) {
      const ctx = path.posix
        .normalize(path.posix.join(dir, context))
        .replace(/^\.\/?$/, "")
        .replace(/\/$/, "");
      if (!ctx.startsWith("..")) {
        const dockerfile = isRecord(build) && typeof build.dockerfile === "string" ? build.dockerfile : undefined;
        if (dockerfile) {
          const df = dirOf(path.posix.normalize(path.posix.join(ctx, dockerfile)));
          if (!df.startsWith("..")) buildDirs.push(df === "." ? "" : df);
        }
        buildDirs.push(ctx === "." ? "" : ctx);
      }
    }
    const dependsOn = Array.isArray(raw.depends_on)
      ? asStrings(raw.depends_on).map((n) => ({ name: n }))
      : isRecord(raw.depends_on)
        ? Object.entries(raw.depends_on).map(([n, v]) => ({
            name: n,
            ...(isRecord(v) && typeof v.condition === "string" ? { condition: v.condition } : {}),
          }))
        : [];
    const env: [string, string][] = Array.isArray(raw.environment)
      ? asStrings(raw.environment).map((e) => {
          const i = e.indexOf("=");
          return (i === -1 ? [e, ""] : [e.slice(0, i), e.slice(i + 1)]) as [string, string];
        })
      : isRecord(raw.environment)
        ? Object.entries(raw.environment).map(
            ([k, v]) => [k, v === null || v === undefined ? "" : String(v)] as [string, string],
          )
        : [];
    const aliases = [name];
    if (typeof raw.container_name === "string") aliases.push(raw.container_name);
    if (typeof raw.hostname === "string") aliases.push(raw.hostname);
    if (isRecord(raw.networks))
      for (const n of Object.values(raw.networks)) if (isRecord(n)) aliases.push(...asStrings(n.aliases));
    const command = Array.isArray(raw.command)
      ? asStrings(raw.command).join(" ")
      : typeof raw.command === "string"
        ? raw.command
        : "";
    out.push({
      name,
      file,
      ...(typeof raw.image === "string" ? { image: raw.image } : {}),
      buildDirs,
      dependsOn,
      links: asStrings(raw.links).map((l) => l.split(":")[0]!),
      env,
      ports: Array.isArray(raw.ports)
        ? raw.ports.map((p) => (isRecord(p) ? String(p.published ?? p.target ?? "") : String(p))).filter(Boolean)
        : [],
      aliases: aliases.map((a) => a.toLowerCase()),
      command,
      profiles: asStrings(raw.profiles),
    });
  }
  return out;
}

/** `${VAR:-default}` → default, `${VAR}` → "" (compose interpolation, so the default host counts). */
const interpolate = (v: string) => v.replace(/\$\{[A-Za-z0-9_]+:?-([^}]*)\}/g, "$1").replace(/\$\{[^}]*\}/g, "");

/** The hosts an environment value names, with the scheme when it is a URL. */
export function hostsInEnv(key: string, value: string): { host: string; scheme?: string }[] {
  const v = interpolate(value);
  const out: { host: string; scheme?: string }[] = [];
  for (const m of v.matchAll(/([a-z][a-z0-9+.-]*):\/\/(?:[^@/\s]*@)?([A-Za-z0-9_.-]+)/gi))
    out.push({ host: m[2]!.toLowerCase(), scheme: m[1]!.toLowerCase().replace(/\+.*$/, "") });
  if (!out.length && /(?:^|_)(?:HOST|HOSTNAME|SERVER|ADDR|ADDRESS|ENDPOINT|BROKERS?|URL)$/i.test(key)) {
    for (const part of v.split(",")) {
      const m = /^\s*([A-Za-z0-9_.-]+)(?::\d+)?\s*$/.exec(part);
      if (m) out.push({ host: m[1]!.toLowerCase() });
    }
  }
  return out;
}

const SCHEME_LABEL: Record<string, string> = {
  postgresql: "postgres",
  postgres: "postgres",
  mysql: "mysql",
  mongodb: "mongodb",
  redis: "redis",
  rediss: "redis",
  amqp: "amqp",
  amqps: "amqp",
  nats: "nats",
  kafka: "kafka",
  http: "http",
  https: "https",
  grpc: "grpc",
  smtp: "smtp",
  ws: "ws",
  wss: "ws",
};

// ---------------------------------------------------------------------------------------------------
// Reverse proxies.

/** The upstream hosts a Caddyfile or nginx config routes to. */
export function proxyTargets(role: "caddy" | "nginx", text: string): string[] {
  const hosts = new Set<string>();
  const hostOf = (t: string) => /^(?:https?:\/\/|h2c:\/\/)?([A-Za-z0-9_.-]+)(?::\d+)?\/?/.exec(t)?.[1]?.toLowerCase();
  if (role === "caddy") {
    for (const m of text.matchAll(/^\s*reverse_proxy\s+([^{\n]+)/gm))
      for (const t of m[1]!.trim().split(/\s+/)) {
        if (t.startsWith("@") || t.startsWith("/") || t === "*") continue;
        const h = hostOf(t);
        if (h) hosts.add(h);
      }
  } else {
    const upstreams = new Map<string, string[]>();
    for (const m of text.matchAll(/upstream\s+([A-Za-z0-9_.-]+)\s*\{([^}]*)\}/g))
      upstreams.set(
        m[1]!.toLowerCase(),
        [...m[2]!.matchAll(/server\s+([^\s;]+)/g)].map((s) => hostOf(s[1]!)).filter((h): h is string => !!h),
      );
    for (const m of text.matchAll(/proxy_pass\s+([^\s;]+)/g)) {
      const h = hostOf(m[1]!);
      if (!h) continue;
      for (const u of upstreams.get(h) ?? [h]) hosts.add(u);
    }
  }
  for (const local of ["localhost", "127.0.0.1", "0.0.0.0", "host.docker.internal"]) hosts.delete(local);
  return [...hosts];
}

// ---------------------------------------------------------------------------------------------------
// Graph building.

class GraphBuilder {
  readonly nodes = new Map<string, ArchNode>();
  private readonly edges = new Map<string, ArchEdge>();

  node(n: ArchNode): ArchNode {
    const have = this.nodes.get(n.id);
    if (!have) {
      this.nodes.set(n.id, { ...n, tech: [...new Set(n.tech)], sources: [...new Set(n.sources)] });
      return this.nodes.get(n.id)!;
    }
    have.tech = [...new Set([...have.tech, ...n.tech])];
    have.sources = [...new Set([...have.sources, ...n.sources])];
    return have;
  }

  edge(from: string, to: string, via: EdgeVia, label?: string): void {
    if (from === to || !this.nodes.has(from) || !this.nodes.has(to)) return;
    const key = `${from}→${to}`;
    const have = this.edges.get(key);
    // The strongest evidence wins the label: depends_on and env say more than a client library.
    if (have && (have.label || !label)) return;
    this.edges.set(key, { from, to, via: have?.via ?? via, ...(label ? { label } : {}) });
  }

  build(max: number): { graph: Graph; dropped: number } {
    let nodes = [...this.nodes.values()];
    let edges = [...this.edges.values()];
    let dropped = 0;
    if (nodes.length > max) {
      const degree = new Map<string, number>();
      for (const e of edges) {
        degree.set(e.from, (degree.get(e.from) ?? 0) + 1);
        degree.set(e.to, (degree.get(e.to) ?? 0) + 1);
      }
      const keep = new Set(
        [...nodes]
          .sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.id.localeCompare(b.id))
          .slice(0, max)
          .map((n) => n.id),
      );
      dropped = nodes.length - keep.size;
      nodes = nodes.filter((n) => keep.has(n.id));
      edges = edges.filter((e) => keep.has(e.from) && keep.has(e.to));
    }
    nodes.sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name));
    edges.sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
    return { graph: { nodes, edges }, dropped };
  }
}

/** Which package a compose service is built from (its build folders), or undefined. */
function packageOf(s: Service, pkgs: readonly Pkg[]): Pkg | undefined {
  const usable = pkgs.filter((p) => !p.aliases.includes("__workspace_root__"));
  for (const dir of s.buildDirs) {
    const exact = usable.find((p) => p.dir === dir);
    if (exact) return exact;
  }
  for (const dir of s.buildDirs) {
    const inside = usable
      .filter((p) => p.dir && dir.startsWith(`${p.dir}/`))
      .sort((a, b) => b.dir.length - a.dir.length)[0];
    if (inside) return inside;
  }
  // Run from an image built elsewhere: named after a package's folder or name in the image's name
  // (ghcr.io/org/web:tag), its tag (ghcr.io/org/monorepo:web-<sha>) or the service's name (os-web).
  if (s.buildDirs.length) return undefined;
  const names = new Set<string>();
  if (s.image) {
    const image = s.image.toLowerCase().replace(/\$\{[^}]*\}/g, "");
    names.add(image.replace(/[:@].*$/, "").replace(/^.*\//, ""));
    const tag = /:([a-z][a-z0-9_-]*?)(?:[-_.][0-9a-f]{0,40})?$/.exec(image.replace(/@.*$/, ""))?.[1];
    if (tag && !/^(?:latest|main|master|stable|edge|dev|prod|production|staging|alpine|slim)$/.test(tag))
      names.add(tag);
  }
  const service = s.name.toLowerCase();
  const matches = (key: string) =>
    !!key && (names.has(key) || service === key || service.endsWith(`-${key}`) || service.endsWith(`_${key}`));
  const candidates = usable.filter(
    (p) =>
      p.deployable && (matches(baseOf(p.dir).toLowerCase()) || matches(p.name.toLowerCase().replace(/^@[^/]+\//, ""))),
  );
  // One clear match only: two packages that fit equally well is a guess.
  return candidates.length === 1 ? candidates[0] : undefined;
}

function serviceKind(s: Service, pkg: Pkg | undefined): ComponentKind {
  if (s.image && isProxyImage(s.image)) return "edge";
  const tech = s.image ? imageTech(s.image) : undefined;
  if (tech && !pkg) return TECHS[tech]!.kind === "external" ? "service" : TECHS[tech]!.kind;
  if (WORKER_NAME.test(s.name) || /\b(?:worker|consumer|celery\s+.*worker|sidekiq|queue:work)\b/i.test(s.command))
    return "worker";
  if (pkg) {
    const k = pkgKind(pkg);
    return k === "library" ? "service" : k;
  }
  return "service";
}

function buildSystem(
  files: ReadonlyMap<string, string>,
  pkgs: readonly Pkg[],
  techsOf: Map<string, Set<string>>,
  notes: string[],
): Graph {
  const g = new GraphBuilder();
  const services: Service[] = [];
  const aside: string[] = [];
  for (const [file, text] of files) {
    if (!/^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$/i.test(baseOf(file))) continue;
    if (isAsideCompose(file)) aside.push(file);
    else services.push(...readCompose(file, text));
  }
  if (aside.length)
    notes.push(
      `Compose files for tests or examples were left out of the system diagram: ${aside.slice(0, 3).join(", ")}${aside.length > 3 ? ` and ${aside.length - 3} more` : ""}.`,
    );

  // The same service name in several compose files (dev, prod) is the same component.
  const byName = new Map<string, Service[]>();
  for (const s of services) byName.set(s.name, [...(byName.get(s.name) ?? []), s]);
  const alias = new Map<string, string>();
  for (const [name, list] of byName)
    for (const s of list) for (const a of s.aliases) if (!alias.has(a)) alias.set(a, name);
  const id = (name: string) => `svc:${name}`;
  const techService = new Map<string, string>(); // tech key → the compose service that provides it

  const usedPkgs = new Set<string>();
  /** Services built from the repository that publish ports: the entry points when no proxy is in front. */
  const published = new Set<string>();
  for (const [name, list] of byName) {
    const pkg = list.map((s) => packageOf(s, pkgs)).find(Boolean);
    if (pkg) usedPkgs.add(pkg.id);
    const s = list[0]!;
    const image = list.map((x) => x.image).find(Boolean);
    const kind = serviceKind({ ...s, ...(image ? { image } : {}) }, pkg);
    const tech = image ? imageTech(image) : undefined;
    if (tech && !techService.has(tech)) techService.set(tech, id(name));
    const ports = [...new Set(list.flatMap((x) => x.ports))];
    const profiles = [...new Set(list.flatMap((x) => x.profiles))];
    if (ports.length && pkg && kind === "service") published.add(id(name));
    const from = pkg
      ? `built from ${pkg.dir || "the repository root"}`
      : image
        ? `from the ${image.replace(/@.*$/, "")} image`
        : "defined in compose";
    g.node({
      id: id(name),
      name,
      kind,
      group: pkg ? topOf(pkg.dir) : tech || (image && isProxyImage(image)) ? "infrastructure" : topOf(dirOf(s.file)),
      description: `Compose service ${from}${ports.length ? `; publishes ${ports.slice(0, 3).join(", ")}` : ""}${profiles.length ? `; optional (profile ${profiles.join(", ")})` : ""}.`,
      tech: [...(tech ? [TECHS[tech]!.name] : []), ...(pkg ? techLabels(pkg) : [])],
      sources: [...list.map((x) => x.file), ...(pkg ? [pkg.file] : [])],
    });
  }
  for (const [name, list] of byName) {
    for (const s of list) {
      for (const d of s.dependsOn) {
        const to = alias.get(d.name.toLowerCase());
        if (to) g.edge(id(name), id(to), "depends_on", d.condition?.replace(/^service_/, ""));
      }
      for (const l of s.links) {
        const to = alias.get(l.toLowerCase());
        if (to) g.edge(id(name), id(to), "link");
      }
      for (const [k, v] of s.env)
        for (const h of hostsInEnv(k, v)) {
          const to = alias.get(h.host);
          if (to) g.edge(id(name), id(to), "env", h.scheme ? (SCHEME_LABEL[h.scheme] ?? h.scheme) : undefined);
        }
    }
  }

  // Deployable packages compose doesn't run (or no compose at all) are components too.
  const pkgNode = new Map<string, string>();
  for (const [name, list] of byName) {
    const pkg = list.map((s) => packageOf(s, pkgs)).find(Boolean);
    if (pkg) pkgNode.set(pkg.id, id(name));
  }
  for (const p of pkgs) {
    if (usedPkgs.has(p.id) || !p.deployable || p.aliases.includes("__workspace_root__")) continue;
    if (byName.size && !p.roles.size) continue; // with compose, only what clearly serves or runs
    const nid = `app:${p.id.slice(4)}`;
    g.node({
      id: nid,
      name: p.name.replace(/^@[^/]+\//, ""),
      kind: pkgKind(p) === "library" ? "service" : pkgKind(p),
      group: topOf(p.dir),
      description: pkgDescription(p),
      tech: techLabels(p),
      sources: [p.file],
    });
    pkgNode.set(p.id, nid);
  }

  // Procfile processes (Heroku-style), when nothing else describes the processes.
  if (!byName.size)
    for (const [file, text] of files) {
      if (baseOf(file).toLowerCase() !== "procfile") continue;
      const owner = pkgs.find((p) => p.dir === dirOf(file) && !p.aliases.includes("__workspace_root__"));
      for (const m of text.matchAll(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/gm)) {
        const proc = m[1]!;
        const nid = `proc:${dirOf(file) || "."}:${proc}`;
        g.node({
          id: nid,
          name: proc,
          kind:
            proc === "web"
              ? "edge"
              : /^(?:release|clock|worker|scheduler|beat)/.test(proc) || WORKER_NAME.test(proc)
                ? "worker"
                : "service",
          group: topOf(dirOf(file)),
          description: `Procfile process${owner ? ` of ${owner.name}` : ""}.`,
          tech: owner ? techLabels(owner) : [],
          sources: [file, ...(owner ? [owner.file] : [])],
        });
        if (owner) {
          pkgNode.set(owner.id, pkgNode.get(owner.id) ?? nid);
          for (const t of techsOf.get(owner.id) ?? []) addTech(g, techService, nid, t, owner.file);
        }
      }
    }

  // Infrastructure each component's code talks to; and components that use another's package.
  for (const p of pkgs) {
    const nid = pkgNode.get(p.id);
    if (!nid) continue;
    for (const t of techsOf.get(p.id) ?? []) addTech(g, techService, nid, t, p.file);
    for (const dep of p.internal) {
      const to = pkgNode.get(dep);
      if (to) g.edge(nid, to, "package");
    }
  }

  // Reverse proxies: the proxy's own compose service, or a node for its config file.
  for (const [file, text] of files) {
    const base = baseOf(file).toLowerCase();
    const role =
      base === "caddyfile" || base.endsWith(".caddy") || base.endsWith(".caddyfile")
        ? "caddy"
        : /nginx|conf\.d/.test(file) && base.endsWith(".conf")
          ? "nginx"
          : undefined;
    if (!role) continue;
    const targets = proxyTargets(role, text)
      .map((h) => alias.get(h))
      .filter((t): t is string => !!t);
    if (!targets.length) continue;
    const proxyService = [...byName.entries()].find(([, list]) =>
      list.some(
        (s) =>
          s.image &&
          new RegExp(`^(?:.*/)?${role === "caddy" ? "caddy" : "(?:nginx|openresty)"}`).test(s.image.toLowerCase()),
      ),
    )?.[0];
    // Every config file of one proxy (a site file per app) is the same proxy.
    const from = proxyService ? id(proxyService) : `proxy:${role}`;
    if (!proxyService) {
      const have = g.nodes.get(from);
      const count = (have?.sources.length ?? 0) + 1;
      g.node({
        id: from,
        name: role === "caddy" ? "Caddy" : "nginx",
        kind: "edge",
        group: "infrastructure",
        description: "",
        tech: [role === "caddy" ? "Caddy" : "nginx"],
        sources: [file],
      });
      // node() keeps the first description: say how many files there are now.
      g.nodes.get(from)!.description = `Reverse proxy, configured in ${count === 1 ? file : `${count} files`}.`;
    } else g.node({ ...g.nodes.get(from)!, sources: [file] });
    for (const t of targets) g.edge(from, id(t), "proxy", "http");
  }

  // Without a proxy or a frontend in front, the services people reach directly (published ports) are the edge.
  if (![...g.nodes.values()].some((n) => n.kind === "edge"))
    for (const nid of published) {
      const n = g.nodes.get(nid);
      if (n) n.kind = "edge";
    }

  // Say who uses each infrastructure node.
  const built = g.build(MAX_SYSTEM_NODES);
  for (const n of built.graph.nodes) {
    if (!n.id.startsWith("tech:")) continue;
    const users = built.graph.edges.filter((e) => e.to === n.id).length;
    n.description = `${n.name}, reached through client libraries by ${users} component${users === 1 ? "" : "s"}; where it runs isn't in the repository.`;
  }
  if (built.dropped)
    notes.push(
      `The system diagram keeps the ${MAX_SYSTEM_NODES} most connected components; ${built.dropped} more were left out.`,
    );
  if (!byName.size && built.graph.nodes.length)
    notes.push(
      "No compose file was found: components come from the packages and their client libraries, so calls between services may be missing.",
    );
  return built.graph;
}

function addTech(g: GraphBuilder, techService: Map<string, string>, from: string, tech: string, file: string): void {
  const t = TECHS[tech];
  if (!t) return;
  const target = techService.get(tech);
  if (target) {
    g.edge(from, target, "client", t.label);
    return;
  }
  g.node({
    id: `tech:${tech}`,
    name: t.name,
    kind: t.kind,
    group: "infrastructure",
    description: "",
    tech: [t.name],
    sources: [file],
  });
  g.edge(from, `tech:${tech}`, "client", t.label);
}

function buildPackages(pkgs: readonly Pkg[], notes: string[]): Graph {
  const g = new GraphBuilder();
  for (const p of pkgs) {
    if (p.aliases.includes("__workspace_root__")) continue;
    g.node({
      id: p.id,
      name: p.name,
      kind: pkgKind(p),
      group: topOf(p.dir),
      description: pkgDescription(p),
      tech: techLabels(p),
      sources: [p.file],
    });
  }
  for (const p of pkgs) for (const d of p.internal) g.edge(p.id, d, "package");
  const built = g.build(MAX_PACKAGE_NODES);
  if (built.dropped)
    notes.push(
      `The package diagram keeps the ${MAX_PACKAGE_NODES} most connected packages; ${built.dropped} more were left out.`,
    );
  return built.graph;
}

// ---------------------------------------------------------------------------------------------------
// Structure.

function buildStructure(
  name: string,
  tree: readonly TreeEntry[],
): { root: TreeDir; languages: Map<string, number>; files: number; dirs: number } {
  const root: TreeDir = { name, path: "", files: 0, languages: {}, dirs: [], moreDirs: 0 };
  const index = new Map<string, TreeDir>([["", root]]);
  const languages = new Map<string, number>();
  let files = 0;
  const dirs = new Set<string>();
  const dirNode = (p: string): TreeDir => {
    const have = index.get(p);
    if (have) return have;
    const parent = dirNode(dirOf(p));
    const d: TreeDir = { name: baseOf(p), path: p, files: 0, languages: {}, dirs: [], moreDirs: 0 };
    parent.dirs.push(d);
    index.set(p, d);
    return d;
  };
  for (const e of tree) {
    if (e.type !== "blob" || isIgnored(e.path)) continue;
    files++;
    const lang = languageOf(e.path);
    languages.set(lang, (languages.get(lang) ?? 0) + 1);
    const segments = e.path.split("/").slice(0, -1);
    for (let i = 1; i <= segments.length; i++) dirs.add(segments.slice(0, i).join("/"));
    // Count the file in every folder above it, down to TREE_DEPTH.
    const shown = segments.slice(0, TREE_DEPTH);
    for (let i = 0; i <= shown.length; i++) {
      const d = dirNode(shown.slice(0, i).join("/"));
      d.files++;
      d.languages[lang] = (d.languages[lang] ?? 0) + 1;
    }
  }
  const trim = (d: TreeDir) => {
    d.dirs.sort((a, b) => b.files - a.files || a.name.localeCompare(b.name));
    if (d.dirs.length > TREE_WIDTH) {
      d.moreDirs = d.dirs.length - TREE_WIDTH;
      d.dirs = d.dirs.slice(0, TREE_WIDTH);
    }
    // Only the top languages per folder.
    d.languages = Object.fromEntries(
      Object.entries(d.languages)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4),
    );
    d.dirs.forEach(trim);
  };
  trim(root);
  return { root, languages, files, dirs: dirs.size };
}

// ---------------------------------------------------------------------------------------------------
// Startup order (behaviour).

/** Stages of the compose start order: stage 0 needs nothing, stage n waits for something in n-1. */
export function startupStages(system: Graph): { stages: string[][]; cyclic: string[] } {
  const ids = system.nodes.filter((n) => n.id.startsWith("svc:")).map((n) => n.id);
  const set = new Set(ids);
  const needs = new Map(ids.map((i) => [i, new Set<string>()]));
  for (const e of system.edges)
    if ((e.via === "depends_on" || e.via === "link") && set.has(e.from) && set.has(e.to)) needs.get(e.from)!.add(e.to);
  if (![...needs.values()].some((s) => s.size)) return { stages: [], cyclic: [] };
  const stages: string[][] = [];
  const done = new Set<string>();
  while (done.size < ids.length) {
    const ready = ids.filter((i) => !done.has(i) && [...needs.get(i)!].every((d) => done.has(d)));
    if (!ready.length) break;
    stages.push(ready.sort());
    for (const r of ready) done.add(r);
  }
  return { stages, cyclic: ids.filter((i) => !done.has(i)).sort() };
}

// ---------------------------------------------------------------------------------------------------

export function analyze(input: AnalyzeInput): Architecture {
  const notes: string[] = [];
  const pkgs = readPackages(input.files);
  linkPackages(pkgs, input.tree);
  const techsOf = reachTechs(pkgs);
  // Several compose environments (dev, production, QA): one system each, the largest shown first.
  const envs = composeEnvironments(input.files.keys());
  let system: Graph;
  let environments: Environment[] | undefined;
  let environment: string | undefined;
  if (envs.length > 1) {
    const all = new Set(envs.flatMap((e) => e.files));
    environments = envs.map((e) => {
      const own = new Set(e.files);
      const files = new Map([...input.files].filter(([f]) => !all.has(f) || own.has(f)));
      const sys = buildSystem(files, pkgs, techsOf, []);
      return {
        name: e.name,
        files: e.files,
        system: sys,
        startup: startupStages(sys),
        requestPaths: requestPaths(sys),
      };
    });
    environments.sort((a, b) => b.system.nodes.length - a.system.nodes.length || a.name.localeCompare(b.name));
    environment = environments[0]!.name;
    const own = new Set(environments[0]!.files);
    system = buildSystem(new Map([...input.files].filter(([f]) => !all.has(f) || own.has(f))), pkgs, techsOf, notes);
    notes.push(
      `${envs.length} compose files describe separate environments; the diagrams show ${environment}, the largest. Switch with Environment.`,
    );
  } else {
    system = buildSystem(input.files, pkgs, techsOf, notes);
  }
  const packages = buildPackages(pkgs, notes);
  const structure = buildStructure(input.name, input.tree);
  if (input.treeTruncated)
    notes.push(
      "The repository is bigger than Flow reads in one go: the file tree, and what was found in it, is partial.",
    );
  if (input.skippedFiles)
    notes.push(
      `${input.skippedFiles} more manifest file${input.skippedFiles === 1 ? "" : "s"} weren't read (Flow reads ${MAX_FILES} at most, the most telling first).`,
    );
  if (!system.nodes.length && !packages.nodes.length)
    notes.push(
      "No manifests Flow understands were found (package.json, compose, go.mod, Cargo.toml, pyproject.toml, *.csproj, pom.xml): only the structure is shown.",
    );
  return {
    version: 1,
    system,
    ...(environments ? { environments, environment } : {}),
    packages,
    structure: structure.root,
    languages: [...structure.languages]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 12)
      .map(([name, files]) => ({ name, files })),
    startup: startupStages(system),
    requestPaths: requestPaths(system),
    sources: [...input.files.keys()].filter((f) => !/^readme/i.test(baseOf(f))).sort(),
    notes,
    stats: { files: structure.files, dirs: structure.dirs, filesRead: input.files.size },
  };
}
