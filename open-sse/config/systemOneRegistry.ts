/**
 * System One decisions registry (#13987) — pure backend resolution.
 *
 * Maps a client model id to the backend that serves it. No I/O; the route and
 * the proxy handler both live on top of this, mirroring rerankRegistry.
 *
 *   typesafe/jev-1.13            → native api.typesafe.ai   (model jev-1.13)
 *   jev-latest / (no model)      → native api.typesafe.ai   (default alias)
 *   openrouter/typesafe/jev-1.13 → openrouter alpha decisions (model typesafe/jev-1.13)
 *   openrouter/inception/…:free  → openrouter alpha decisions (model verbatim)
 *   cloudflare-ai/jev | cf/jev   → Workers AI /ai/run           (model typesafe/jev)
 *   cloudflare-ai/clef[-flash]   → Workers AI /ai/run/@cf/cloudflare/<model>
 *   ollama-local/<model>         → the ollama-local connection's /v1/systemone
 *   subq/subq-snap-preview       → api.subq.ai /v1/systemone
 *   opencode-systemone/jev-1.13-free → OpenCode Free inference gateway (keyless)
 *   opencode-go/<model>          → OpenCode Go /zen/go/v1/systemone
 *   command-code/typesafe/jev[-<version>] → CommandCode Provider API /v1/systemone
 *   gemini/gemini-decision-1     → Gemini /v1beta/decisions (`input` instead of `state`)
 *
 * The route can also resolve a registered custom System One node.
 */

import {
  SUBQ_SYSTEMONE_MODEL,
  SUBQ_SYSTEMONE_PROVIDER_ID,
  SUBQ_SYSTEMONE_URL,
} from "./providers/registry/subq/index.ts";

export const TYPESAFE_SYSTEMONE_PROVIDER_ID = "typesafe";
export const TYPESAFE_SYSTEMONE_BASE_URL = "https://api.typesafe.ai";
export const TYPESAFE_SYSTEMONE_URL = `${TYPESAFE_SYSTEMONE_BASE_URL}/v1/systemone`;
/** TypeSafe answers a bare or missing model with its latest Jev alias. */
export const TYPESAFE_SYSTEMONE_DEFAULT_MODEL = "jev-latest";

export const OPENROUTER_DECISIONS_PROVIDER_ID = "openrouter";
export const OPENROUTER_DECISIONS_BASE_URL = "https://openrouter.ai";
export const OPENROUTER_DECISIONS_URL = `${OPENROUTER_DECISIONS_BASE_URL}/api/alpha/decisions`;

/** Workers AI; the account id comes from the `cloudflare-ai` connection. */
export const CLOUDFLARE_SYSTEMONE_PROVIDER_ID = "cloudflare-ai";
export const CLOUDFLARE_SYSTEMONE_API_BASE = "https://api.cloudflare.com/client/v4/accounts";
/**
 * Public Cloudflare model id → Workers AI model. Allow-listed because the
 * Clef ids become part of the request path. Jev on Cloudflare draws AI Gateway
 * credits; Clef draws Workers AI neurons.
 */
export const CLOUDFLARE_SYSTEMONE_MODELS: Readonly<Record<string, string>> = {
  jev: "typesafe/jev",
  clef: "clef",
  "clef-flash": "clef-flash",
};
const CLOUDFLARE_SYSTEMONE_PREFIXES = ["cloudflare-ai/", "cf/"];

/**
 * OpenCode Free Jev (DBolt fork): keyless decisions gateway. The provider holds
 * no credential; the route dispatches without one. Only the free Jev model is
 * allow-listed — the gateway id becomes part of the request body only.
 */
export const OPENCODE_SYSTEMONE_PROVIDER_ID = "opencode-systemone";
export const OPENCODE_SYSTEMONE_URL = "https://opencode.ai/inference/systemone/v1/systemone";
export const OPENCODE_SYSTEMONE_MODEL = { id: "jev-1.13-free", name: "Jev 1.13 (OpenCode Free)" };
const OPENCODE_SYSTEMONE_PREFIX = "opencode-systemone/";

const OPENCODE_GO_PREFIX = "opencode-go/";
const OPENCODE_GO_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;
const GEMINI_DECISION_MODEL = "gemini-decision-1";

/**
 * CommandCode Provider API (DBolt fork): serves pinned Jev releases as
 * `typesafe/jev` and `typesafe/jev-<version>` over the provider's normal
 * Bearer credential. Checked 2026-10-21 (https://commandcode.ai/models/jev):
 * $0.04 per 1M input tokens, output free.
 */
export const COMMAND_CODE_SYSTEMONE_PROVIDER_ID = "command-code";
export const COMMAND_CODE_SYSTEMONE_URL = "https://api.commandcode.ai/provider/v1/systemone";
const COMMAND_CODE_SYSTEMONE_PREFIX = "command-code/";

/** CommandCode serves pinned Jev releases as `typesafe/jev` and `typesafe/jev-<version>`. */
export function isCommandCodeJevModel(model: string): boolean {
  return /^typesafe\/jev(?:-|$)/.test(model);
}

