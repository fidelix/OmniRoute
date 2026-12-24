/** Real System One route and SQLite combo/key policies; vendor HTTP is scripted. */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const comboExample = JSON.parse(
  fs.readFileSync(
    new URL("../../examples/quickstart/decisions-combo.json", import.meta.url),
    "utf8"
  )
);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "systemone-combo-"));
process.env.DATA_DIR = dir;
process.env.SYSTEMONE_GEMINI_BACKEND_ENABLED = "true";
process.env.API_KEY_SECRET = "systemone-combo-test-secret";
const core = await import("../../src/lib/db/core.ts");
const providers = await import("../../src/lib/db/providers.ts");
const combos = await import("../../src/lib/db/combos.ts");
const keys = await import("../../src/lib/db/apiKeys.ts");
const { setRateLimiterTestMode } = await import("../../src/shared/utils/rateLimiter.ts");
const { clearAllModelLockouts, clearProviderFailure } =
  await import("../../open-sse/services/accountFallback.ts");
const { POST } = await import("../../src/app/api/v1/systemone/route.ts");
const { GET } = await import("../../src/app/api/v1/systemone/models/route.ts");
setRateLimiterTestMode(true);
const originalFetch = globalThis.fetch;
const FREE = "opencode-systemone/jev-1.13-free";
const GO = "opencode-go/jev-1.14";
const PAID = "command-code/typesafe/jev";
const GEMINI = "gemini/gemini-decision-1";
const ORDER = [FREE, GO, PAID, GEMINI];
const URLS = [
  "https://opencode.ai/inference/systemone/v1/systemone",
  "https://opencode.ai/zen/go/v1/systemone",
  "https://api.commandcode.ai/provider/v1/systemone",
  "https://generativelanguage.googleapis.com/v1beta/decisions",
];
const UPSTREAM_MODELS = ["jev-1.13-free", "jev-1.14", "typesafe/jev", "gemini-decision-1"];
const BODY = {
  model: "decisions",
  state: "Customer charged twice",
  questions: {
    team: {
      type: "choice",
      instructions: "Choose department",
      criteria: { billing: "Refunds", support: "Bugs" },
    },
  },
};
const ANSWERS = {
  team: {
    type: "choice",
    choice: "billing",
    confidence: 1,
    probabilities: { billing: 1, support: 0 },
  },
};
type Call = { url: string; headers: Headers; body: Record<string, unknown> };
let calls: Call[] = [];
const connectionIds: string[] = [];
const { updatePricing } = await import("../../src/lib/db/settings/pricing.ts");
const { createComboSchema } = await import("../../src/shared/validation/schemas/combo.ts");
function script(reply: (call: Call, init: RequestInit) => Response | Promise<Response>) {
  calls = [];
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    if (init.method !== "POST" || !URLS.includes(String(input)))
      return Response.json({ error: "No quota probe fixture" }, { status: 503 });
    const call = {
      url: String(input),
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)),
    };
    calls.push(call);
    return reply(call, init);
  }) as typeof fetch;
}
function success(call: Call) {
  return Response.json({
    model: call.body.model,
    answers: ANSWERS,
    usage: { input_tokens: 1000, output_tokens: 0 },
  });
}
function request(key?: string, signal?: AbortSignal, body: unknown = BODY) {
  return new Request("http://localhost/v1/systemone", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
}
test.before(async () => {
  await core.ensureDbInitialized();
  for (const [provider, apiKey] of [
    ["opencode-go", "go-test-key"],
    ["command-code", "cc-test-key"],
    ["gemini", "gemini-test-key"],
  ]) {
    const connection = await providers.createProviderConnection({
      provider,
      name: provider,
      authType: "apikey",
      apiKey,
      isActive: true,
    });
    assert.ok(connection);
    connectionIds.push(String(connection.id));
  }
  await updatePricing({ gemini: { "gemini-decision-1": { input: 0.5, output: 2 } } });
  const combo = createComboSchema.parse(comboExample);
  assert.equal(combo.name, "decisions");
  assert.equal(combo.strategy, "fill-first");
  assert.deepEqual(
    combo.models,
    ORDER.map((model) => ({ kind: "model", model, weight: 0 }))
  );
  await combos.createCombo(combo);
  for (const model of ["openrouter/openai/gpt-4o", "ollama-local/llama3", "opencode-go/glm-5.2"]) {
    await combos.createCombo({
      name: `chat-${model.split("/")[0]}`,
      strategy: "fill-first",
      models: [{ model }],
    });
  }
});
test.beforeEach(async (t) => {
  assert.ok("mock" in t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-21T18:00:00Z") });
  clearAllModelLockouts();
  for (const model of ORDER) clearProviderFailure(model.split("/")[0]);
  for (const id of connectionIds) {
    await providers.updateProviderConnection(id, {
      isActive: true,
      testStatus: "active",
      rateLimitedUntil: null,
    });
  }
});
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});
test.after(async () => {
  const { closeCallLogSaves } = await import("../../src/lib/usage/callLogs.ts");
  try {
    await closeCallLogSaves();
  } finally {
    core.resetDbInstance();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fill-first returns actual free Jev answers, no paid call or Authorization, zero cost", async () => {
  script(success);
  const response = await POST(request());
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual((await response.json()).answers, ANSWERS);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://opencode.ai/inference/systemone/v1/systemone");
  assert.equal(calls[0].headers.get("authorization"), null);
  assert.deepEqual(calls[0].body, {
    model: "jev-1.13-free",
    state: BODY.state,
    questions: BODY.questions,
  });
  assert.equal(Number(response.headers.get("X-OmniRoute-Response-Cost")), 0);
});
for (const failure of ["503", "429", "malformed"] as const) {
  test(`free ${failure} tries Go before CommandCode and persists the winning cost`, async () => {
    script((call) => {
      if (call.url === URLS[0]) {
        return failure === "malformed"
          ? Response.json({ answers: [] })
          : Response.json(
              { error: "Free unavailable" },
              { status: Number(failure), headers: { "retry-after": "30" } }
            );
      }
      if (call.url === URLS[1]) return Response.json({ error: "Go unavailable" }, { status: 503 });
      return success(call);
    });
    const response = await POST(request());
    assert.equal(response.status, 200, await response.clone().text());
    const payload = await response.json();
    assert.deepEqual(payload.answers, ANSWERS, JSON.stringify(payload));
    assert.deepEqual(
      calls.map((call) => call.body.model),
      UPSTREAM_MODELS.slice(0, 3)
    );
    assert.deepEqual(
      calls.map((call) => call.url),
      URLS.slice(0, 3)
    );
    assert.equal(calls[2].headers.get("authorization"), "Bearer cc-test-key");
    assert.deepEqual(calls[2].body, {
      model: "typesafe/jev",
      state: BODY.state,
      questions: BODY.questions,
    });
    assert.equal(response.headers.get("X-OmniRoute-Provider"), "cmd");
    assert.ok(
      Math.abs(Number(response.headers.get("X-OmniRoute-Response-Cost")) - 0.00004) < 1e-12
    );
    // Upstream handler logs every attempt to call_logs (usage_history rows are
    // key-budget accounting and need an API-key identity, which this request
    // lacks); poll briefly because the log write is fire-and-forget.
    const db = core.getDbInstance();
    let row: { tokens_in: number } | undefined;
    for (let i = 0; i < 50 && !row; i++) {
      row = db
        .prepare(
          `SELECT tokens_in FROM call_logs WHERE provider = 'command-code' AND path = '/v1/systemone' ORDER BY rowid DESC LIMIT 1`
        )
        .get() as { tokens_in: number } | undefined;
      if (!row) await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(row, "expected a command-code call_logs row");
    assert.equal(row.tokens_in, 1000);
  });
}
test("free quota exhaustion stops at Go when it answers a normal System One request", async () => {
  script((call) =>
    call.url === URLS[0]
      ? Response.json({ error: "Quota exhausted" }, { status: 429 })
      : success(call)
  );
  const response = await POST(request());
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(
    calls.map((call) => call.url),
    URLS.slice(0, 2)
  );
  assert.equal(calls[1].headers.get("authorization"), "Bearer go-test-key");
  assert.deepEqual(calls[1].body, {
    model: "jev-1.14",
    state: BODY.state,
    questions: BODY.questions,
  });
  assert.deepEqual(await response.json(), {
    model: "jev-1.14",
    answers: ANSWERS,
    usage: { input_tokens: 1000, output_tokens: 0, cost: 0 },
  });
});

test("decision token headers match only the winning usage after failover", async () => {
  const usage = { input_tokens: 23, output_tokens: 4 };
  script((call) =>
    call.url === URLS[0]
      ? Response.json({ answers: ANSWERS, usage: { input_tokens: 91 } })
      : Response.json({ answers: ANSWERS, usage: { ...usage, prompt_tokens: 99 } })
  );
  const response = await POST(request());
  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    URLS.slice(0, 2)
  );
  const payload = await response.json();
  assert.equal(payload.usage.input_tokens, usage.input_tokens);
  assert.equal(payload.usage.output_tokens, usage.output_tokens);
  assert.equal(response.headers.get("X-OmniRoute-Model"), UPSTREAM_MODELS[1]);
  assert.deepEqual(
    [response.headers.get("X-OmniRoute-Tokens-In"), response.headers.get("X-OmniRoute-Tokens-Out")],
    [String(usage.input_tokens), String(usage.output_tokens)]
  );
});

test("decisions reaches Gemini last, maps state to input and uses the configured model price", async () => {
  script((call) => {
    switch (call.url) {
      case URLS[0]:
        return Response.json({ error: "Quota exhausted" }, { status: 429 });
      case URLS[1]:
        return Response.json({ error: "Unavailable" }, { status: 503 });
      case URLS[2]:
        return Response.json({ answers: {} });
      default:
        return Response.json({
          model: "models/gemini-decision-1",
          answers: ANSWERS,
          usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10 },
        });
    }
  });
  const state = { messages: [{ role: "user", content: BODY.state }] };
  const response = await POST(request(undefined, undefined, { ...BODY, state, input: "ignored" }));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(
    calls.map((call) => call.url),
    URLS
  );
  assert.deepEqual(
    calls.map((call) => call.body.model),
    UPSTREAM_MODELS
  );
  assert.equal(calls[3].headers.get("x-goog-api-key"), "gemini-test-key");
  assert.equal(calls[3].headers.get("authorization"), null);
  assert.deepEqual(calls[3].body, {
    model: "gemini-decision-1",
    input: JSON.stringify(state),
    questions: BODY.questions,
  });
  assert.equal(response.headers.get("X-OmniRoute-Provider"), "gemini");
  assert.ok(Math.abs(Number(response.headers.get("X-OmniRoute-Response-Cost")) - 0.00052) < 1e-12);
  const payload = await response.json();
  assert.equal(payload.model, "gemini-decision-1");
  assert.deepEqual(payload.answers, ANSWERS);
  assert.equal(payload.usage.input_tokens, 1000);
  assert.equal(payload.usage.output_tokens, 10);
});

