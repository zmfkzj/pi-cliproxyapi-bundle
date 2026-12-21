/**
 * pi-cliproxyapi-bundle: loads the CLIProxyAPI provider package pi-cliproxyapi-provider (MIT, by 0xRichardH,
 * github.com/0xRichardH/pi-cliproxyapi-provider) as part of oh-my-pi-extensions: its single extension entry (the CLIProxyAPI
 * provider, default id `cpa`, and its `/cliproxyapi config|status|refresh|aliases|models` command). The provider loads
 * through a source overlay (src/overlay.ts, overlay/README.md) that carries this repository's fixes of upstream files;
 * when the overlay does not apply, the installed package loads unchanged.
 *
 * When the same package is also installed on its own (a `packages` entry in Pi's settings), that install is the one Pi
 * loads and this bundle stays out of the way, so the provider and its command never load twice.
 * `PI_CLIPROXYAPI_BUNDLED=on|off` forces either way (default `auto`).
 *
 * `/cliproxyapi-bundle doctor|install-deps` (src/doctor.ts) and the umbrella's dependency provider are this bundle's own
 * and are registered in every mode, before that decision. They do not use `/cliproxyapi`, which the provider registers.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getAgentDir, ProjectTrustStore, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerCliproxyapiCommand, type BundleState, type CliproxyapiDoctorOptions } from "./doctor.ts";
import { registerGeminiSchemaSanitizer } from "./gemini-schema.ts";
import { registerMetadataNotice } from "./metadata.ts";
import { prepareProviderOverlay } from "./overlay.ts";

export { checkCliproxyapi, createCliproxyapiDependencyProvider, installCliproxyapi, registerCliproxyapiCommand, resolveConnectionSettings } from "./doctor.ts";
export type { BundleState, CliproxyapiDoctorOptions } from "./doctor.ts";

export const PACKAGE_NAME = "pi-cliproxyapi-provider";
/** The upstream package's own `pi.extensions` entry (`./extensions`, a directory with this one index). */
export const UPSTREAM_ENTRIES = ["extensions/index.ts"] as const;

type PackageSource = string | { source?: unknown };

function readPackages(settingsFile: string): PackageSource[] {
  try {
    const packages = (JSON.parse(readFileSync(settingsFile, "utf8")) as { packages?: unknown }).packages;
    return Array.isArray(packages) ? packages as PackageSource[] : [];
  } catch { return []; }
}

function readJson(file: string): Record<string, unknown> | undefined {
  try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; } catch { return undefined; }
}

/**
 * Whether a Pi package source names the upstream package: `npm:pi-cliproxyapi-provider[@version]`, a git or URL source of
 * its repository (github.com/0xRichardH/pi-cliproxyapi-provider), or a local directory whose package.json has that name
 * (relative to `baseDir`).
 */
export function isUpstreamSource(source: string, baseDir: string): boolean {
  const text = source.trim();
  if (text.startsWith("npm:")) {
    const spec = text.slice(4);
    return spec === PACKAGE_NAME || spec.startsWith(`${PACKAGE_NAME}@`);
  }
  if (/^(git:|git\+|https?:\/\/|ssh:\/\/|git@)/.test(text)) return /(^|[/:])0xRichardH\/pi-cliproxyapi-provider(\.git)?(@[^/]*)?\/?$/i.test(text);
  const dir = text.startsWith("~/") ? join(process.env.HOME ?? "", text.slice(2)) : isAbsolute(text) ? text : resolve(baseDir, text);
  return readJson(join(dir, "package.json"))?.name === PACKAGE_NAME;
}

/**
 * The settings files that install the upstream package on its own: the user's settings, and the project's when Pi trusts
 * that project (Pi loads project packages only then).
 */
export function separateInstalls(options: { agentDir: string; cwd: string; projectTrusted?: boolean }): string[] {
  const global = join(options.agentDir, "settings.json");
  const project = join(options.cwd, ".pi", "settings.json");
  const trusted = options.projectTrusted ?? (() => {
    try { return new ProjectTrustStore(options.agentDir).get(options.cwd) === true || readJson(global)?.defaultProjectTrust === "always"; } catch { return false; }
  })();
  return [[global, options.agentDir] as const, ...(trusted && existsSync(project) ? [[project, join(options.cwd, ".pi")] as const] : [])]
    .filter(([file, base]) => readPackages(file).some(entry => {
      const source = typeof entry === "string" ? entry : typeof entry?.source === "string" ? entry.source : undefined;
      return !!source && isUpstreamSource(source, base);
    }))
    .map(([file]) => file);
}