/** Advertise known decisions models only; a provider may also serve chat. */
export const MIXED_PROVIDER_DECISION_MODELS = [
  { provider: "opencode-go", upstreamModel: "jev-1.14", name: "Jev 1.14 (OpenCode Go)" },
  {
    provider: COMMAND_CODE_SYSTEMONE_PROVIDER_ID,
    upstreamModel: "typesafe/jev",
    name: "Jev (CommandCode)",
  },
  {
    provider: COMMAND_CODE_SYSTEMONE_PROVIDER_ID,
    upstreamModel: "typesafe/jev-1.14.0",
    name: "Jev 1.14.0 (CommandCode)",
  },
  { provider: "gemini", upstreamModel: GEMINI_DECISION_MODEL, name: "Gemini Decision 1" },
] as const;

export function isMixedProviderDecisionModel(provider: string | undefined, model: string): boolean {
  const id =
    provider && model.startsWith(`${provider}/`) ? model.slice(provider.length + 1) : model;
  if (provider === "opencode-go") return /^jev(?:-|$)/.test(id);
  if (provider === "gemini") return id === GEMINI_DECISION_MODEL;
  return provider === COMMAND_CODE_SYSTEMONE_PROVIDER_ID && isCommandCodeJevModel(id);
}

/**
 * Published Jev rates in USD per 1M tokens (output free), for backends whose
 * upstream response carries no `usage.cost`. TypeSafe checked 2026-10-05
 * ($0.042); CommandCode checked 2026-10-21 ($0.04). OpenCode Free is $0.
 */
export function nativeSystemOnePricing(
  provider: string,
  model: string
): { input: number; output: number } | null {
  if (provider === OPENCODE_SYSTEMONE_PROVIDER_ID && model === OPENCODE_SYSTEMONE_MODEL.id) {
    return { input: 0, output: 0 };
  }
  if (provider === COMMAND_CODE_SYSTEMONE_PROVIDER_ID && isCommandCodeJevModel(model)) {
    return { input: 0.04, output: 0 };
  }
  return provider === TYPESAFE_SYSTEMONE_PROVIDER_ID && /^jev-/.test(model)
    ? { input: 0.042, output: 0 }
    : null;
}

/** Local Ollama (#14667): the URL comes from the connection, never from the request. */
export const OLLAMA_LOCAL_SYSTEMONE_PROVIDER_ID = "ollama-local";
const OLLAMA_LOCAL_SYSTEMONE_PREFIX = "ollama-local/";
/** Plain Ollama model tags (`qwen3:8b`, `library/llama3.2:latest`); no whitespace or control chars. */
const OLLAMA_LOCAL_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

const BUILTIN_SYSTEM_ONE_PREFIXES = new Set([
  TYPESAFE_SYSTEMONE_PROVIDER_ID,
  OPENROUTER_DECISIONS_PROVIDER_ID,
  OLLAMA_LOCAL_SYSTEMONE_PROVIDER_ID,
  SUBQ_SYSTEMONE_PROVIDER_ID,
  OPENCODE_SYSTEMONE_PROVIDER_ID,
  ...MIXED_PROVIDER_DECISION_MODELS.map((target) => target.provider),
  ...CLOUDFLARE_SYSTEMONE_PREFIXES.map((prefix) => prefix.slice(0, -1)),
]);

export function isSystemOneBuiltinPrefix(prefix: string): boolean {
  const normalized = prefix.toLowerCase();
  return BUILTIN_SYSTEM_ONE_PREFIXES.has(normalized) || /^jev(?:-|$)/.test(normalized);
}

export type SystemOneBackend =
  | "typesafe"
  | "openrouter"
  | "cloudflare"
  | "ollama-local"
  | "subq"
  | "opencode-systemone"
  | "opencode-go"
  | "command-code"
  | "gemini"
  | "custom";

export interface SystemOneTarget {
  backend: SystemOneBackend;
  /** Provider or custom node id used for credential lookup. */
  provider: string;
  /** Model id forwarded upstream (gateway prefix stripped). */
  upstreamModel: string;
  /**
   * Empty for "cloudflare" (the URL needs the connection's account id) and for
   * "ollama-local" (the URL is the connection's base URL).
   */
  upstreamUrl: string;
}

function resolveCloudflareTarget(model: string): SystemOneTarget | null | undefined {
  const prefix = CLOUDFLARE_SYSTEMONE_PREFIXES.find((p) => model.startsWith(p));
  if (!prefix) return undefined;
  const id = model.slice(prefix.length);
  const upstreamModel = Object.hasOwn(CLOUDFLARE_SYSTEMONE_MODELS, id)
    ? CLOUDFLARE_SYSTEMONE_MODELS[id]
    : undefined;
  if (!upstreamModel) return null;
  return {
    backend: "cloudflare",
    provider: CLOUDFLARE_SYSTEMONE_PROVIDER_ID,
    upstreamModel,
    upstreamUrl: "",
  };
}