test("Go accepts unlisted native model ids", async () => {
  script(success);
  for (const id of ["jev-latest", "jev-1.15", "other-decision-v2"]) {
    const response = await POST(
      request(undefined, undefined, { ...BODY, model: `opencode-go/${id}` })
    );
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(calls.at(-1)?.url, URLS[1]);
    assert.deepEqual(calls.at(-1)?.body, {
      model: id,
      state: BODY.state,
      questions: BODY.questions,
    });
  }
});

test("direct Gemini sends a string input and honors upstream cost", async () => {
  const usage = { input_tokens: 123, output_tokens: 1, cost: 0.02 };
  script(() => Response.json({ answers: ANSWERS, usage }));
  const response = await POST(request(undefined, undefined, { ...BODY, model: GEMINI }));
  assert.equal(response.status, 200);
  assert.deepEqual(
    calls.map((call) => call.url),
    [URLS[3]]
  );
  assert.deepEqual(calls[0].body, {
    model: UPSTREAM_MODELS[3],
    input: BODY.state,
    questions: BODY.questions,
  });
  assert.deepEqual(await response.json(), { model: UPSTREAM_MODELS[3], answers: ANSWERS, usage });
});

test("direct Go and Gemini redact upstream errors and preserve Retry-After", async () => {
  for (const [model, key] of [
    [GO, "go-test-key"],
    [GEMINI, "gemini-test-key"],
  ]) {
    script(() =>
      Response.json(
        { error: { message: `Quota exhausted: ${key}` } },
        { status: 429, headers: { "Retry-After": "30" } }
      )
    );
    const response = await POST(request(undefined, undefined, { ...BODY, model }));
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "30");
    assert.ok(!(await response.text()).includes(key));
  }
});

