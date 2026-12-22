// Bundle the unified single-kernel CLI into a single openzcode.cjs — the
// "single binary" that both the terminal launcher and the Electron App host
// execute, with @openzcode/shared (v2.0 protocol contracts) inlined.
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, "packages/cli/src/index.js");
const out = path.join(root, "packages/cli/dist/openzcode.cjs");
const sharedEntry = path.join(root, "packages/shared/src/index.js");

fs.mkdirSync(path.dirname(out), { recursive: true });

await build({
  entryPoints: [src],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: out,
  minify: false,
  sourcemap: false,
  alias: {
    "@openzcode/shared": sharedEntry,
  },
  external: ["playwright-core"], // resolved from node_modules at runtime (optional dep)
  banner: {
    js: [
      "/*!",
      " * OpenZCode unified single-kernel CLI bundle — dual-form (TUI / app-server --stdio).",
      " * protocol: v2.0 (CommandInbox + ProductProjection, @openzcode/shared inlined)",
      ` * runtime: node / electron-as-node | entry: openzcode.cjs | built ${new Date().toISOString()}`,
      " * Load with node openzcode.cjs <args> or ELECTRON_RUN_AS_NODE=1 <electron> openzcode.cjs <args>",
      " */",
    ].join("\n"),
  },
  logLevel: "info",
});

// Guard against accidentally leaving @openzcode/shared external in the single-file bundle.
const bundled = fs.readFileSync(out, "utf8");
if (/require\(["'](?:@openzcode\/shared|\.\.\/\.\.\/shared)(?:\/[^"']*)?["']\)/.test(bundled)) {
  throw new Error("✗ openzcode.cjs 仍包含未内联的 @openzcode/shared require()");
}

const size = fs.statSync(out).size;
console.log(`✓ openzcode.cjs ${(size / 1024).toFixed(1)} KB (@openzcode/shared inlined)`);
