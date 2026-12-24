/**
 * DBolt fork: OpenCode Free + CommandCode System One backends and the Jev ask
 * fallback chain (TypeSafe key -> keyless OpenCode Zen -> CommandCode), remade
 * from the prod 3.8.54-loopfix4 build onto upstream 3.8.56.
 */
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEST_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "omniroute-systemone-fork-"));
const ORIGINAL_DATA_DIR = process.env.DATA_DIR;
process.env.DATA_DIR = TEST_DATA_DIR;
const JEV_FLAG = "COMBO_JEV_STRATEGY_ENABLED";
const ORIGINAL_JEV_FLAG = process.env[JEV_FLAG];

const {
  resolveSystemOneTarget,
  isSystemOneBuiltinPrefix,
  isCommandCodeJevModel,
  nativeSystemOnePricing,
} = await import("../../open-sse/config/systemOneRegistry.ts");
const { evaluateSystemOneChoice } = await import("../../open-sse/services/typesafe/systemOne.ts");
const core = await import("../../src/lib/db/core.ts");
const providersDb = await import("../../src/lib/db/providers.ts");
const { createJevAsk } = await import("../../open-sse/services/combo/jevAsk.ts");

const noopLog = { info() {}, warn() {}, error() {}, debug() {} } as never;
const ANSWERS = {
  route: {
    type: "choice",
    choice: "billing",
    probabilities: { billing: 0.9, support: 0.1 },
    confidence: 0.95,
  },
};

test.afterEach(() => {
  if (ORIGINAL_JEV_FLAG === undefined) delete process.env[JEV_FLAG];
  else process.env[JEV_FLAG] = ORIGINAL_JEV_FLAG;
});

test.after(() => {
  core.resetDbInstance();
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = ORIGINAL_DATA_DIR;
  fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("registry resolves the OpenCode Free and CommandCode decisions backends", () => {
  assert.deepEqual(resolveSystemOneTarget("opencode-systemone/jev-1.13-free"), {
    backend: "opencode-systemone",
    provider: "opencode-systemone",
    upstreamModel: "jev-1.13-free",
    upstreamUrl: "https://opencode.ai/inference/systemone/v1/systemone",
  });
  assert.equal(resolveSystemOneTarget("opencode-systemone/jev-latest"), null);
  assert.deepEqual(resolveSystemOneTarget("command-code/typesafe/jev"), {
    backend: "command-code",
    provider: "command-code",
    upstreamModel: "typesafe/jev",
    upstreamUrl: "https://api.commandcode.ai/provider/v1/systemone",
  });
  assert.equal(
    resolveSystemOneTarget("command-code/typesafe/jev-1.14.0")?.upstreamModel,
    "typesafe/jev-1.14.0"
  );
  // Chat models on the same provider never resolve as decisions targets.
  assert.equal(resolveSystemOneTarget("command-code/claude-opus-4-7"), null);
  assert.ok(isSystemOneBuiltinPrefix("opencode-systemone"));
  assert.ok(isSystemOneBuiltinPrefix("command-code"));
  assert.ok(isCommandCodeJevModel("typesafe/jev"));
  assert.ok(isCommandCodeJevModel("typesafe/jev-1.14.0"));
});

test("published Jev pricing: free is zero, CommandCode and TypeSafe differ", () => {
  assert.deepEqual(nativeSystemOnePricing("opencode-systemone", "jev-1.13-free"), {
    input: 0,
    output: 0,
  });
  assert.deepEqual(nativeSystemOnePricing("command-code", "typesafe/jev"), {
    input: 0.04,
    output: 0,
  });
  assert.deepEqual(nativeSystemOnePricing("typesafe", "jev-1.13"), { input: 0.042, output: 0 });
  assert.equal(nativeSystemOnePricing("command-code", "claude-opus-4-7"), null);
});

test("evaluateSystemOneChoice allowKeyless sends no Authorization header", async () => {
  let seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> } | null =
    null;
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    seen = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    };
    return Response.json({ model: "jev-1.13-free", answers: ANSWERS, usage: {} });
  }) as typeof fetch;

  const result = await evaluateSystemOneChoice({
    apiKey: null,
    allowKeyless: true,
    baseUrl: "https://opencode.ai/zen",
    model: "jev-1.13-free",
    state: "customer charged twice",
    criteria: { billing: "Refunds", support: "Bugs" },
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.ok(seen);
  assert.equal(seen!.url, "https://opencode.ai/zen/v1/systemone");
  assert.equal(seen!.headers.Authorization, undefined);
  assert.equal(seen!.body.model, "jev-1.13-free");

  const noKey = await evaluateSystemOneChoice({
    apiKey: null,
    state: "s",
    criteria: { a: "A" },
    fetchImpl,
  });
  assert.deepEqual(noKey.ok, false);
  assert.equal(noKey.ok === false && noKey.reason, "missing_api_key");
});

type SeenCall = { url: string; authorization: string | null; model: string };

function scriptFetch(freeFails: boolean) {
  const calls: SeenCall[] = [];
  const fetchMock = mock.method(
    globalThis,
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body)) as { model?: string };
      calls.push({
        url,
        authorization: new Headers(init?.headers).get("authorization"),
        model: String(body.model),
      });
      if (freeFails && url.includes("opencode.ai")) {
        return Response.json({ error: "free unavailable" }, { status: 503 });
      }
      return Response.json({ model: body.model, answers: ANSWERS, usage: {} });
    }
  );
  return { calls, fetchMock };
}

test("jev ask falls back keyless OpenCode -> CommandCode when no TypeSafe key exists", async () => {
  process.env[JEV_FLAG] = "true";
  await core.ensureDbInitialized();
  await providersDb.createProviderConnection({
    provider: "command-code",
    authType: "apikey",
    apiKey: "cc-jev-fallback-test",
    name: "command-code-jev-fallback-test",
    isActive: true,
    testStatus: "active",
  });

  // Free gateway answers: exactly one keyless call, no CommandCode spend.
  {
    const { calls, fetchMock } = scriptFetch(false);
    try {
      const ask = createJevAsk({ log: noopLog });
      const result = await ask({
        state: "customer charged twice",
        criteria: { billing: "Refunds", support: "Bugs" },
      });
      assert.equal(result.ok, true);
      assert.deepEqual(calls, [
        {
          url: "https://opencode.ai/zen/v1/systemone",
          authorization: null,
          model: "jev-1.13-free",
        },
      ]);
    } finally {
      fetchMock.mock.restore();
    }
  }

  // Free gateway down: fail over to CommandCode with its Bearer key.
  {
    const { calls, fetchMock } = scriptFetch(true);
    try {
      const ask = createJevAsk({ log: noopLog });
      const result = await ask({
        state: "customer charged twice",
        criteria: { billing: "Refunds", support: "Bugs" },
      });
      assert.equal(result.ok, true);
      assert.deepEqual(calls, [
        {
          url: "https://opencode.ai/zen/v1/systemone",
          authorization: null,
          model: "jev-1.13-free",
        },
        {
          url: "https://api.commandcode.ai/provider/v1/systemone",
          authorization: "Bearer cc-jev-fallback-test",
          model: "typesafe/jev",
        },
      ]);
    } finally {
      fetchMock.mock.restore();
    }
  }
});
