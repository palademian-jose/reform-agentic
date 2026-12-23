import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import type { AppAction, AppFunction, AppScreen, BrowserAction, ExploreMap, RunConfig } from "@reform/shared";
import { findTargets, runAction, takeScreenshot } from "./browserFlow.ts";
import { failedRequests, watchPage, type PageWatch, type SeenRequest } from "./pageWatch.ts";
import { listDeclaredRoutes } from "./project.ts";
import { launchChromium } from "./repairLoop.ts";
import { markClickListeners, readScreen, type Control, type FormField, type ScreenReading } from "./screenReader.ts";

const mapPath = fileURLToPath(new URL("../runtime/explore-map.json", import.meta.url));
const maxListedPaths = 300;
const maxOptions = 5;
const maxCountedPaths = 100_000;

export interface ExploreOptions {
  /** Steps to take before exploring, such as signing in. */
  startSteps?: BrowserAction[];
  maxActions?: number;
  maxScreens?: number;
  maxMinutes?: number;
  /** Pages open at the same time. With changes allowed it is always one, so that runs don't disturb each other. */
  workers?: number;
}

export interface ExploreHooks {
  onMap?: (map: ExploreMap) => void;
  launchBrowser?: (config: RunConfig) => Promise<Browser>;
  signal?: AbortSignal;
}

interface Screen extends AppScreen {
  key: string;
  steps: BrowserAction[];
}

/** An action that still has to be tried. */
interface Job {
  action: AppAction;
  /** Alike jobs share this, so that one of each kind comes before the tenth row of a list. */
  kind: string;
  depth: number;
  ownSteps: BrowserAction[];
}

type CoverageEntry = Awaited<ReturnType<Page["coverage"]["stopJSCoverage"]>>[number];

/* What makes two screens the same */

