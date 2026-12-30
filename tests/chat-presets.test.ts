import assert from "node:assert/strict";
import test from "node:test";
import { createAdapter, PowerSourceRouter } from "../src/router.js";

test("swapping chat presets switches hosts and keys and records the routed model", async (t) => {
  const env = process.env;
  process.env = { CHEAPER_INFERENCE_API_KEY: "paid", FREEAI_API_KEY: "free", OPENAI_API_KEY: "other" };
  t.after(() => { process.env = env; });
  const calls: Array<[string, string | null, string, number]> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push([url, new Headers(init.headers).get("Authorization"), body.model, body.messages.length]);
    return Response.json({
      model: body.model === "auto/chat:free" ? "routed-model" : body.model,
      choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
    });
  });

  const router = new PowerSourceRouter({
    agent: {
      name: "Test",
      activeProvider: "first",
      providers: {
        first: { kind: "cheaper-inference", model: "gpt-oss-20b" },
        second: { kind: "freeai", model: "auto/chat:free" },
        original: { kind: "openai", model: "example" },
      },
    },
  });
  await router.chat("session", "Hello");
  assert.equal(calls.length, 1);
  router.swapProvider("second", "session");
  const reply = await router.chat("session", "Next");
  assert.equal(reply.model, "routed-model");
  assert.equal(router.getSession("session")?.messages.at(-1)?.generatedBy?.model, "routed-model");
  router.swapProvider("original", "session");
  await router.chat("session", "Last");
  assert.deepEqual(calls, [
    ["https://api.cheaperinference.com/v1/chat/completions", "Bearer paid", "gpt-oss-20b", 2],
    ["https://www.freeai.com/api/v1/chat/completions", "Bearer free", "auto/chat:free", 4],
    ["https://api.openai.com/v1/chat/completions", "Bearer other", "example", 6],
  ]);
});

test("configured presets stay idle without a swap or explicit fallback", async (t) => {
  const env = process.env;
  process.env = { CHEAPER_INFERENCE_API_KEY: "paid", FREEAI_API_KEY: "free" };
  t.after(() => { process.env = env; });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
  const router = new PowerSourceRouter({
    agent: {
      name: "Test",
      activeProvider: "primary",
      providers: {
        primary: { kind: "openai", model: "example" },
        paid: { kind: "cheaper-inference", model: "gpt-oss-20b" },
        free: { kind: "freeai", model: "auto/chat:free" },
      },
    },
  });
  await assert.rejects(router.chat("session", "Hello"), /Missing API key for OpenAI/);
  assert.equal(router.getActiveProvider(), "primary");
  assert.equal(fetch.mock.callCount(), 0);
});

for (const kind of ["cheaper-inference", "freeai"] as const) {
  test(`${kind} refuses stale credentials and endpoints before sending a request`, async (t) => {
    const env = process.env;
    process.env = { OPENAI_API_KEY: "other" };
    t.after(() => { process.env = env; });
    const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
    const config = { kind, model: "example" };
    assert.throws(() => createAdapter("test", { ...config, baseURL: "https://other.example" }), /baseURL/);
    assert.throws(() => createAdapter("test", { ...config, apiKeyEnv: "OPENAI_API_KEY" }), /API_KEY/);
    assert.throws(() => createAdapter("test", { ...config, apiKey: "stale" }), /API_KEY/);
    assert.throws(() => createAdapter("test", { ...config, headers: { authorization: "stale" } }), /headers/);
    const adapter = createAdapter("test", config);
    await assert.rejects(adapter.generate({ systemPrompt: "", messages: [] }), /Missing.*API_KEY/);
    assert.equal(fetch.mock.callCount(), 0);
  });
}
