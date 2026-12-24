/**
 * POST/GET handler for /v1/systemone (#13987). Credential selection, rate-limit
 * handling and usage logging mirror /v1/classify (Jina passthrough).
 */

import {
  handleSystemOneProxy,
  type SystemOneCredentials,
} from "@omniroute/open-sse/handlers/systemOne.ts";
import {
  isOpenRouterEuApiBaseUrl,
  OPENROUTER_EU_DECISION_MODEL,
  OPENROUTER_EU_DECISIONS_URL,
  resolveSystemOneTarget,
  type SystemOneTarget,
} from "@omniroute/open-sse/config/systemOneRegistry.ts";
import {
  getProviderCredentialsWithQuotaPreflight,
  clearRecoveredProviderState,
} from "@/sse/services/auth";
import { withInjectionGuard } from "@/middleware/promptInjectionGuard";
import { errorResponse, sanitizeErrorMessage } from "@omniroute/open-sse/utils/error.ts";
import { HTTP_STATUS } from "@omniroute/open-sse/config/constants.ts";
import { enforceApiKeyPolicy } from "@/shared/utils/apiKeyPolicy";
import {
  runWithCallLogApiKeyContext,
  toCallLogApiKeyContext,
} from "@/lib/usage/callLogApiKeyContext";
import { recordBill, recordSpecialtyRequestUsage } from "@/lib/usage/specialtyRequestAccounting";
import {
  createComboTargetKeyGate,
  isKeyScopeBlockedCredentials,
  keyScopeBlockedResponse,
  narrowConnectionScope,
  resolveKeyConnectionScope,
} from "@/sse/services/keyConnectionScope";
import { v1SystemOneSchema } from "@/shared/validation/schemas";
import { isValidationFailure, validateBody } from "@/shared/validation/helpers";
import {
  isAllRateLimitedCredentials,
  rateLimitedProviderResponse,
} from "@/app/api/v1/_shared/rateLimit";
import { getSpecialtyModelsResponse } from "@/app/api/v1/_shared/specialtyCatalog";
import { buildOllamaSystemOneUrl } from "@/app/api/v1/_shared/systemOneOllamaUrl";
import { buildAlibabaSystemOneUrl } from "@/app/api/v1/_shared/systemOneAlibabaUrl";
import {
  isSystemOneCloudflareBackendEnabled,
  isSystemOneGeminiBackendEnabled,
  isSystemOneOllamaLocalBackendEnabled,
} from "@/shared/utils/featureFlags";
import { getCachedProviderNodes, getCachedRawProviderConnections } from "@/lib/db/readCache";
import { isOpenAICompatibleProvider } from "@/shared/constants/providers";
import { handleComboChat } from "@omniroute/open-sse/services/combo.ts";
import { getModelLockoutInfo } from "@omniroute/open-sse/services/accountFallback.ts";
import { getComboByName, getCombos } from "@/lib/db/combos";
import { getProviderConnections } from "@/lib/db/providers";
import { getCachedSettings } from "@/lib/db/readCache";
import * as log from "@/sse/utils/logger";
import {
  SYSTEM_ONE_NODE_ID_PREFIX,
  SYSTEM_ONE_NODE_TYPE,
} from "@/shared/constants/systemOneProvider";
import { systemOneNodePrefixSchema } from "@/shared/validation/schemas/provider";

function optionsResponse() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*",
    },
  });
}

/** A unified-catalog row served by /v1/systemone (type "decisions"). */
export function isSystemOneCatalogModel(model: Record<string, unknown>): boolean {
  if (model.type === "decisions") return true;
  const endpoints = model.supported_endpoints;
  return Array.isArray(endpoints) && endpoints.includes("decisions");
}

/** Decisions models advertised by the unified catalog (type "decisions"). */
export function systemOneModelsGet(pathname: string) {
  return (request?: Request) =>
    getSpecialtyModelsResponse(request, pathname, isSystemOneCatalogModel);
}

/** Model id travels only in the JSON body. Reject path-like or oversized ids anyway. */
const CUSTOM_SYSTEM_ONE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

function readCustomUpstreamModel(model: string): { prefix: string; upstreamModel: string } | null {
  const separator = model.indexOf("/");
  if (separator < 0) return null;
  const prefix = model.slice(0, separator);
  const upstreamModel = model.slice(separator + 1).trim();
  if (
    !upstreamModel ||
    upstreamModel.includes("..") ||
    !CUSTOM_SYSTEM_ONE_MODEL.test(upstreamModel) ||
    !systemOneNodePrefixSchema.safeParse(prefix).success
  ) {
    return null;
  }
  return { prefix, upstreamModel };
}