test("a missing Go connection skips to CommandCode without attempting Gemini", async () => {
  await providers.updateProviderConnection(connectionIds[0], { isActive: false });
  script((call) =>
    call.url === URLS[0] ? Response.json({ error: "Busy" }, { status: 503 }) : success(call)
  );
  const response = await POST(request());
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(
    calls.map((call) => call.url),
    [URLS[0], URLS[2]]
  );
});

test(
  "a timed-out free attempt is aborted before Go and the next request starts free",
  { timeout: 6000 },
  async () => {
    let aborted = false;
    script((call, init) => {
      if (call.url !== URLS[0]) {
        assert.ok(aborted);
        return success(call);
      }
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(init.signal?.reason);
          },
          { once: true }
        );
      });
    });
    const response = await POST(request());
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(
      calls.map((call) => call.url),
      URLS.slice(0, 2)
    );
    script(success);
    assert.equal((await POST(request())).status, 200);
    assert.deepEqual(
      calls.map((call) => call.url),
      [URLS[0]]
    );
  }
);

// Each invalid fixture starts with an independent breaker state (beforeEach).
for (const invalid of [
  { probabilities: undefined },
  { probabilities: { billing: 1 } },
  { probabilities: { billing: 1, support: 0, other: 0 } },
  { probabilities: { billing: 1, other: 0 } },
  { probabilities: { billing: "1", support: 0 } },
  { probabilities: { billing: 1.1, support: -0.1 } },
  { probabilities: { billing: 0.5, support: 0.1 } },
  { probabilities: { billing: 0.51, support: 0.500002 } },
  { probabilities: { billing: 0.497, support: 0.503 } },
  { probabilities: { billing: 0.1, support: 0.9 } },
  { choice: "other" },
  { confidence: 1.5 },
]) {
  test(`choice fails over for invalid alternative or probability: ${JSON.stringify(invalid)}`, async () => {
    script((call) =>
      call.url === URLS[0]
        ? Response.json({
            model: call.body.model,
            answers: { team: { ...ANSWERS.team, ...invalid } },
            usage: { input_tokens: 10, output_tokens: 2 },
          })
        : success(call)
    );
    const response = await POST(request());
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(
      calls.map((call) => call.url),
      URLS.slice(0, 2)
    );
    assert.deepEqual((await response.json()).answers, ANSWERS);
  });
}

