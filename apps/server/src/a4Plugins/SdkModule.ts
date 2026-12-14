import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";

const A4_SDK_LEGACY_SPECIFIER = "a4:sdk";
const A4_SDK_PACKAGE_SPECIFIER = "@a4/sdk";
const A4_SDK_VIRTUAL_URL = "a4:sdk";
const A4_SDK_REGISTERED_KEY = Symbol.for("a4.sdk.registered");
export const A4_SDK_SOURCE = `export function definePlugin(def) {
  return def;
}
`;

let vitestNativeImport: ((url: string) => Promise<unknown>) | undefined;

export function isA4SdkSpecifier(specifier: string): boolean {
  return specifier === A4_SDK_LEGACY_SPECIFIER || specifier === A4_SDK_PACKAGE_SPECIFIER;
}

export function registerA4SdkModule(): void {
  if (Reflect.get(globalThis, A4_SDK_REGISTERED_KEY) === true) return;
  Reflect.set(globalThis, A4_SDK_REGISTERED_KEY, true);
  NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isA4SdkSpecifier(specifier)) {
        return {
          shortCircuit: true,
          url: A4_SDK_VIRTUAL_URL,
        };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === A4_SDK_VIRTUAL_URL) {
        return {
          shortCircuit: true,
          format: "module",
          source: A4_SDK_SOURCE,
        };
      }
      return nextLoad(url, context);
    },
  });
}

export function importA4PluginModule(fileUrl: string): Promise<unknown> {
  registerA4SdkModule();
  if (process.env.VITEST) {
    // Bypass Vitest's SSR module runner so Node's native ESM loader and registerHooks resolve @a4/sdk and a4:sdk.
    vitestNativeImport ??= NodeVM.runInThisContext("(u) => import(u)", {
      importModuleDynamically: NodeVM.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }) as (url: string) => Promise<unknown>;
    return vitestNativeImport(fileUrl);
  }
  return import(/* @vite-ignore */ fileUrl);
}