export async function resolveConfiguredSystemOneTarget(
  model: string
): Promise<SystemOneTarget | null> {
  const parsed = readCustomUpstreamModel(model);
  if (!parsed) return null;

  const nodes = await getCachedProviderNodes();
  const normalizedPrefix = parsed.prefix.toLowerCase();
  const matches = nodes.filter(
    (node) => String(node?.prefix ?? "").toLowerCase() === normalizedPrefix
  );
  if (matches.length !== 1) return null;
  const node = matches[0];
  // Reuse a regional OpenRouter chat connection, but only for the supported
  // Decisions model and only at the fixed EU Decisions URL.
  if (
    node?.type === "openai-compatible" &&
    node.apiType === "chat" &&
    isOpenAICompatibleProvider(node.id) &&
    parsed.upstreamModel === OPENROUTER_EU_DECISION_MODEL &&
    isOpenRouterEuApiBaseUrl(node.baseUrl)
  ) {
    return {
      backend: "openrouter-eu",
      provider: node.id,
      upstreamModel: parsed.upstreamModel,
      upstreamUrl: OPENROUTER_EU_DECISIONS_URL,
    };
  }
  if (node?.type !== SYSTEM_ONE_NODE_TYPE) return null;
  if (typeof node.id !== "string" || !node.id.startsWith(SYSTEM_ONE_NODE_ID_PREFIX)) return null;
  if (typeof node.baseUrl !== "string" || !node.baseUrl) return null;
  return {
    backend: "custom",
    provider: node.id,
    upstreamModel: parsed.upstreamModel,
    upstreamUrl: node.baseUrl,
  };
}

const OPT_IN_SYSTEMONE_BACKENDS: Partial<
  Record<SystemOneTarget["backend"], { label: string; flag: string; isEnabled: () => boolean }>
> = {
  cloudflare: {
    label: "Cloudflare Workers AI",
    flag: "SYSTEMONE_CLOUDFLARE_BACKEND_ENABLED",
    isEnabled: isSystemOneCloudflareBackendEnabled,
  },
  "ollama-local": {
    label: "local Ollama",
    flag: "SYSTEMONE_OLLAMA_LOCAL_BACKEND_ENABLED",
    isEnabled: isSystemOneOllamaLocalBackendEnabled,
  },
  gemini: {
    label: "Google Gemini Decisions",
    flag: "SYSTEMONE_GEMINI_BACKEND_ENABLED",
    isEnabled: isSystemOneGeminiBackendEnabled,
  },
};

/**
 * Decisions backend for the request model, or the 400 to return: unknown model,
 * or a Cloudflare (#16676), local Ollama (#14667), or Gemini Decisions model
 * while that backend's default-off flag is off.
 */
async function resolveEnabledTarget(
  model: string | undefined
): Promise<{ target: SystemOneTarget } | { rejection: Response }> {
  const target =
    resolveSystemOneTarget(model) ?? (await resolveConfiguredSystemOneTarget(model ?? ""));
  if (!target) {
    return {
      rejection: errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `Unknown decisions model: ${model ?? "(missing)"}. Use "nace/drex-max-v1.2" or ` +
          `"nace/drex-max-finance" for Drex, "typesafe/<model>", ` +
          `a bare jev-* alias, "openrouter/<vendor>/<model>" for OpenRouter-hosted decisions models, ` +
          `"subq/subq-snap-preview" for SubQ Decisions, ` +
          `"liquid/<model>" for Liquid AI (d1, d1.2, ...), ` +
          `"lunaroute/<model>" for LunaRoute, ` +
          `"gemini/gemini-decision-1" or "gemini/gemini-decision-2" for Google Gemini Decisions ` +
          `(needs the SYSTEMONE_GEMINI_BACKEND_ENABLED feature flag), ` +
          `"cloudflare-ai/<jev|clef|clef-flash>" for Cloudflare Workers AI ` +
          `(needs the SYSTEMONE_CLOUDFLARE_BACKEND_ENABLED feature flag), ` +
          `"alibaba/decision-model" for Alibaba DashScope decision models, ` +
          `or "ollama-local/<model>" for a local Ollama ` +
          `(needs the SYSTEMONE_OLLAMA_LOCAL_BACKEND_ENABLED feature flag), ` +
          `or "<prefix>/<model>" for a configured System One node.`
      ),
    };
  }
  const optIn = OPT_IN_SYSTEMONE_BACKENDS[target.backend];
  if (optIn && !optIn.isEnabled()) {
    return {
      rejection: errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `Decisions model ${model} needs the ${optIn.label} backend, which is off. ` +
          `Enable the ${optIn.flag} feature flag to use it.`
      ),
    };
  }
  return { target };
}

