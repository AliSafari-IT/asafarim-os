// Bundles cli/knowledge-cli.ts into one self-contained file (cli/dist/knowledge-cli.mjs) that the Docker image ships
// next to the standalone server: Next's standalone output has no TypeScript runner, and the CLI reuses Knowledge's own
// content functions (lib/content.ts, lib/taxonomy.ts) rather than duplicating them.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
await build({
  entryPoints: [`${here}knowledge-cli.ts`],
  outfile: `${here}dist/knowledge-cli.mjs`,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  // pg's optional native binding and Cloudflare sockets are never used here.
  external: ["pg-native", "cloudflare:sockets"],
  // CommonJS dependencies (pg) call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "warning",
});
console.log("cli/dist/knowledge-cli.mjs");
