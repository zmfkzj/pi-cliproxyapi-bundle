// pi-cliproxyapi-bundle overlay of pi-cliproxyapi-provider src/codex-compat.ts (MIT, Copyright (c) 2026 Richard Hao,
// github.com/0xRichardH/pi-cliproxyapi-provider). Also apply the upstream strict: null rewrite to anchored function
// declarations for the verified Responses models; see overlay/README.md for provenance, guard and update procedure.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { supportsAnchoredTools } from "./registration.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResponsesModel(
  model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "api"> | null | undefined,
  providerName: string,
): boolean {
  return model?.provider.trim().toLowerCase() === providerName.trim().toLowerCase()
    && model.api.toLowerCase().includes("responses");
}

/**
 * Match the Codex-compatible Responses wire contract used by
 * pi-codex-conversion: function tools explicitly publish `strict: null`.
 * Generic OpenAI Responses omits the field when strict mode is unsupported,
 * which does not preserve optional argument behavior for Codex-like models.
 */
function rewriteFunctionTools(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!Array.isArray(payload.tools)) return undefined;
  let changed = false;
  const tools = payload.tools.map((tool) => {
    if (!isRecord(tool) || tool.type !== "function" || tool.strict === null) return tool;
    changed = true;
    return { ...tool, strict: null };
  });

  return changed ? { ...payload, tools } : undefined;
}

export function rewriteCodexCompatibleToolPayload(
  payload: unknown,
  model: Pick<NonNullable<ExtensionContext["model"]>, "provider" | "api" | "id"> | null | undefined,
  providerName: string,
): unknown | undefined {
  if (!model || !isResponsesModel(model, providerName) || !isRecord(payload)) return undefined;
  const top = rewriteFunctionTools(payload);

  // pi-cliproxyapi-bundle overlay: Pi anchors even the initial tool set in input, with no top-level tools.
  if (!supportsAnchoredTools(model) || !Array.isArray(payload.input)) return top;
  let input: unknown[] | undefined;
  for (const [index, item] of payload.input.entries()) {
    if (!isRecord(item) || item.type !== "additional_tools" || item.role !== "developer") continue;
    const rewritten = rewriteFunctionTools(item);
    if (rewritten) {
      input ??= payload.input.slice();
      input[index] = rewritten;
    }
  }
  return input ? { ...(top ?? payload), input } : top;
}

export function registerCodexCompatiblePayloadAdapter(pi: ExtensionAPI, providerName: string): void {
  pi.on("before_provider_request", (event, ctx) =>
    rewriteCodexCompatibleToolPayload(event.payload, ctx.model, providerName));
}