function resolveOllamaLocalTarget(model: string): SystemOneTarget | null | undefined {
  if (!model.startsWith(OLLAMA_LOCAL_SYSTEMONE_PREFIX)) return undefined;
  const id = model.slice(OLLAMA_LOCAL_SYSTEMONE_PREFIX.length);
  if (!OLLAMA_LOCAL_MODEL_ID.test(id) || id.includes("..")) return null;
  return {
    backend: "ollama-local",
    provider: OLLAMA_LOCAL_SYSTEMONE_PROVIDER_ID,
    upstreamModel: id,
    upstreamUrl: "",
  };
}

/**
 * Resolve the request model to a backend. Pure — unit-tested directly.
 *
 * `openrouter/…` explicitly picks the OpenRouter alpha decisions endpoint and
 * may name any decisions-capable vendor id (`typesafe/jev-1.13`,
 * `inception/mercury-decide:free`, …). `typesafe/…` and bare `jev-*` aliases
 * route natively; versioned aliases (jev-1.13, jev-1.14, …) are forwarded
 * verbatim even though only `jev-latest`/`jev-preview` are advertised —
 * upstream accepts unlisted jev-* versions (#13987 Part 1).
 */
export function resolveSystemOneTarget(model: string | undefined): SystemOneTarget | null {
  const trimmed = (model ?? "").trim();
  if (!trimmed || trimmed === TYPESAFE_SYSTEMONE_DEFAULT_MODEL) {
    return {
      backend: "typesafe",
      provider: TYPESAFE_SYSTEMONE_PROVIDER_ID,
      upstreamModel: trimmed || TYPESAFE_SYSTEMONE_DEFAULT_MODEL,
      upstreamUrl: TYPESAFE_SYSTEMONE_URL,
    };
  }
  if (trimmed.startsWith("typesafe/")) {
    return {
      backend: "typesafe",
      provider: TYPESAFE_SYSTEMONE_PROVIDER_ID,
      upstreamModel: trimmed.slice("typesafe/".length),
      upstreamUrl: TYPESAFE_SYSTEMONE_URL,
    };
  }
  if (trimmed.startsWith("openrouter/")) {
    return {
      backend: "openrouter",
      provider: OPENROUTER_DECISIONS_PROVIDER_ID,
      upstreamModel: trimmed.slice("openrouter/".length),
      upstreamUrl: OPENROUTER_DECISIONS_URL,
    };
  }
  const cloudflare = resolveCloudflareTarget(trimmed);
  if (cloudflare !== undefined) return cloudflare;
  const ollamaLocal = resolveOllamaLocalTarget(trimmed);
  if (ollamaLocal !== undefined) return ollamaLocal;
  if (trimmed === `${SUBQ_SYSTEMONE_PROVIDER_ID}/${SUBQ_SYSTEMONE_MODEL.id}`) {
    return {
      backend: "subq",
      provider: SUBQ_SYSTEMONE_PROVIDER_ID,
      upstreamModel: SUBQ_SYSTEMONE_MODEL.id,
      upstreamUrl: SUBQ_SYSTEMONE_URL,
    };
  }
  if (trimmed.startsWith(OPENCODE_SYSTEMONE_PREFIX)) {
    const id = trimmed.slice(OPENCODE_SYSTEMONE_PREFIX.length);
    if (id !== OPENCODE_SYSTEMONE_MODEL.id) return null;
    return {
      backend: "opencode-systemone",
      provider: OPENCODE_SYSTEMONE_PROVIDER_ID,
      upstreamModel: id,
      upstreamUrl: OPENCODE_SYSTEMONE_URL,
    };
  }
  // Go can serve unlisted model versions. The id travels only in the JSON body.
  if (trimmed.startsWith(OPENCODE_GO_PREFIX)) {
    const id = trimmed.slice(OPENCODE_GO_PREFIX.length);
    if (
      !OPENCODE_GO_MODEL_ID.test(id) ||
      id.includes("..") ||
      id.includes("//") ||
      id.endsWith("/")
    )
      return null;
    return {
      backend: "opencode-go",
      provider: "opencode-go",
      upstreamModel: id,
      upstreamUrl: "https://opencode.ai/zen/go/v1/systemone",
    };
  }
  if (trimmed === `gemini/${GEMINI_DECISION_MODEL}`) {
    return {
      backend: "gemini",
      provider: "gemini",
      upstreamModel: GEMINI_DECISION_MODEL,
      upstreamUrl: "https://generativelanguage.googleapis.com/v1beta/decisions",
    };
  }
  if (trimmed.startsWith(COMMAND_CODE_SYSTEMONE_PREFIX)) {
    const id = trimmed.slice(COMMAND_CODE_SYSTEMONE_PREFIX.length);
    if (!isCommandCodeJevModel(id)) return null;
    return {
      backend: "command-code",
      provider: COMMAND_CODE_SYSTEMONE_PROVIDER_ID,
      upstreamModel: id,
      upstreamUrl: COMMAND_CODE_SYSTEMONE_URL,
    };
  }
  if (/^jev[-/]/i.test(trimmed)) {
    return {
      backend: "typesafe",
      provider: TYPESAFE_SYSTEMONE_PROVIDER_ID,
      upstreamModel: trimmed,
      upstreamUrl: TYPESAFE_SYSTEMONE_URL,
    };
  }
  return null;
}