/**
 * Backends whose URL depends on the selected connection: `ollama-local` (#14667) posts
 * to that connection's base URL, never to a request field; `alibaba` posts to the
 * connection's DashScope host (general or a dedicated business space) rewritten to
 * `…/compatible-mode/v1/systemone`. For EU OpenRouter, verify the connection's base
 * URL without changing the fixed regional endpoint.
 */
function bindConnectionUrl(
  target: SystemOneTarget,
  credentials: SystemOneCredentials
): { target: SystemOneTarget } | { rejection: Response } {
  if (
    target.backend === "openrouter-eu" &&
    !isOpenRouterEuApiBaseUrl(credentials.providerSpecificData?.baseUrl)
  ) {
    return {
      rejection: errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        "The selected OpenRouter connection is not configured for the EU API"
      ),
    };
  }
  if (target.backend === "alibaba") {
    try {
      const upstreamUrl = buildAlibabaSystemOneUrl(credentials.providerSpecificData?.baseUrl);
      return { target: { ...target, upstreamUrl } };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return {
        rejection: errorResponse(
          HTTP_STATUS.BAD_REQUEST,
          `Invalid alibaba base URL: ${sanitizeErrorMessage(raw)}`
        ),
      };
    }
  }
  if (target.backend !== "ollama-local") return { target };
  try {
    const upstreamUrl = buildOllamaSystemOneUrl(credentials.providerSpecificData?.baseUrl);
    return { target: { ...target, upstreamUrl } };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return {
      rejection: errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `Invalid ollama-local base URL: ${sanitizeErrorMessage(raw)}`
      ),
    };
  }
}

/**
 * Gemini Decisions requires a stored `gemini` API-key connection (`x-goog-api-key`),
 * never OAuth connections or ambient `env:*` fallbacks.
 */
async function resolveGeminiApiKeyConnectionIds(provider: string): Promise<string[]> {
  const rawConnections = (await getCachedRawProviderConnections({
    provider,
    isActive: true,
  })) as Array<{ id?: unknown; authType?: unknown }>;
  return rawConnections
    .filter(
      (conn) =>
        typeof conn.id === "string" &&
        conn.id.length > 0 &&
        !conn.id.startsWith("env:") &&
        (!conn.authType || conn.authType === "apikey")
    )
    .map((conn) => conn.id as string);
}

async function resolveSystemOneAllowedConnections(
  target: SystemOneTarget,
  baseAllowed: string[] | null
): Promise<{ allowedConnections: string[] | null } | { rejection: Response }> {
  if (target.backend !== "gemini") return { allowedConnections: baseAllowed };
  const activeApiKeyIds = await resolveGeminiApiKeyConnectionIds(target.provider);
  if (activeApiKeyIds.length === 0) {
    return {
      rejection: errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `No active credentials for provider: ${target.provider}`
      ),
    };
  }
  return { allowedConnections: narrowConnectionScope(baseAllowed, activeApiKeyIds) };
}

function isDisallowedGeminiEnvCredential(target: SystemOneTarget, credentials: unknown): boolean {
  if (target.backend !== "gemini") return false;
  return String((credentials as { connectionId?: unknown } | null)?.connectionId ?? "").startsWith(
    "env:"
  );
}

async function recordSystemOneUsage(
  target: SystemOneTarget,
  identity: ReturnType<typeof toCallLogApiKeyContext>,
  usage: {
    provider: string;
    model: string;
    connectionId?: string | null;
    startTime: number;
    tokens: { input_tokens?: number; output_tokens?: number; cost_usd?: number };
  }
): Promise<void> {
  const geminiCostUsd =
    target.backend === "gemini" &&
    typeof usage.tokens.cost_usd === "number" &&
    Number.isFinite(usage.tokens.cost_usd) &&
    usage.tokens.cost_usd >= 0
      ? usage.tokens.cost_usd
      : undefined;
  await recordSpecialtyRequestUsage({
    ...identity,
    ...usage,
    ...(geminiCostUsd !== undefined ? { calculatedCostUsd: geminiCostUsd } : {}),
    endpoint: "/v1/systemone",
  });
  if (geminiCostUsd !== undefined && geminiCostUsd > 0) {
    recordBill(
      {
        ...identity,
        provider: usage.provider,
        model: usage.model,
        connectionId: usage.connectionId,
        startTime: usage.startTime,
      },
      geminiCostUsd,
      usage.tokens
    );
  }
}

