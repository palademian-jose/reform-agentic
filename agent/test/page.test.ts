import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { normalizeRunConfig } from "../src/config.ts";
import { startAgentServer } from "../src/server.ts";
import { pickBrowser, startDemoProject } from "./demoProject.ts";

const browser = await pickBrowser();

async function startReform(t: TestContext) {
  const project = await startDemoProject(t);
  const server = await startAgentServer({
    port: 0,
    config: normalizeRunConfig({ ...project, llmProvider: "scripted", requireApproval: true }),
    launchBrowser: browser.launch,
  });
  t.after(() => server.close());
  return { ...project, server };
}

/** Opens a page of the agent's in jsdom, with the two browser features jsdom lacks. */
async function openPage(t: TestContext, url: string, html: string, script: string) {
  const errors: unknown[] = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => errors.push(error));
  const { window } = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole });
  const closing = new AbortController();
  t.after(() => {
    closing.abort();
    window.close();
  });

  const pageFetch = (target: string, init: RequestInit = {}) =>
    fetch(new URL(target, url), {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Origin: new URL(url).origin },
    });
  class PageEventSource extends window.EventTarget {
    constructor(target: string) {
      super();
      void this.#read(target).catch(() => {});
    }
    async #read(target: string) {
      const response = await pageFetch(target, { signal: closing.signal });
      this.dispatchEvent(new window.Event("open"));
      let buffer = "";
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        const parts = buffer.split("\n\n");
        buffer = parts.pop()!;
        for (const part of parts) {
          this.dispatchEvent(new window.MessageEvent("message", { data: part.replace(/^data: /, "") }));
        }
      }
    }
    close() {}
  }
  Object.assign(window, { fetch: pageFetch, EventSource: PageEventSource });
  window.eval(`{${script}\n}`);

  const see = async (what: string, check: () => unknown) => {
    const end = Date.now() + 30_000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`Never saw ${what}. The page says: ${window.document.body.textContent?.replace(/\s+/g, " ").slice(0, 600)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return { window, document: window.document, errors, see };
}

const readText = async (url: string) => (await fetch(url)).text();

test("the page takes a goal, shows the cause and the edit, and applies it on a press", async (t) => {
  const reform = await startReform(t);
  const url = reform.server.url;
  const page = await openPage(t, url, await readText(`${url}/`), await readText(`${url}/app.js`));
  const get = (id: string) => page.document.getElementById(id) as HTMLElement;
  const seam = () => Array.from(get("seam").children).map((item) => (item as HTMLElement).dataset.status);

  await page.see("the saved tests", () => get("flow-list").childElementCount === 2);
  assert.equal(get("run").hidden, true);
  assert.match(get("models").textContent!, /scripted/);

  (get("goal") as HTMLTextAreaElement).value = "Put a tea in the cart and see 1 item";
  get("start").click();
  await page.see("the fix", () => !get("decision").hidden);
  assert.match(get("cause").textContent!, /isn't in the cart yet/);
  assert.equal(get("diffs").querySelectorAll(".out").length, 1);
  assert.equal(get("diffs").querySelectorAll(".in").length, 5);
  assert.deepEqual(seam(), ["passed", "passed", "failed"]);
  assert.equal(get("evidence").hidden, false);
  assert.equal((get("start") as HTMLButtonElement).disabled, true);

  get("approve").click();
  await page.see("the result", () => get("title").textContent === "Fixed" && !get("undo").hidden);
  assert.deepEqual(seam(), ["passed", "passed", "passed"]);
  assert.equal(get("seam").dataset.mended, "true");
  assert.equal(get("decision").hidden, true);
  assert.ok(get("checks").childElementCount >= 2);

  get("undo").click();
  await page.see("the undo", () => get("title").textContent === "Fix undone");
  assert.equal(get("undo").hidden, true);
  assert.doesNotMatch(await reform.read("public/shop.js"), /cart\.push/);
  assert.deepEqual(page.errors, []);
});

test("the page maps the whole app, and a problem on the map can be fixed from there", async (t) => {
  const reform = await startReform(t);
  const url = reform.server.url;
  const page = await openPage(t, url, await readText(`${url}/`), await readText(`${url}/app.js`));
  const get = (id: string) => page.document.getElementById(id) as HTMLElement;
  const press = (label: string) =>
    Array.from(get("screens").querySelectorAll("button")).find((button) => button.textContent!.startsWith(label))!;

  await page.see("the saved tests", () => get("flow-list").childElementCount === 2);
  assert.equal(get("map").hidden, true);
  assert.equal((get("allow-changes") as HTMLInputElement).checked, false);
  (get("allow-changes") as HTMLInputElement).checked = true;
  get("explore").click();
  await page.see("the finished map", () => get("map-title").textContent === "2 problems found");
  assert.equal(get("run").hidden, true);
  assert.equal(get("screens").childElementCount, 2);
  assert.match(press("Cart: 0 items").textContent!, /To \/checkout/);
  assert.ok(get("gaps").childElementCount >= 2);
  assert.equal(get("paths").childElementCount, 8);

  press("Add Jasmine pearl").click();
  assert.match(get("press-problem").textContent!, /shop\.js, line 10/);
  assert.match(get("press-functions").textContent!, /addToCart {2}shop\.js:8/);
  get("press-fix").click();
  await page.see("the fix", () => !get("decision").hidden);
  get("approve").click();
  await page.see("the result", () => get("title").textContent === "Fixed" && !get("undo").hidden);
  assert.equal(get("map-stale").hidden, false);
  assert.match(await reform.read("public/shop.js"), /cart\.push/);
  assert.deepEqual(page.errors, []);
});

test("the in-page overlay and edit mode still load and connect", async (t) => {
  const reform = await startReform(t);
  const url = reform.server.url;
  const page = await openPage(t, url, "<main><button>Save</button></main>", await readText(`${url}/overlay.js`));
  await page.see("the connection", () => /Connected/.test(page.document.body.textContent!));
  page.window.eval(`{${await readText(`${url}/edit-mode.js`)}\n}`);
  assert.ok((page.window as unknown as Record<string, unknown>).__REFORM_EDIT_MODE__);
});
