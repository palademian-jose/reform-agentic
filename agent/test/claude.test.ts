import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { normalizeRunConfig } from "../src/config.ts";
import { parsePlan, planFlow } from "../src/flowPlanner.ts";
import { proposePatchWithLlm, type PreviousAttempt } from "../src/llm.ts";
import { detectProvider } from "../src/models.ts";

interface Reply {
  text: string;
  stopReason?: string;
}

/** Answers like the Messages API and records what Reform sent. No key, no cost. */
async function fakeClaude(t: TestContext, replies: Reply[]) {
  const requests: Array<{ body: any; beta: string | undefined }> = [];
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, beta: request.headers["anthropic-beta"] as string | undefined });
    const { text, stopReason = "end_turn" } = replies[Math.min(requests.length, replies.length) - 1];
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const saved = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.ANTHROPIC_API_KEY = "test-key";
  t.after(() => {
    process.env.ANTHROPIC_BASE_URL = saved.url ?? "";
    process.env.ANTHROPIC_API_KEY = saved.key ?? "";
    server.close();
  });
  return requests;
}

const config = normalizeRunConfig({ goal: "Save the form", llmProvider: "anthropic", model: "" });
const evidence = { consoleErrors: [], networkFailures: [], domNotes: [] };
const proposal = JSON.stringify({
  root_cause: "cause",
  rationale: "why",
  confidence: 0.9,
  target_files: ["a.js"],
  regression_checks: [],
  patches: [{ file_path: "a.js", before: "1", after: "2", reason: "r" }],
});
const propose = (previousAttempts: PreviousAttempt[] = []) =>
  proposePatchWithLlm({ config, evidence, candidateFiles: [], currentUrl: "http://x/", previousAttempts });

test("each job goes to its own Claude model", async (t) => {
  const plan = JSON.stringify({
    actions: [
      { kind: "goto", target: "/" },
      { kind: "wait_for_text", target: "text:Saved" },
    ],
    regression_checks: [],
  });
  const requests = await fakeClaude(t, [{ text: plan }, { text: proposal }]);

  await planFlow(config, { url: "http://x/", title: "", controls: [], text: "" });
  await propose();
  await propose([{ outcome: "rejected", detail: "Shorter", patches: [] }]);
  await propose([{ outcome: "failed", detail: "Still broken", patches: [] }]);

  assert.deepEqual(
    requests.map(({ body }) => body.model),
    ["claude-haiku-5-5", "claude-sonnet-5-6", "claude-sonnet-5-6", "claude-opus-5-6"],
  );
  for (const { body } of requests) {
    assert.equal(body.output_config.format.type, "json_schema");
    assert.equal(body.stream, true);
    assert.equal("temperature" in body, false);
  }
  assert.equal(requests[0].body.fallbacks, undefined);
  assert.equal(requests[1].body.fallbacks, "default");
  assert.match(requests[1].beta ?? "", /server-side-fallback/);
  assert.match(requests[3].body.messages[0].content, /Still broken/);
});

test("a reply that breaks the schema is asked for once more, and a cut-off one is an error", async (t) => {
  const requests = await fakeClaude(t, [
    { text: "{", stopReason: "schema_enforcement_failed" },
    { text: proposal },
    { text: "{", stopReason: "max_tokens" },
  ]);
  assert.equal((await propose()).rootCause, "cause");
  assert.equal(requests.length, 2);
  await assert.rejects(propose(), /without a usable answer \(max_tokens\)/);
});

test("the provider follows the key that is set, with Claude first", () => {
  assert.equal(detectProvider({}), "anthropic");
  assert.equal(detectProvider({ ZAI_API_KEY: "k" }), "zai");
  assert.equal(detectProvider({ ZAI_API_KEY: "k", ANTHROPIC_API_KEY: "k" }), "anthropic");
  assert.equal(detectProvider({ REFORM_LLM_PROVIDER: "openai", ANTHROPIC_API_KEY: "k" }), "openai");
  assert.throws(() => detectProvider({ REFORM_LLM_PROVIDER: "nope" }), /nope/);
});

test("a plan must stay in the app and end with a check", () => {
  const plan = parsePlan(
    JSON.stringify({
      actions: [
        { kind: "goto", target: "https://example.com/" },
        { kind: "goto", target: "//example.com" },
        { kind: "launch", target: "x" },
        { kind: "wait_for_text", target: "text:Hi" },
      ],
      regression_checks: [{ path: "https://example.com" }, { path: "/about" }],
    }),
  );
  assert.deepEqual(plan.browserActions, [
    { kind: "goto", target: "/" },
    { kind: "wait_for_text", target: "text:Hi" },
  ]);
  assert.deepEqual(plan.regressionChecks, [{ path: "/about" }]);
  assert.throws(
    () => parsePlan(JSON.stringify({ actions: [{ kind: "click", target: "button" }], regression_checks: [] })),
    /no check at its end/,
  );
});