export type BundleMode = "auto" | "on" | "off";
export function bundleMode(value: string | undefined): BundleMode {
  const text = value?.trim().toLowerCase();
  return text === "on" || text === "off" ? text : "auto";
}

export interface BundleDecision { load: boolean; reason: string }
export function decideBundle(options: { env?: NodeJS.ProcessEnv; agentDir?: string; cwd?: string; projectTrusted?: boolean } = {}): BundleDecision {
  const env = options.env ?? process.env;
  const mode = bundleMode(env.PI_CLIPROXYAPI_BUNDLED);
  if (mode === "off") return { load: false, reason: "PI_CLIPROXYAPI_BUNDLED=off" };
  if (mode === "on") return { load: true, reason: "PI_CLIPROXYAPI_BUNDLED=on" };
  const files = separateInstalls({ agentDir: options.agentDir ?? getAgentDir(), cwd: options.cwd ?? process.cwd(), ...(options.projectTrusted !== undefined ? { projectTrusted: options.projectTrusted } : {}) });
  return files.length
    ? { load: false, reason: `${PACKAGE_NAME} is installed on its own (${files.join(", ")}); that install is used` }
    : { load: true, reason: "bundled" };
}

type Factory = (pi: ExtensionAPI) => unknown;

/** The installed upstream package directory (this package's or the umbrella's node_modules). */
export function upstreamPackageDir(): string {
  return dirname(createRequire(import.meta.url).resolve(`${PACKAGE_NAME}/package.json`));
}

/**
 * The upstream entry's default export. It is loaded from the bundle's source overlay (src/overlay.ts: a generated copy of
 * the installed package with the repository-owned fixes in overlay/), or from the installed package unmodified when the
 * overlay does not apply; `state.overlay` records which and why.
 */
export async function loadUpstream(state?: BundleState): Promise<Factory[]> {
  const overlay = prepareProviderOverlay({ providerDir: upstreamPackageDir() });
  if (state) state.overlay = overlay;
  if (overlay.status === "skipped") console.warn(`[pi-cliproxyapi-bundle] provider source overlay skipped: ${overlay.detail}`);
  const modules = await Promise.all(UPSTREAM_ENTRIES.map(entry => (overlay.status === "applied"
    ? import(pathToFileURL(join(overlay.dir, entry)).href)
    : import(`${PACKAGE_NAME}/${entry}`)) as Promise<{ default: Factory }>));
  return modules.map(module => module.default);
}

export interface CliproxyapiBundleOptions {
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  cwd?: string;
  projectTrusted?: boolean;
  load?: (state?: BundleState) => Promise<Factory[]>;
  /** Seams of `/cliproxyapi-bundle doctor|install-deps` (tests): package dir, home dir, fetch, probe timeout, npm runner. */
  doctor?: Omit<CliproxyapiDoctorOptions, "state" | "env" | "agentDir">;
}

export function createCliproxyapiBundle(options: CliproxyapiBundleOptions = {}) {
  return async function cliproxyapiBundle(pi: ExtensionAPI): Promise<void> {
    // The maintenance command and the umbrella's dependency provider are registered before the bundle decides whether
    // to load the upstream provider, so they exist with a separate install or PI_CLIPROXYAPI_BUNDLED=off as well.
    const state: BundleState = {
      separateInstalls: () => separateInstalls({ agentDir: options.agentDir ?? getAgentDir(), cwd: options.cwd ?? process.cwd(),
        ...(options.projectTrusted !== undefined ? { projectTrusted: options.projectTrusted } : {}) }),
    };
    registerCliproxyapiCommand(pi, { ...options.doctor, state,
      ...(options.env ? { env: options.env } : {}), ...(options.agentDir ? { agentDir: options.agentDir } : {}) });
    const decision = decideBundle(options);
    state.decision = decision;
    if (!decision.load) return;
    try {
      for (const factory of await (options.load ?? loadUpstream)(state)) await factory(pi);
      state.loaded = true;
      // Warn when the active model is registered with fallback limits (no models.dev metadata); src/metadata.ts.
      registerMetadataNotice(pi);
      // Gemini rejects non-standard tool schema keys such as MCP's `"embed": true`; src/gemini-schema.ts.
      registerGeminiSchemaSanitizer(pi);
    } catch (error) {
      state.loadError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };
}

export default createCliproxyapiBundle();