for (const usage of [
  undefined,
  null,
  {},
  { input_tokens: 1 },
  { output_tokens: 0 },
  { input_tokens: null, output_tokens: 0 },
  { input_tokens: 1, output_tokens: "0" },
  { input_tokens: -1, output_tokens: 1 },
  { input_tokens: 0, output_tokens: 0.5 },
  { input_tokens: 2147483647, output_tokens: 1 },
]) {
  test(`choice fails over without estimating tokens for usage: ${JSON.stringify(usage)}`, async () => {
    script((call) =>
      call.url === URLS[0]
        ? Response.json({ model: call.body.model, answers: ANSWERS, usage })
        : success(call)
    );
    const response = await POST(request());
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(
      calls.map((call) => call.url),
      URLS.slice(0, 2)
    );
    assert.deepEqual((await response.json()).usage, {
      input_tokens: 1000,
      output_tokens: 0,
      cost: 0,
    });
  });
}

test("valid zero usage, int32 limit, low confidence and ties are preserved", async () => {
  const answers = {
    team: {
      type: "choice",
      choice: "support",
      probabilities: { billing: 0.5, support: 0.5 },
      confidence: 0.42,
    },
  };
  for (const usage of [
    { input_tokens: 0, output_tokens: 0 },
    { input_tokens: 2147483646, output_tokens: 1 },
  ]) {
    script((call) => Response.json({ model: call.body.model, answers, usage }));
    const response = await POST(request());
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), {
      model: UPSTREAM_MODELS[0],
      answers,
      usage: { ...usage, cost: 0 },
    });
    assert.equal(calls.length, 1);
  }
});

