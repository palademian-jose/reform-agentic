import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { PendingPatch, RepairStateSnapshot } from "@reform/shared";
import { normalizeRunConfig } from "../src/config.ts";
import { startAgentServer } from "../src/server.ts";
import { scriptFileName } from "../src/scriptedModel.ts";
import { pickBrowser, startDemoProject } from "./demoProject.ts";

const browser = await pickBrowser();

/** Drives the real server over HTTP, the way the page does. */
async function startReform(t: TestContext) {
  const project = await startDemoProject(t);
  const server = await startAgentServer({
    port: 0,
    config: normalizeRunConfig({
      projectRoot: project.projectRoot,
      appUrl: project.appUrl,
      llmProvider: "scripted",
      requireApproval: true,
    }),
    launchBrowser: browser.launch,
  });
  t.after(() => server.close());

  const post = async (route: string, body: object = {}, headers: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as { message?: string } };
  };

  const events: Array<{ type: string; payload: any }> = [];
  const waiting = new Set<() => void>();
  const stream = await fetch(`${server.url}/events`);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  void (async () => {
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: "", done: true }));
      if (done) return;
      buffer += value;
      const parts = buffer.split("\n\n");
      buffer = parts.pop()!;
      for (const part of parts) events.push(JSON.parse(part.replace(/^data: /, "")));
      for (const wake of waiting) wake();
    }
  })();

  let read = 0;
  const next = async (matches: (event: { type: string; payload: any }) => boolean) => {
    const deadline = Date.now() + 60_000;
    for (;;) {
      while (read < events.length) {
        const event = events[read++];
        if (matches(event)) return event.payload;
      }
      if (Date.now() > deadline) throw new Error(`No such event. Last state: ${events.at(-1)?.payload?.detail}`);
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, 200);
        waiting.add(wake);
      });
    }
  };
  const nextFix = () => next((event) => event.type === "approval_requested") as Promise<PendingPatch>;
  const nextState = (...stages: string[]) =>
    next((event) => event.type === "state" && stages.includes(event.payload.stage)) as Promise<RepairStateSnapshot>;
  const runEnd = () => next((event) => event.type === "run_ended");

  return { ...project, server, post, nextFix, nextState, runEnd, events };
}

test(`a typed goal is planned, fails, gets fixed after a yes, and is verified (${browser.name})`, async (t) => {
  const reform = await startReform(t);
  const before = await reform.read("public/shop.js");

  assert.equal((await reform.post("/run", { goal: "Put a tea in the cart and see 1 item" })).status, 202);
  await reform.nextState("planning");
  const failed = await reform.nextState("analyzing");
  assert.equal(failed.primaryFlow?.failingActionIndex, 2);
  assert.match(failed.evidence.consoleErrors.join("\n"), /TypeError[\s\S]*shop\.js/);

  const fix = await reform.nextFix();
  assert.equal(fix.attempt, 1);
  assert.match(fix.rootCause, /isn't in the cart yet/);
  assert.match(fix.edits[0].diff, /^\+ {4}cart\.push/m);
  assert.equal(await reform.read("public/shop.js"), before, "nothing is written before the yes");

  assert.equal((await reform.post("/approve")).status, 200);
  const verified = await reform.nextState("verified", "needs_review");
  assert.equal(verified.stage, "verified", verified.detail);
  assert.equal(verified.canUndo, true);
  assert.ok(verified.regressions.length >= 2 && verified.regressions.every((entry) => entry.passed));
  assert.match(await reform.read("public/shop.js"), /cart\.push/);

  await reform.runEnd();
  assert.equal((await reform.post("/undo")).status, 200);
  assert.equal(await reform.read("public/shop.js"), before);
  assert.equal((await reform.post("/undo")).status, 409);
});

test(`a fix that fails the retest is undone and the next try starts from clean files (${browser.name})`, async (t) => {
  const reform = await startReform(t);
  const before = await reform.read("public/checkout.js");

  await reform.post("/run", { flowId: "02-checkout" });
  const failed = await reform.nextState("analyzing");
  assert.match(failed.evidence.networkFailures.join("\n"), /POST .*\/api\/order answered 404/);

  assert.equal((await reform.nextFix()).attempt, 1);
  await reform.post("/approve");
  assert.match((await reform.nextState("analyzing")).detail, /undone/);
  assert.equal(await reform.read("public/checkout.js"), before);

  const second = await reform.nextFix();
  assert.equal(second.attempt, 2);
  await reform.post("/approve");
  const end = await reform.nextState("verified", "needs_review");
  assert.equal(end.stage, "verified", end.detail);
  assert.match(await reform.read("public/checkout.js"), /\/api\/orders"/);
});

test("a fix that breaks another page is undone", async (t) => {
  const reform = await startReform(t);
  const before = await reform.read("public/shop.js");
  const scriptPath = path.join(reform.projectRoot, scriptFileName);
  const script = JSON.parse(await readFile(scriptPath, "utf8"));
  // The cart works after this edit, but the list no longer shows Smoked Assam.
  script.flows[0].fixes[0].patches.push({
    file_path: "public/shop.js",
    before: "...products.map(productCard)",
    after: "productCard(products[0])",
    reason: "Shorter list",
  });
  await writeFile(scriptPath, JSON.stringify(script));

  await reform.post("/run", { flowId: "01-add-to-cart", maxRetries: 1 });
  await reform.nextFix();
  await reform.post("/approve");
  const end = await reform.nextState("verified", "needs_review");
  assert.equal(end.stage, "needs_review");
  assert.match(end.detail, /broke another page/);
  assert.equal(await reform.read("public/shop.js"), before);
});

test("turning a fix down changes nothing, and a note asks for another one", async (t) => {
  const reform = await startReform(t);
  const before = await reform.read("public/shop.js");

  await reform.post("/run", { flowId: "01-add-to-cart" });
  await reform.nextFix();
  await reform.post("/reject", { note: "Keep it to one line" });
  assert.equal((await reform.nextFix()).attempt, 2);
  await reform.post("/reject");
  const end = await reform.nextState("verified", "needs_review");
  assert.match(end.detail, /turned the fix down/);
  assert.equal(await reform.read("public/shop.js"), before);
});

test("stopping while a fix waits ends the run", async (t) => {
  const reform = await startReform(t);
  await reform.post("/run", { flowId: "01-add-to-cart" });
  await reform.nextFix();
  await reform.post("/stop");
  assert.match((await reform.nextState("verified", "needs_review")).detail, /Stopped/);
  await reform.runEnd();
  assert.equal((await reform.post("/stop")).status, 409);
});

test("an app that isn't running is reported without asking a model", async (t) => {
  const reform = await startReform(t);
  await reform.post("/run", { flowId: "01-add-to-cart", appUrl: "http://127.0.0.1:9" });
  const end = await reform.nextState("tracing_issue", "needs_review");
  assert.match(end.detail, /Nothing is answering at http:\/\/127\.0\.0\.1:9/);
});

test("other websites can't drive the agent", async (t) => {
  const reform = await startReform(t);
  const origin = { Origin: "https://example.com" };
  assert.equal((await reform.post("/run", { goal: "x" }, origin)).status, 403);
  assert.equal((await reform.post("/approve", {}, origin)).status, 403);
  assert.equal((await fetch(`${reform.server.url}/health`, { headers: origin })).status, 403);
  assert.equal((await reform.post("/approve", {}, { Origin: reform.server.url })).status, 409);
});
