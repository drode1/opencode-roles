import { existsSync, readFileSync } from "node:fs";
import { runInNewContext, runInThisContext } from "node:vm";
import ts from "typescript";

const folder = new URL("../plugins/roles/", import.meta.url);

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
    const path = [".tsx", ".ts"].map((ext) => new URL(name + ext, folder)).find((url) => existsSync(url));
    if (!path) throw new Error(`No such plugin file: ${name}`);
    const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
      fileName: path.pathname,
      compilerOptions: {
        target: ts.ScriptTarget.ES2021,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
        jsxFactory: "__rune_jsx",
        jsxFragmentFactory: "__rune_frag",
        esModuleInterop: true,
      },
    });
    const module = { exports: {} };
    loaded.set(name, module);
    const wrapped = `(function (module, exports, require, __rune_jsx) {${outputText}\n})`;
    const options = { filename: path.pathname };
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