test("all four missing usage fail closed, including partial Gemini metadata", async () => {
  script((call) =>
    Response.json({
      model: call.body.model,
      answers: ANSWERS,
      usageMetadata: { promptTokenCount: 99 },
    })
  );
  const response = await POST(request());
  assert.ok(response.status >= 500, await response.clone().text());
  assert.deepEqual(
    calls.map((call) => call.url),
    URLS
  );
  const payload = await response.json();
  assert.equal(payload.usage, undefined);
  assert.equal(payload.answers, undefined);
});

test("rounded distributions and non-allow outcomes stop at the first valid provider", async () => {
  const questions = {
    policy: { type: "choice", criteria: { allow: "Proceed", confirm: "Ask", block: "Block" } },
  };
  for (const [choice, probabilities] of [
    ["confirm", { allow: 0.335, confirm: 0.33, block: 0.33 }],
    ["block", { allow: 0.33, confirm: 0.33, block: 0.33 }],
    ["allow", { allow: 0.4, confirm: 0.3, block: 0.3 }],
  ] as const) {
    const answers = { policy: { type: "choice", choice, probabilities } };
    script((call) =>
      Response.json({
        model: call.body.model,
        answers,
        usage: { input_tokens: 7, output_tokens: 0 },
      })
    );
    const response = await POST(request(undefined, undefined, { ...BODY, questions }));
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual((await response.json()).answers, answers);
    assert.equal(calls.length, 1);
  }
});

