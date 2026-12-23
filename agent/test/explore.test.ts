import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExploreMap } from "@reform/shared";
import { normalizeRunConfig } from "../src/config.ts";
import { exploreApp, findPaths, type ExploreOptions } from "../src/explorer.ts";
import { pickBrowser, startDemoProject } from "./demoProject.ts";

const browser = await pickBrowser();
const fixtureDir = fileURLToPath(new URL("./fixture-app", import.meta.url));

/** A small app with a menu, a homemade button, a question, and a form. Remembers what was sent to it. */
async function startFixture(t: TestContext) {
  const received: string[] = [];
  const files: Record<string, string> = { "/": "index.html", "/a": "a.html", "/app.js": "app.js" };
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url!, "http://localhost");
    if (request.method !== "GET" || pathname === "/reset") received.push(`${request.method} ${pathname}`);
    if (files[pathname]) {
      response.writeHead(200, { "Content-Type": pathname.endsWith(".js") ? "text/javascript" : "text/html" });
      response.end(await readFile(path.join(fixtureDir, files[pathname])));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><title>${pathname}</title><p>${pathname} works</p>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.closeAllConnections());
  t.after(() => server.close());
  return { projectRoot: fixtureDir, appUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

function explore(project: { projectRoot: string; appUrl: string }, allowChanges: boolean, options: ExploreOptions = {}, onMap?: (map: ExploreMap) => void) {
  // The stand-in measures functions for one page at a time.
  const workers = browser.name === "Chromium" ? undefined : 1;
  return exploreApp(normalizeRunConfig({ ...project, allowChanges }), { workers, ...options }, { launchBrowser: browser.launch, onMap });
}

function find(map: ExploreMap, label: string) {
  const action = map.actions.find((entry) => entry.label === label);
  assert.ok(action, `"${label}" isn't on the map`);
  return action;
}

const names = (action: ReturnType<typeof find>) => action.functions.map(({ name }) => name);

test(`exploring the tea shop finds both planted bugs without a goal, in ${browser.name}`, async (t) => {
  const map = await explore(await startDemoProject(t), true);
  assert.equal(map.status, "done", map.detail);
  assert.deepEqual(map.screens.map((screen) => screen.path), ["/", "/checkout"]);

  const add = find(map, "Add Jasmine pearl");
  assert.match(add.problem!, /quantity.*shop\.js, line 10/);
  assert.deepEqual(add.functions, [{ name: "addToCart", file: "shop.js", line: 8 }]);
  assert.match(find(map, "Place order, form filled in").problem!, /POST \/api\/order, which answers 404/);
  assert.equal(map.screens.find(({ id }) => id === find(map, "Cart: 0 items").leadsTo)?.path, "/checkout");
  assert.match(map.detail, /found 2 problems/);
});

test("without permission to change data, nothing that changes data leaves the browser", async (t) => {
  const app = await startFixture(t);
  const map = await explore(app, false);
  assert.equal(map.status, "done", map.detail);
  assert.deepEqual(app.received, []);
  assert.ok(find(map, "Delete file").effects.includes('Asks "Delete it for good?"'));
  assert.ok(find(map, "Join, form filled in").effects.includes("Would send POST /join"));
  assert.equal(find(map, "Reset everything").status, "left");
  assert.ok(map.gaps.some((gap) => /held back/.test(gap)));
  assert.equal(map.actions.filter((action) => action.problem).length, 0);
});

test("a saved test's own requests go out first, and what comes after is held back", async (t) => {
  const app = await startFixture(t);
  const map = await explore(app, false, {
    maxActions: 3,
    startSteps: [
      { kind: "goto", target: "/a" },
      { kind: "fill", target: "label:Email", value: "me@example.com" },
      { kind: "click", target: "label:I agree" },
      { kind: "click", target: "role:button:Join" },
      { kind: "goto", target: "/a" },
    ],
  });
  assert.equal(map.status, "done", map.detail);
  assert.ok(find(map, "Join, form filled in").effects.includes("Would send POST /join"));
  // Once for each clean browser: the opening and the three presses.
  assert.deepEqual(app.received, Array(4).fill("POST /join"));
});

test("it opens menus, presses homemade buttons, fills forms, and says what it left alone", async (t) => {
  const app = await startFixture(t);
  const map = await explore(app, true);
  assert.equal(map.status, "done", map.detail);

  // The menu's buttons exist only once it is open.
  const rename = find(map, "Rename");
  assert.equal(rename.screenId, find(map, "Menu").leadsTo);
  assert.deepEqual(names(rename).sort(), ["byId", "renameFile", "say"]);
  assert.deepEqual(find(map, "Homemade card").effects, ['Shows "Card opened"']);
  assert.ok(find(map, "Size: Large").effects.includes('Shows "Size Large"'));
  assert.ok(names(find(map, "Type in Search")).includes("search"));
  assert.ok(find(map, "Help").effects.includes("Opens a new tab with /help"));
  assert.ok(app.received.includes("DELETE /files/1"));
  assert.ok(app.received.includes("POST /join"));
  assert.deepEqual(find(map, "Join, form left as it is").effects, ["Asks for the missing fields"]);

  for (const [label, reason] of [
    ["Elsewhere", /out of the app/],
    ["Write to us", /mailto/],
    ["Not yet", /switched off/],
  ] as const) {
    assert.equal(find(map, label).status, "left");
    assert.match(find(map, label).reason!, reason);
  }
  assert.deepEqual(map.functionsNotRun.map(({ name }) => name), ["neverUsed"]);
  assert.ok(map.gaps.some((gap) => /\/hidden/.test(gap)));
});

test("a limit and a stop both end with a map that says so", async (t) => {
  const app = await startFixture(t);
  const limited = await explore(app, false, { maxActions: 2 });
  assert.equal(limited.actions.filter((action) => action.status === "done").length, 3);
  assert.ok(limited.gaps.some((gap) => /weren't tried/.test(gap)));

  const stop = new AbortController();
  const stopped = await exploreApp(normalizeRunConfig(app), { workers: 1 }, {
    launchBrowser: browser.launch,
    signal: stop.signal,
    onMap: (map) => map.screens.length > 0 && stop.abort(),
  });
  assert.equal(stopped.status, "stopped");
});

test("paths never visit a screen twice, so loops end", () => {
  const action = (id: string, screenId: string, leadsTo: string) =>
    ({ id, screenId, leadsTo, label: id, status: "done", effects: [], requests: [], functions: [], steps: [] }) as const;
  const actions = [action("to-b", "a", "b"), action("back", "b", "a"), action("stay", "b", "b")].map((entry) => ({
    ...entry, effects: [], requests: [], functions: [], steps: [],
  }));
  assert.deepEqual(findPaths(actions, "a").paths, [["to-b"], ["to-b", "back"], ["to-b", "stay"]]);
});