function pathPattern(url: string) {
  const { pathname, searchParams, hash } = new URL(url);
  const segments = pathname
    .split("/")
    .map((part) => (/^\d+$|^[0-9a-f]{8}-[0-9a-f-]{27}$|^[0-9a-f]{16,}$/i.test(part) ? ":id" : part));
  const query = [...new Set(searchParams.keys())].sort().join("&");
  return segments.join("/") + (query ? `?${query}` : "") + (/^#!?\//.test(hash) ? hash : "");
}

/**
 * Two screens are the same when they are the same page and offer the same
 * controls. Numbers don't count, so a cart with 2 items is a cart with 3, and
 * neither does the length of a list. Without this, exploring would never end.
 */
export function screenKey(reading: ScreenReading) {
  const controls = reading.controls.map(
    ({ role, name, disabled }) => `${role}:${name.toLowerCase().replace(/\d+/g, "#")}${disabled ? ":off" : ""}`,
  );
  return `${pathPattern(reading.url)}\n${[...new Set(controls)].sort().join("\n")}`;
}

/* What can be done on a screen */

function sampleValue({ type, label, options }: FormField) {
  const name = label.toLowerCase();
  if (type === "select") return options?.[0] ?? "";
  if (type === "email" || /e-?mail/.test(name)) return "reform.test@example.com";
  if (type === "password") return "Reform-test-1";
  if (type === "tel" || /phone|mobile/.test(name)) return "0800000000";
  if (type === "number" || type === "range") return "1";
  if (type === "url") return "https://example.com";
  if (type === "date") return "2030-01-15";
  if (type === "time") return "10:00";
  if (type === "datetime-local") return "2030-01-15T10:00";
  if (type === "month") return "2030-01";
  if (type === "color") return "#336699";
  return "Reform test";
}

function fillField(field: FormField): BrowserAction {
  const { css: target, label, type } = field;
  if (type === "checkbox" || type === "radio") return { kind: "click", target, label };
  return { kind: type === "select" ? "select" : "fill", target, label, value: sampleValue(field) };
}

function reasonToLeave(control: Control, appOrigin: string, allowChanges: boolean) {
  if (control.disabled) return "It is switched off on this screen.";
  if (control.needsFile) return "It asks for a file.";
  if (!control.href) return null;
  const url = new URL(control.href, appOrigin);
  if (url.protocol === "javascript:") return null;
  if (!/^https?:$/.test(url.protocol)) return `It opens another program (${url.protocol.replace(":", "")}).`;
  if (url.origin !== appOrigin) return `It leads out of the app, to ${url.host}.`;
  if (control.downloads) return "It downloads a file.";
  // Buttons are safe to press, because their requests are held. A link is a plain page load, which isn't.
  if (!allowChanges && /\b(delete|remove|destroy|unsubscribe|reset|cancel|approve|confirm)\b/i.test(`${control.name} ${url.pathname.replace(/[-_/]/g, " ")}`)) {
    return "The link's name suggests that it changes or deletes something.";
  }
  return null;
}

/** Turns a screen's controls into steps that can be run again, by name where the name is clear. */
async function listActions(page: Page, reading: ScreenReading, appOrigin: string, allowChanges: boolean) {
  const found: Array<{ label: string; kind: string; reason: string | null; steps: BrowserAction[] }> = [];

  for (const control of reading.controls) {
    const label = control.name || `Unnamed ${control.role || "element"} (${control.css.split(" > ").pop()})`;
    const byName = `role:${control.role}:${control.name}`;
    const isClear =
      control.role && control.name && (await findTargets(page, byName).count().catch(() => 0)) === 1;
    const target = isClear ? byName : control.css;
    const press: BrowserAction = { kind: "click", target, label };
    const reason = reasonToLeave(control, appOrigin, allowChanges);
    const add = (text: string, variant: string, steps: BrowserAction[]) =>
      found.push({ label: text, kind: `${control.shape}|${variant}`, reason, steps });

    if (control.options) {
      for (const option of control.options.slice(0, maxOptions)) {
        add(`${label}: ${option}`, "choose", [{ kind: "select", target, label, value: option }]);
      }
    } else if (control.sendsForm !== undefined && reading.forms[control.sendsForm]) {
      add(`${label}, form filled in`, "filled", [...reading.forms[control.sendsForm].map(fillField), press]);
      add(`${label}, form left as it is`, "empty", [press]);
    } else {
      add(label, "press", [press]);
    }
  }

  for (const field of reading.looseFields) {
    found.push({ label: `Type in ${field.label}`, kind: "type", reason: null, steps: [fillField(field)] });
  }
  return found;
}

/* Which functions ran */

function scriptFile(url: string, appOrigin: string) {
  if (/node_modules|\/@vite|\/@react-refresh|\/@id\/|\.vite\/|\/_next\/static\/chunks\/(webpack|main|polyfills|framework|react)/.test(url)) {
    return null;
  }
  if (url.startsWith("webpack-internal:///")) {
    return url.replace("webpack-internal:///", "").replace(/^\([^)]*\)\//, "").replace(/^\.\//, "");
  }
  return url.startsWith(`${appOrigin}/`) ? new URL(url).pathname.slice(1) : null;
}

function createFunctionBook(projectRoot: string, appOrigin: string) {
  const known = new Map<string, AppFunction>();
  const ran = new Set<string>();
  const sources = new Map<string, Promise<string | null>>();

  const readSource = (file: string) => {
    const cached = sources.get(file);
    if (cached) return cached;
    const reading = (async () => {
      for (const folder of ["", "public", "src", "static"]) {
        const candidate = path.resolve(projectRoot, folder, file);
        if (!candidate.startsWith(projectRoot + path.sep)) continue;
        const content = await readFile(candidate, "utf8").catch(() => null);
        if (content !== null) return content;
      }
      return null;
    })();
    sources.set(file, reading);
    return reading;
  };

  const findLine = async (file: string, name: string, served: string | undefined, offset: number) => {
    const source = await readSource(file);
    if (source === null) return undefined;
    // The browser may run a compiled version, whose line numbers mean nothing to the reader.
    const start = served?.indexOf(source.trimEnd()) ?? -1;
    const index =
      start >= 0 && name === ""
        ? offset - start
        : name
          ? source.search(new RegExp(`(function\\s*\\*?\\s*${name}\\b|\\b${name}\\s*[=:(])`.replace(/\$/g, "\\$")))
          : -1;
    return index < 0 ? undefined : source.slice(0, index).split("\n").length;
  };

  return {
    /** Notes every function in the entries and returns the ones that ran. */
    async add(entries: CoverageEntry[], onlyScripts?: Set<string>) {
      const result = new Map<string, AppFunction>();
      let unnamed: AppFunction | null = null;
      for (const entry of entries) {
        const file = scriptFile(entry.url, appOrigin);
        if (!file) continue;
        const counts = !onlyScripts || onlyScripts.has(entry.scriptId);
        for (const { functionName: name, ranges } of entry.functions) {
          const didRun = ranges[0].count > 0 && counts;
          const isWholeFile = ranges[0].startOffset === 0;
          if (!name) {
            if (didRun && !isWholeFile && !unnamed) {
              unnamed = { name: "", file, line: await findLine(file, "", entry.source, ranges[0].startOffset) };
            }
            continue;
          }
          const id = `${file}:${name}`;
          if (!known.has(id)) known.set(id, { name, file, line: await findLine(file, name, entry.source, 0) });
          if (didRun) {
            ran.add(id);
            result.set(id, known.get(id)!);
          }
        }
      }
      const functions = [...result.values()];
      return functions.length === 0 && unnamed ? [unnamed] : functions;
    },
    summary() {
      const notRun = [...known].filter(([id]) => !ran.has(id)).map(([, entry]) => entry);
      return { functionsRun: ran.size, functionsFound: known.size, functionsNotRun: notRun };
    },
  };
}

/* What a press did */

function shortUrl(url: string, appOrigin: string) {
  const parsed = new URL(url);
  return (parsed.origin === appOrigin ? "" : parsed.host) + parsed.pathname + parsed.search;
}

function findProblem(errors: string[], requests: SeenRequest[], formWasEmpty: boolean, appOrigin: string) {
  // After a held request the app only sees a failure that Reform caused, so nothing can be blamed on it.
  if (requests.some(({ outcome }) => outcome === "held")) return undefined;
  if (errors.length > 0) {
    const [message, ...stack] = errors[0].split("\n");
    const place = stack.join("\n").match(/\((?:https?:\/\/[^/]+\/)?([^()\s]+?):(\d+):\d+\)/);
    return place ? `${message} (${place[1]}, line ${place[2]})` : message;
  }
  const failed = failedRequests(requests).find(
    ({ outcome }) =>
      // Turning down an empty form, or a visitor who isn't signed in, is what a server should do.
      outcome !== 401 && outcome !== 403 && !(formWasEmpty && (outcome === 400 || outcome === 422)),
  );
  if (!failed) return undefined;
  const request = `${failed.method} ${shortUrl(failed.url, appOrigin)}`;
  return failed.outcome === "failed"
    ? `It calls ${request}, and nothing answers.`
    : `It calls ${request}, which answers ${failed.outcome}.`;
}

/* The ways through the app */

/** Counts and lists every way to an action that never visits a screen twice. */
export function findPaths(actions: AppAction[], startScreen: string, most = maxCountedPaths) {
  const byScreen = new Map<string, AppAction[]>();
  for (const action of actions) {
    if (action.status !== "done" || !action.screenId) continue;
    byScreen.set(action.screenId, [...(byScreen.get(action.screenId) ?? []), action]);
  }

  const paths: string[][] = [];
  let count = 0;
  const visited = new Set<string>();
  const walk = (screen: string, route: string[]) => {
    visited.add(screen);
    for (const action of byScreen.get(screen) ?? []) {
      if (count >= most) break;
      count += 1;
      const next = [...route, action.id];
      if (paths.length < maxListedPaths) paths.push(next);
      if (action.leadsTo && !visited.has(action.leadsTo)) walk(action.leadsTo, next);
    }
    visited.delete(screen);
  };
  walk(startScreen, []);
  return { paths, pathCount: count, pathCountIsMinimum: count >= most };
}

/**
 * Presses everything there is to press, on every screen that pressing leads
 * to, and records what each press did. Each try starts in a clean browser and
 * walks the shortest known way to its screen, so any result can be repeated.
 */
export async function exploreApp(config: RunConfig, options: ExploreOptions = {}, hooks: ExploreHooks = {}) {
  const { allowChanges, projectRoot } = config;
  const appOrigin = new URL(config.appUrl).origin;
  const maxActions = options.maxActions ?? 400;
  const maxScreens = options.maxScreens ?? 80;
  const deadline = Date.now() + (options.maxMinutes ?? 15) * 60_000;
  const workers = allowChanges || !config.visualPlayback.headless ? 1 : (options.workers ?? 3);
  const startSteps = options.startSteps?.length
    ? options.startSteps
    : [{ kind: "goto", target: "/" } satisfies BrowserAction];

  const screens = new Map<string, Screen>();
  const actions: AppAction[] = [];
  const jobs: Job[] = [];
  const triedKinds = new Map<string, number>();
  const functions = createFunctionBook(path.resolve(projectRoot), appOrigin);
  const seenPaths = new Set<string>();
  let frames = 0;
  let hiddenParts = 0;
  let screensCut = false;
  let optionsCut = false;
  let livePages = 0;
  let started = 0;
  let status: ExploreMap["status"] = "running";
  let detail = "Opening the app.";
  let unlinked: string[] = [];

  const buildMap = (): ExploreMap => {
    const first = actions[0]?.leadsTo ?? "";
    const left = actions.filter((action) => action.status === "left").length;
    const waiting = actions.filter((action) => action.status === "waiting").length;
    const heldBack = actions.filter((action) => action.effects.some((effect) => effect.startsWith("Would send"))).length;
    const count = (amount: number, one: string, many: string) => `${amount} ${amount === 1 ? one : many}`;
    const gaps = [
      heldBack > 0
        ? `${count(heldBack, "press", "presses")} would have changed data, so the request was held back. What comes after isn't on the map. Let Reform change data to see it.`
        : "",
      left > 0 ? `${count(left, "control was", "controls were")} left alone. Each one says why.` : "",
      status !== "running" && waiting > 0 ? `${count(waiting, "press", "presses")} weren't tried, because the limit was reached or you stopped it.` : "",
      screensCut ? `Reform stopped adding screens after ${maxScreens}.` : "",
      unlinked.length > 0
        ? `The code has ${count(unlinked.length, "page", "pages")} that no press led to: ${unlinked.slice(0, 8).join(", ")}.`
        : "",
      optionsCut ? `Only the first ${maxOptions} choices of a long dropdown were tried.` : "",
      allowChanges ? "Presses changed the app's data along the way, so a later press may have met different data than an earlier one." : "",
      !allowChanges && livePages > 0 ? "The app keeps a live connection open (WebSocket). Reform doesn't hold back what goes through it." : "",
      frames > 0 ? "Embedded pages (iframes) weren't looked into." : "",
      hiddenParts > 0 ? "Some web components hide their controls, so those weren't looked into." : "",
      "Not tried: hovering, dragging, keyboard shortcuts, and other things a person could type into a field.",
      "Screens that offer the same controls count as one, so a problem that needs a certain amount or text can be missed.",
    ].filter(Boolean);
    return {
      status,
      detail,
      changedData: allowChanges,
      screens: [...screens.values()].map(({ key, steps, ...screen }) => screen),
      actions: actions.map((action) => ({ ...action })),
      ...findPaths(actions, first, status === "running" ? 2000 : maxCountedPaths),
      ...functions.summary(),
      gaps,
    };
  };

  let lastSent = 0;
  const send = (force = false) => {
    if (!force && Date.now() - lastSent < 500) return;
    lastSent = Date.now();
    hooks.onMap?.(buildMap());
  };

  let browser: Browser | null = null;
  const closeBrowser = () => void browser?.close().catch(() => {});

  /** Finds the screen that a page shows, and adds it with its controls if it is new. */
  const recordScreen = async (page: Page, reading: ScreenReading, steps: BrowserAction[], depth: number) => {
    const key = screenKey(reading);
    const known = screens.get(key);
    if (known) return known.id;
    if (screens.size >= maxScreens) {
      screensCut = true;
      return undefined;
    }

    const id = `s${screens.size + 1}`;
    const url = new URL(reading.url);
    const screen: Screen = { id, key, steps, depth, path: url.pathname + url.search + url.hash, title: reading.title, shot: "" };
    screens.set(key, screen);
    seenPaths.add(url.pathname);
    frames += reading.frames;
    hiddenParts += reading.hiddenParts;
    optionsCut ||= reading.controls.some(({ options: choices }) => (choices?.length ?? 0) > maxOptions);
    screen.shot = await takeScreenshot(page, `explore-${id}.png`);

    for (const found of await listActions(page, reading, appOrigin, allowChanges)) {
      const action: AppAction = {
        id: `a${actions.length}`,
        screenId: id,
        label: found.label,
        status: found.reason ? "left" : "waiting",
        ...(found.reason ? { reason: found.reason } : {}),
        effects: [],
        requests: [],
        functions: [],
        steps: [...steps, ...found.steps],
      };
      actions.push(action);
      if (!found.reason) jobs.push({ action, kind: found.kind, depth, ownSteps: found.steps });
    }
    return id;
  };

  /** Opens a clean browser, walks to the screen, does the job's own steps and records the outcome. */
  const run = async ({ action, ownSteps, depth, kind }: Job) => {
    const page = await browser!.newPage({ serviceWorkers: "block" });
    const watch: PageWatch = watchPage(page);
    const effects: string[] = [];
    let popup: Page | null = null;
    page.on("dialog", (dialog) => {
      // "Leave this page?" stands between a press and where it leads.
      if (dialog.type() === "beforeunload") return void dialog.accept().catch(() => {});
      effects.push(`Asks "${dialog.message().slice(0, 120)}"`);
      void (allowChanges ? dialog.accept() : dialog.dismiss()).catch(() => {});
    });
    page.on("popup", (opened) => {
      popup = opened;
    });
    page.on("download", (download) => {
      effects.push(`Downloads ${download.suggestedFilename()}`);
      void download.cancel().catch(() => {});
    });

    try {
      await page.context().addInitScript(markClickListeners);
      // The development server's own reload connection doesn't count.
      page.on("websocket", (socket) => (livePages += /[?&]token=|webpack-hmr|\/ws$/.test(socket.url()) ? 0 : 1));
      // A saved test that signs in has to be able to send its form.
      const sentFreely = options.startSteps?.length ?? 0;
      if (!allowChanges && sentFreely === 0) await watch.holdChanges();
      const walk = action.steps.slice(0, action.steps.length - ownSteps.length);
      const isStart = action.screenId === "";

      await page.coverage.startJSCoverage({ resetOnNavigation: false });
      for (const [index, step] of walk.entries()) {
        await runAction(page, watch, step, config);
        await watch.quiet();
        if (!allowChanges && index + 1 === sentFreely) await watch.holdChanges();
      }
      let before: ScreenReading | null = null;
      let ownScripts: Set<string> | undefined;
      if (!isStart) {
        before = await readPage(page, watch);
        const loaded = await page.coverage.stopJSCoverage();
        await functions.add(loaded);
        ownScripts = new Set(loaded.map((entry) => entry.scriptId));
        await page.coverage.startJSCoverage({ resetOnNavigation: false });
      }

      let documents = 0;
      page.on("domcontentloaded", () => (documents += 1));
      const errorsBefore = watch.uncaughtErrors.length;
      const requestsBefore = watch.requests.length;
      effects.length = 0;
      for (const step of ownSteps) await runAction(page, watch, step, config);
      await watch.quiet();

      const ran = await page.coverage.stopJSCoverage();
      const errors = watch.uncaughtErrors.slice(errorsBefore);
      const requests = watch.requests
        .slice(requestsBefore)
        // Pictures, styles and scripts aren't what a press is for.
        .filter(({ url, method, outcome }) => method !== "GET" || outcome === "failed" || (typeof outcome === "number" && outcome >= 400) || !/\.(js|mjs|ts|tsx|jsx|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|map)(\?|$)/.test(url));
      if (documents > 0) await functions.add(ran);
      // A press that opened a new page also ran that page's scripts, which aren't its doing.
      action.functions = await functions.add(ran, documents > 0 && !isStart ? ownScripts : undefined);

      const opened = popup as Page | null;
      if (opened) {
        await opened.waitForLoadState("load", { timeout: 5000 }).catch(() => {});
        effects.push(`Opens a new tab with ${shortUrl(opened.url(), appOrigin)}`);
      }

      const isInApp = page.url().startsWith(`${appOrigin}/`);
      if (!isInApp) {
        effects.push(`Leaves the app for ${new URL(page.url()).host || page.url()}`);
      } else {
        const after = await readPage(page, watch);
        action.leadsTo = await recordScreen(page, after, action.steps, isStart ? 0 : depth + 1);
        if (before) describeChange(before, after, effects);
        if (kind.endsWith("|empty") && effects.length === 0 && after.asksForMore) effects.push("Asks for the missing fields");
      }
      if (opened?.url().startsWith(`${appOrigin}/`)) {
        const { pathname, search, hash } = new URL(opened.url());
        const openIt: BrowserAction[] = [...startSteps, { kind: "goto", target: pathname + search + hash }];
        const reading = await opened.evaluate(readScreen);
        action.leadsTo = await recordScreen(opened, reading, openIt, depth + 1);
      }
      await opened?.close().catch(() => {});

      const held = requests.filter(({ outcome }) => outcome === "held");
      for (const { method, url } of held) effects.push(`Would send ${method} ${shortUrl(url, appOrigin)}`);
      action.requests = requests
        .filter(({ outcome }) => outcome !== "held")
        .map(({ method, url, outcome }) => `${method} ${shortUrl(url, appOrigin)} → ${outcome === "failed" ? "no answer" : outcome}`);
      action.problem = findProblem(errors, requests, kind.endsWith("|empty"), appOrigin);
      if (!isStart && effects.length === 0 && documents > 0) effects.push("Loads the page again");
      if (!isStart && effects.length === 0 && action.leadsTo === action.screenId && !action.problem) {
        effects.push(action.functions.length + action.requests.length > 0 ? "Nothing visible changes" : "Nothing happens");
      }
      action.effects = [...new Set(effects)];
      action.status = "done";
    } catch (error) {
      if (hooks.signal?.aborted) return;
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      if (action.screenId === "") throw error;
      action.status = "left";
      action.reason = /Timeout/i.test(message)
        ? "Reform couldn't press it. Something may cover it, or it wasn't there the second time."
        : `Reform couldn't press it. ${message}`;
    } finally {
      await page.close().catch(() => {});
    }
  };

  const takeJob = () => {
    if (jobs.length === 0 || started >= maxActions || Date.now() > deadline || hooks.signal?.aborted) return null;
    const rank = (job: Job) => (triedKinds.get(job.kind) ?? 0) * 1000 + job.depth;
    let best = 0;
    for (let index = 1; index < jobs.length; index += 1) {
      if (rank(jobs[index]) < rank(jobs[best])) best = index;
    }
    const [job] = jobs.splice(best, 1);
    triedKinds.set(job.kind, (triedKinds.get(job.kind) ?? 0) + 1);
    started += 1;
    return job;
  };

  try {
    browser = await (hooks.launchBrowser ?? launchChromium)(config);
    hooks.signal?.addEventListener("abort", closeBrowser, { once: true });
    send(true);

    const open: AppAction = {
      id: "a0",
      screenId: "",
      label: options.startSteps?.length ? "Open the app and do the saved test's steps" : "Open the app",
      status: "waiting",
      effects: [],
      requests: [],
      functions: [],
      steps: startSteps,
    };
    actions.push(open);
    await run({ action: open, kind: "", depth: 0, ownSteps: startSteps });

    let busy = 0;
    const work = async () => {
      for (;;) {
        const job = takeJob();
        if (!job) {
          // Another worker may be about to find more.
          if (busy === 0 || hooks.signal?.aborted) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
          continue;
        }
        busy += 1;
        detail = `Pressing "${job.action.label}".`;
        send();
        await run(job).finally(() => (busy -= 1));
        send();
      }
    };
    await Promise.all(Array.from({ length: workers }, work));

    unlinked = (await listDeclaredRoutes(projectRoot).catch(() => [])).filter((route) => !seenPaths.has(route));
    status = hooks.signal?.aborted ? "stopped" : "done";
    const done = actions.filter((action) => action.status === "done").length - 1;
    const problems = new Set(actions.map((action) => action.problem).filter(Boolean)).size;
    detail =
      `Pressed ${done} ${done === 1 ? "thing" : "things"} on ${screens.size} ${screens.size === 1 ? "screen" : "screens"} and found ` +
      `${problems === 0 ? "no problems" : problems === 1 ? "1 problem" : `${problems} problems`}.` +
      (status === "stopped" ? " You stopped it before it was finished." : "");
  } catch (error) {
    status = hooks.signal?.aborted ? "stopped" : "failed";
    detail = status === "stopped" ? "Stopped." : error instanceof Error ? error.message.split("\n")[0] : String(error);
  } finally {
    hooks.signal?.removeEventListener("abort", closeBrowser);
    closeBrowser();
  }

  const map = buildMap();
  await mkdir(path.dirname(mapPath), { recursive: true });
  await writeFile(mapPath, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  hooks.onMap?.(map);
  return map;
}

/** Reads the screen, and tries again when the page was being replaced at that moment. */
async function readPage(page: Page, watch: PageWatch) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await page.evaluate(readScreen);
    } catch (error) {
      if (attempt === 3 || !/context|navigat/i.test(String(error))) throw error;
      await watch.quiet();
    }
  }
}

function describeChange(before: ScreenReading, after: ScreenReading, effects: string[]) {
  const from = new URL(before.url);
  const to = new URL(after.url);
  if (from.href !== to.href) effects.push(`Goes to ${to.pathname}${to.search}${to.hash}`);
  if (from.pathname !== to.pathname) return;
  const quote = (lines: string[]) => lines.slice(0, 2).map((line) => `"${line.slice(0, 90)}"`).join(" and ");
  const added = after.lines.filter((line) => !before.lines.includes(line));
  const gone = before.lines.filter((line) => !after.lines.includes(line));
  if (added.length > 0) effects.push(`Shows ${quote(added)}`);
  else if (gone.length > 0) effects.push(`Takes away ${quote(gone)}`);
}