// Opt in with SYSTEMONE_SDK_CONTRACT=1 and NODE_PATH pointing at the consumer's
// node_modules. Both HTTP hops stay in process; the SDK is not a proxy dependency.
if (process.env.SYSTEMONE_SDK_CONTRACT === "1") {
  test("real @ai-sdk/typesafe-ai 3.0.50: doDecide → decisions → normalized winner or failure", async () => {
    const require = createRequire(import.meta.url);
    const { createTypeSafeAi, VERSION } = await import(require.resolve("@ai-sdk/typesafe-ai"));
    assert.equal(VERSION, "3.0.50");
    const key = await keys.createApiKey("SDK contract", "offline-sdk");
    const requests: unknown[] = [];
    const transport = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      assert.equal(req.url, "https://omniroute.invalid/v1/systemone");
      assert.equal(req.method, "POST");
      requests.push(await req.clone().json());
      return POST(req);
    };
    const sdk = createTypeSafeAi({
      baseURL: "https://omniroute.invalid/v1",
      apiKey: key.key,
      fetch: transport,
    });
    const model = sdk.decisionModel("decisions");
    const id = "outra/ação 7";
    const state = { text: "classificar", tags: ["one", "two"] };
    const criteria = { allow: "Proceed", confirm: "Ask", block: "Block" };
    const questions = {
      policy: { type: "choice", criteria, instructions: "Pick one" },
      [id]: { type: "choice", criteria: { "sim?": "Yes", "não!": "No" } },
    };
    const answer = {
      type: "choice",
      choice: "confirm",
      probabilities: { allow: 0.2, confirm: 0.55, block: 0.25 },
    };
    const answers = {
      policy: answer,
      [id]: {
        type: "choice",
        choice: "não!",
        probabilities: { "sim?": 0.05, "não!": 0.95 },
        confidence: 0.72,
      },
    };
    const decide = () =>
      model.doDecide({
        state: [{ type: "json", value: state }],
        questions,
        abortSignal: AbortSignal.timeout(8000),
      });
    script((call) => {
      const usage = { input_tokens: 11, output_tokens: 0 };
      if (call.url === URLS[0]) return Response.json({ answers, usage: { input_tokens: 11 } });
      if (call.url === URLS[1])
        return Response.json({
          answers: { ...answers, policy: { ...answer, probabilities: { confirm: 1 } } },
          usage,
        });
      if (call.url === URLS[2])
        return Response.json({
          answers: { ...answers, [id]: { ...answers[id], choice: "unknown" } },
          usage,
        });
      return Response.json({
        answers,
        usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 0 },
      });
    });
    const result = await decide();
    assert.deepEqual(requests, [{ model: "decisions", state, questions }]);
    assert.deepEqual(
      calls.map((call) => call.url),
      URLS
    );
    assert.deepEqual(calls[3].body, { model: UPSTREAM_MODELS[3], input: state, questions });
    assert.equal(result.response.modelId, UPSTREAM_MODELS[3]);
    assert.deepEqual(result.answers.policy, answer);
    assert.deepEqual(result.answers[id].probabilities, answers[id].probabilities);
    assert.deepEqual(result.usage, { inputTokens: 17, outputTokens: 0 });
    assert.equal(result.response.headers["x-omniroute-tokens-in"], "17");
    assert.equal(result.response.headers["x-omniroute-tokens-out"], "0");
    assert.deepEqual(result.providerMetadata.typesafe.confidence, { [id]: 0.72 });

    script(() => Response.json({ answers }));
    await assert.rejects(decide(), (err: { statusCode: number }) => err.statusCode >= 500);
    assert.equal(requests.length, 2);
    assert.deepEqual(
      calls.map((call) => call.url),
      URLS
    );
    const usageRows = core
      .getDbInstance()
      .prepare(
        "SELECT provider, tokens_input, tokens_output FROM usage_history WHERE api_key_id = ? AND success = 1"
      )
      .all(key.id);
    assert.deepEqual(usageRows, [{ provider: "gemini", tokens_input: 17, tokens_output: 0 }]);

    const block = {
      type: "choice",
      choice: "block",
      probabilities: { allow: 0.25, confirm: 0.3, block: 0.45 },
    };
    script(() =>
      Response.json({
        answers: { policy: block },
        usage: { input_tokens: 9, output_tokens: 2 },
      })
    );
    const text = await model.doDecide({
      state: [{ type: "text", text: BODY.state }],
      questions: { policy: questions.policy },
      abortSignal: AbortSignal.timeout(8000),
    });
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2], {
      model: "decisions",
      state: BODY.state,
      questions: { policy: questions.policy },
    });
    assert.deepEqual(
      calls.map((call) => call.url),
      [URLS[0]]
    );
    assert.equal(text.response.modelId, UPSTREAM_MODELS[0]);
    assert.deepEqual(text.answers.policy, block);
    assert.deepEqual(text.usage, { inputTokens: 9, outputTokens: 2 });
  });
}

test("missing, mismatched and incomplete answers cannot win a decision", async () => {
  script((call) => {
    const usage = { input_tokens: 3, output_tokens: 1 };
    if (call.url === URLS[0]) return Response.json({ usage, answers: { other: ANSWERS.team } });
    if (call.url === URLS[1])
      return Response.json({ usage, answers: { team: { type: "score", score: 0.4 } } });
    if (call.url === URLS[2])
      return Response.json({ usage, answers: { team: { type: "choice" } } });
    return Response.json({ usage, error: "No decision", answers: ANSWERS });
  });
  const response = await POST(request());
  assert.ok(response.status >= 500, await response.clone().text());
  assert.deepEqual(
    calls.map((call) => call.url),
    URLS
  );
});

