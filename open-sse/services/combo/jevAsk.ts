/** Shared TypeSafe System One ask port for the Jev model and runtime-unit paths (opt-in). */

import { isRegisteredFeatureFlagEnabled } from "../../utils/registeredFeatureFlag.ts";
import {
  evaluateSystemOneChoice,
  TYPESAFE_PROVIDER_ID,
  type SystemOneChoiceResult,
  type SystemOneChoiceUnavailable,
} from "../typesafe/systemOne.ts";
import { COMMAND_CODE_SYSTEMONE_PROVIDER_ID } from "../../config/systemOneRegistry.ts";
import type { ComboLogger } from "./types.ts";
import type { JevAsk } from "./jevOrdering.ts";
import { getProviderCredentials } from "./autoStrategy.ts";
import { jevInstructionsSchema } from "./jevInstructions.ts";

/**
 * DBolt fork fallback chain (prod loopfix4, remade): when the operator has no
 * TypeSafe key, ask Jev through the keyless OpenCode Free gateway first and
 * fail over to the CommandCode Provider API. The free attempt only runs when
 * the API key carries no connection allowlist — a key scoped to specific
 * connections must not silently spend/route outside that scope.
 */
const OPENCODE_FREE_JEV_BASE_URL = "https://opencode.ai/zen";
const OPENCODE_FREE_JEV_MODEL = "jev-1.13-free";
const COMMAND_CODE_JEV_BASE_URL = "https://api.commandcode.ai/provider";
const COMMAND_CODE_JEV_MODEL = "typesafe/jev";

function cleanApiKey(credentials: unknown): string | null {
  const apiKey = (credentials as { apiKey?: unknown } | null)?.apiKey;
  return typeof apiKey === "string" && apiKey.trim().length > 0 ? apiKey : null;
}

type AskArgs = {
  state: string;
  criteria: Record<string, string | null>;
  instructions?: string;
  signal?: AbortSignal | null;
};

async function askViaFallbackChain(
  allowed: string[] | null,
  args: AskArgs
): Promise<SystemOneChoiceResult> {
  const commandCodeKey = cleanApiKey(
    await getProviderCredentials(COMMAND_CODE_SYSTEMONE_PROVIDER_ID, null, allowed)
  );
  if (!commandCodeKey) {
    // No fallback credential either: keep the native TypeSafe call shape so the
    // caller reports missing_api_key exactly as before the fork.
    return evaluateSystemOneChoice({ apiKey: null, ...args });
  }
  if (!allowed || allowed.length === 0) {
    const free = await evaluateSystemOneChoice({
      apiKey: null,
      allowKeyless: true,
      baseUrl: OPENCODE_FREE_JEV_BASE_URL,
      model: OPENCODE_FREE_JEV_MODEL,
      ...args,
    });
    if (free.ok) return free;
  }
  return evaluateSystemOneChoice({
    apiKey: commandCodeKey,
    baseUrl: COMMAND_CODE_JEV_BASE_URL,
    model: COMMAND_CODE_JEV_MODEL,
    ...args,
  });
}

export function createJevAsk(args: {
  apiKeyAllowedConnections?: string[] | null;
  instructions?: unknown;
  log: ComboLogger;
  signal?: AbortSignal | null;
}): JevAsk {
  return async ({ state, criteria }) => {
    // TypeSafe is a paid third-party call: it needs COMBO_JEV_STRATEGY_ENABLED, never just a
    // stored key. Off → no credential read, no request; the combo keeps the operator's order.
    if (!isRegisteredFeatureFlagEnabled("COMBO_JEV_STRATEGY_ENABLED")) {
      args.log.info("COMBO", "[jev] COMBO_JEV_STRATEGY_ENABLED is off; keeping preference order");
      return { ok: false, reason: "unavailable" };
    }
    try {
      const allowed = args.apiKeyAllowedConnections ?? null;
      const apiKey = cleanApiKey(
        await getProviderCredentials(TYPESAFE_PROVIDER_ID, null, allowed)
      );
      const instructions = jevInstructionsSchema.safeParse(args.instructions);
      const askArgs: AskArgs = {
        state,
        criteria,
        instructions: instructions.success ? instructions.data : undefined,
        signal: args.signal,
      };
      const result = apiKey
        ? await evaluateSystemOneChoice({ apiKey, ...askArgs })
        : await askViaFallbackChain(allowed, askArgs);
      if (result.ok) {
        return {
          ok: true,
          answer: {
            choice: result.choice,
            probabilities: result.probabilities,
            confidence: result.confidence,
          },
        };
      }
      // `strict: false` does not narrow the `ok` union, so name the unavailable variant.
      const unavailable = result as SystemOneChoiceUnavailable;
      if (unavailable.reason === "missing_api_key") {
        return { ok: false, reason: "missing_api_key" };
      }
      args.log.info("COMBO", `[jev] System One unavailable: ${unavailable.reason}`);
      return { ok: false, reason: "unavailable" };
    } catch (error) {
      args.log.warn(
        "COMBO",
        `[jev] System One call failed (non-fatal); falling open to user order: ${error instanceof Error ? error.name : "unknown error"}`
      );
      return { ok: false, reason: "unavailable" };
    }
  };
}