async function lockedModelResponse(
  provider: string,
  model: string,
  allowed: string[] | null | undefined
): Promise<Response | null> {
  const active = (await getProviderConnections({ provider, isActive: true })).filter(
    (row: { id: string }) => !allowed || allowed.includes(row.id)
  );
  if (!active.length) return null;
  const locked = active.every((row: { id: string }) =>
    Boolean(getModelLockoutInfo(provider, row.id, model))
  );
  if (!locked) return null;
  return errorResponse(
    HTTP_STATUS.NOT_FOUND,
    `Model ${model} is not available on ${provider}: the upstream reported it missing`
  );
}

type DispatchIdentity = ReturnType<typeof toCallLogApiKeyContext>;

/**
 * One resolved decisions target: credential selection inside the key scope,
 * keyless dispatch for the OpenCode Free gateway, then the proxy. Shared by
 * the direct route and by combo attempts (connectionId pins one connection).
 */
async function dispatchResolvedTarget(args: {
  request: Request;
  body: Record<string, unknown>;
  model: string | null;
  target: SystemOneTarget;
  allowedConnections: string[] | null;
  identity: DispatchIdentity;
  signal?: AbortSignal | null;
  /** Combo attempts must answer every requested question before stopping failover. */
  validateAnswers?: boolean;
}): Promise<Response> {
  const { target } = args;
  if (args.signal?.aborted) {
    return errorResponse(499, "System One request aborted by caller");
  }
  // Keyless gateway + connection-scoped key: the free provider owns no
  // connections, so a scoped key can never legitimately reach it (the same
  // gate the Jev ask fallback applies). Fail the target so combos move on.
  if (
    target.backend === "opencode-systemone" &&
    args.allowedConnections &&
    args.allowedConnections.length > 0
  ) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `No active credentials for provider: ${target.provider}`
    );
  }

  const narrowed = await resolveSystemOneAllowedConnections(target, args.allowedConnections);
  if ("rejection" in narrowed) return narrowed.rejection;
  const credentials = await getProviderCredentialsWithQuotaPreflight(
    target.provider,
    null,
    narrowed.allowedConnections,
    target.upstreamModel
  );
  const keyless = target.backend === "opencode-systemone";
  if (isDisallowedGeminiEnvCredential(target, credentials)) {
    return errorResponse(
      HTTP_STATUS.BAD_REQUEST,
      `No active credentials for provider: ${target.provider}`
    );
  }
  if (!credentials && !keyless) {
    return (
      (await lockedModelResponse(
        target.provider,
        target.upstreamModel,
        narrowed.allowedConnections
      )) ??
      errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        `No active credentials for provider: ${target.provider}`
      )
    );
  }
  if (credentials) {
    if (isKeyScopeBlockedCredentials(credentials)) {
      return keyScopeBlockedResponse(target.provider, credentials);
    }
    if (isAllRateLimitedCredentials(credentials)) {
      return rateLimitedProviderResponse(target.provider, credentials);
    }
  }

  // The key-scope-blocked and all-rate-limited sentinels were refused above;
  // what is left is a real credential record (or none, for the keyless gateway).
  const bound = bindConnectionUrl(target, (credentials ?? {}) as SystemOneCredentials);
  if ("rejection" in bound) return bound.rejection;

  const response = await runWithCallLogApiKeyContext(args.identity, () =>
    handleSystemOneProxy({
      path: new URL(args.request.url).pathname,
      target: bound.target,
      body: args.body as Parameters<typeof handleSystemOneProxy>[0]["body"],
      credentials: (credentials ?? null) as SystemOneCredentials | null,
      requestedModel: args.model,
      signal: args.signal ?? undefined,
      validateAnswers: args.validateAnswers,
      recordUsage: (usage) => recordSystemOneUsage(target, args.identity, usage),
    })
  );
  if (response.ok && credentials) {
    await clearRecoveredProviderState(credentials);
  }
  return response;
}

/** Resolve a combo target model string, then dispatch it (fork combo serving). */
async function dispatchForModelString(
  request: Request,
  body: Record<string, unknown>,
  modelStr: string,
  args: {
    allowedConnections: string[] | null;
    connectionId?: string | null;
    identity: DispatchIdentity;
    signal?: AbortSignal | null;
  }
): Promise<Response> {
  if (args.signal?.aborted) {
    return errorResponse(499, "System One request aborted by caller");
  }
  const resolved = await resolveEnabledTarget(modelStr);
  if ("rejection" in resolved) return resolved.rejection;
  if (
    args.connectionId &&
    args.allowedConnections &&
    !args.allowedConnections.includes(args.connectionId)
  ) {
    return errorResponse(
      HTTP_STATUS.FORBIDDEN,
      "Combo account is outside the API key connection allowlist"
    );
  }
  return dispatchResolvedTarget({
    request,
    body,
    model: modelStr,
    target: resolved.target,
    allowedConnections: args.connectionId ? [args.connectionId] : args.allowedConnections,
    identity: args.identity,
    signal: args.signal ?? undefined,
    validateAnswers: true,
  });
}

