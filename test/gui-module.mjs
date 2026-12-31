import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext, runInThisContext } from "node:vm";

const folder = new URL("../plugins/roles/", import.meta.url);

let compiled;
/** TypeScript 7 has no JavaScript API, so its compiler writes the plugin's files to a temporary folder once. */
function compiledFolder() {
  if (compiled) return compiled;
  const plugins = dirname(fileURLToPath(folder));
  const output = mkdtempSync(join(tmpdir(), "opencode-gui-"));
  process.once("exit", () => rmSync(output, { recursive: true, force: true }));
  const typescript = dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
  execFileSync(process.execPath, [
    join(typescript, "bin/tsc"), "-p", join(plugins, "tsconfig.json"), "--noCheck", "--noEmit", "false",
    "--rootDir", plugins, "--outDir", output, "--module", "commonjs",
  ]);
  compiled = join(output, basename(fileURLToPath(folder)));
  return compiled;
}

/** Children as the app's `__rune_jsx` passes them on: flat, without empty ones. */
const flat = (children) =>
  children.flat(Infinity).filter((child) => child != null && typeof child !== "boolean");

/** Sends JSX to the test's `ui`, as `ui.text(words, props)` or `ui.col(props, children)`. */
const jsx =
  (ui) =>
  (tag, props, ...children) => {
    if (typeof tag === "function") return tag({ ...props, children });
    if (!ui[tag]) throw new Error(`Unknown ui node: ${tag}`);
    const items = flat(children);
    if (tag === "text" || tag === "icon") {
      return ui[tag](items.length === 1 ? items[0] : items.join(""), props ?? {});
    }
    return items.length ? ui[tag](props ?? {}, items) : ui[tag](props ?? {});
  };

/**
 * Loads a file of the desktop plugin the way OpenCode Desktop does: types dropped, JSX turned
 * into `__rune_jsx` calls, imports into `require`. `modules` replaces the app's own modules
 * (`@opencode/ui`) or a neighbour (`./state`). `globals` gives the files a context of their own.
 */
export function loadGui(file, modules = {}, globals = undefined) {
  const loaded = new Map();
  const load = (id) => {
    const name = id.replace(/^\.\//, "");
    if (loaded.has(name)) return loaded.get(name).exports;
    const path = join(compiledFolder(), `${name}.js`);
    if (!existsSync(path)) throw new Error(`No such plugin file: ${name}`);
    const code = readFileSync(path, "utf8");
    const module = { exports: {} };
    loaded.set(name, module);
    const wrapped = `(function (module, exports, require, __rune_jsx) {${code}\n})`;
    const options = { filename: path };
    const run = globals ? runInNewContext(wrapped, globals, options) : runInThisContext(wrapped, options);
    run(module, module.exports, (id) => {
      if (id in modules) return modules[id];
      if (id.startsWith("./")) return load(id);
      throw new Error(`Unknown module: ${id}`);
    }, jsx(modules["@opencode/ui"] ?? {}));
    return module.exports;
  };
  const exports = load(file);
  return exports.default ?? exports;
}