test("invalid JSON and invalid state or questions are rejected before any vendor call", async () => {
  script(success);
  const invalidJson = new Request("http://localhost/v1/systemone", { method: "POST", body: "{" });
  for (const req of [
    invalidJson,
    request(undefined, undefined, { ...BODY, state: [] }),
    request(undefined, undefined, { ...BODY, questions: [] }),
    request(undefined, undefined, { ...BODY, questions: {} }),
    request(undefined, undefined, { ...BODY, questions: { team: null } }),
    ...["gemini/gemini-2.5-flash", "opencode-go/", "opencode-go/../bad", "opencode-go/bad id"].map(
      (model) => request(undefined, undefined, { ...BODY, model })
    ),
  ]) {
    assert.equal((await POST(req)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("connection allowlist skips anonymous free target and serves paid; denied combo makes no vendor call", async () => {
  const allowed = await keys.createApiKey("Paid only", "paid-only-machine");
  await keys.updateApiKeyPermissions(allowed.id, {
    allowedConnections: [connectionIds[1]],
    allowedEndpoints: ["decisions"],
  });
  script(success);
  const response = await POST(request(allowed.key));
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(
    calls.map((call) => call.body.model),
    ["typesafe/jev"]
  );
  const denied = await keys.createApiKey("Denied combo", "denied-combo-machine");
  await keys.updateApiKeyPermissions(denied.id, {
    modelAccessMode: "restricted",
    allowedModels: ["openai/gpt-4o"],
    allowedCombos: ["some-other-combo"],
  });
  calls = [];
  assert.equal((await POST(request(denied.key))).status, 403);
  assert.equal(calls.length, 0);
});
test("all four targets rate limited return 429 with Retry-After without repeats", async () => {
  script(() =>
    Response.json({ error: "Quota exhausted" }, { status: 429, headers: { "retry-after": "60" } })
  );
  const response = await POST(request());
  assert.equal(response.status, 429, await response.clone().text());
  assert.ok(
    Number(response.headers.get("Retry-After")) > 0,
    `headers=${JSON.stringify(Object.fromEntries(response.headers))} body=${await response.clone().text()}`
  );
  assert.deepEqual(
    calls.map((call) => call.url),
    URLS
  );
});
test("already aborted request never calls a vendor", async () => {
  script(success);
  const controller = new AbortController();
  controller.abort();
  const response = await POST(request(undefined, controller.signal));
  assert.equal(response.status, 499);
  assert.equal(calls.length, 0);
});
test("cancelling in flight aborts the upstream request without a paid fallback", async () => {
  const controller = new AbortController();
  let aborted = false;
  script((_call, init) => {
    controller.abort();
    aborted = init.signal?.aborted === true;
    throw new DOMException("Cancelled", "AbortError");
  });
  const response = await POST(request(undefined, controller.signal));
  assert.equal(aborted, true);
  assert.equal(response.status, 499);
  assert.deepEqual(
    calls.map((call) => call.url),
    [URLS[0]]
  );
});
test("System One catalog advertises free, paid and decision combo without vendor catalog requests", async () => {
  script(() => {
    throw new Error("Static catalogs must not call vendors");
  });
  const response = await GET(new Request("http://localhost/v1/systemone/models"));
  assert.equal(response.status, 200);
  const rows = (await response.json()).data;
  assert.deepEqual(
    rows.filter((row: { id: string }) => row.id.startsWith("chat-")),
    []
  );
  for (const id of [...ORDER, BODY.model]) {
    assert.equal(rows.find((row: { id: string }) => row.id === id)?.api_format, "systemone", id);
  }
  assert.equal(calls.length, 0);
  assert.ok(
    rows.every(
      (row: { supported_endpoints?: string[] }) =>
        !row.supported_endpoints ||
        row.supported_endpoints.includes("decisions") ||
        row.supported_endpoints.includes("systemone")
    )
  );
});