// A fill-first decision must not promote a previous winner above a cheaper
// target, replay the set, or send a parallel or shadow request.
function decisionComboConfig(strategy: string, value: unknown): Record<string, unknown> {
  const config = value && typeof value === "object" ? { ...value } : {};
  if (strategy !== "fill-first") return config;
  return {
    ...config,
    disableSessionStickiness: true,
    evalRouting: { enabled: false },
    shadowRouting: { enabled: false },
    hedging: false,
    maxRetries: 0,
    maxSetRetries: 0,
    contextRequirements: { preferLargeContext: false },
    compositeTiers: undefined,
    nestedComboMode: "flatten",
  };
}

async function postHandler(request: Request): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body");
  }

  const validation = validateBody(v1SystemOneSchema, rawBody);
  if (isValidationFailure(validation)) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, validation.error.message);
  }
  const body = validation.data;
  const model = typeof body.model === "string" ? body.model.trim() : undefined;

  // A configured fill-first/priority alias can fail over across decisions backends.
  const combo = model ? await getComboByName(model) : null;
  if (combo && model) {
    if (combo.isActive === false) return errorResponse(404, "System One combo is disabled");
    const strategy = combo.strategy ?? "priority";
    if (strategy !== "fill-first" && strategy !== "priority") {
      return errorResponse(
        HTTP_STATUS.BAD_REQUEST,
        "System One combos support fill-first or priority"
      );
    }
    const policy = await enforceApiKeyPolicy(request, model);
    if (policy.rejection) return policy.rejection;
    const scope = await resolveKeyConnectionScope(policy.apiKeyInfo);
    if (scope.rejection) return scope.rejection;
    const identity = toCallLogApiKeyContext(policy.apiKeyInfo);
    const settings = await getCachedSettings();
    return handleComboChat({
      endpointCapability: "decisions",
      body: { model, stream: false },
      combo: {
        ...combo,
        name: model,
        models: Array.isArray(combo.models) ? combo.models : [],
        strategy,
        config: decisionComboConfig(strategy, combo.config),
      },
      allCombos: await getCombos(),
      settings:
        strategy === "fill-first" ? { ...settings, promptCacheAffinityEnabled: false } : settings,
      log,
      signal: request.signal,
      apiKeyAllowedConnections: scope.allowedConnections,
      isModelAvailable: createComboTargetKeyGate(policy, model),
      handleSingleModel: async (_attemptBody, modelStr, target) =>
        dispatchForModelString(request, body, modelStr, {
          allowedConnections: narrowConnectionScope(
            scope.allowedConnections,
            target && "allowedConnectionIds" in target ? target.allowedConnectionIds : null
          ),
          connectionId: target && "connectionId" in target ? target.connectionId : null,
          identity,
          signal: target?.modelAbortSignal
            ? AbortSignal.any([request.signal, target.modelAbortSignal])
            : request.signal,
        }),
    });
  }

  const resolved = await resolveEnabledTarget(model);
  if ("rejection" in resolved) return resolved.rejection;
  const { target } = resolved;

  const policyModel =
    target.backend === "gemini"
      ? `${target.provider}/${target.upstreamModel}`
      : (model ?? target.upstreamModel);
  const policy = await enforceApiKeyPolicy(request, policyModel);
  if (policy.rejection) return policy.rejection;

  // GHSA-3w2r: credential selection stays inside the key's connection scope,
  // the same scope /v1/classify and chat apply.
  const scope = await resolveKeyConnectionScope(policy.apiKeyInfo);
  if (scope.rejection) return scope.rejection;

  return dispatchResolvedTarget({
    request,
    body,
    model: model ?? null,
    target,
    allowedConnections: scope.allowedConnections,
    identity: toCallLogApiKeyContext(policy.apiKeyInfo),
    signal: request.signal,
  });
}

export function createSystemOneRouteHandlers(pathname: string) {
  return {
    OPTIONS: optionsResponse,
    GET: systemOneModelsGet(pathname),
    POST: withInjectionGuard(postHandler),
  };
}
