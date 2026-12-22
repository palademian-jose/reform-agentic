import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Locator, Page } from "playwright";
import type {
  BrowserAction,
  EvidenceSummary,
  FlowReplaySnapshot,
  RegressionCheck,
  RegressionResult,
  RunConfig,
} from "@reform/shared";
import { describeRequest, failedRequests, watchPage, type PageWatch } from "./pageWatch.ts";

export const runtimeAssetsDir = fileURLToPath(new URL("../runtime/assets", import.meta.url));
const stepTimeoutMs = 5000;

export interface FlowResult {
  passed: boolean;
  evidence: EvidenceSummary;
  flow: FlowReplaySnapshot;
  screenshot: string;
}

type StepListener = (index: number, status: "running" | "passed" | "failed", shot?: string) => void;

/** Finds a control from `role:button:Save`, `label:Email`, `text:Saved` or a CSS selector. */
export function findTargets(page: Page, target: string) {
  let locator: Locator;
  if (target.startsWith("label:")) {
    locator = page.getByLabel(target.slice(6));
  } else if (target.startsWith("role:")) {
    const [, role, ...name] = target.split(":");
    locator = page.getByRole(role as Parameters<Page["getByRole"]>[0], { name: name.join(":"), exact: true });
  } else if (target.startsWith("text:")) {
    locator = page.getByText(target.slice(5));
  } else {
    locator = page.locator(target);
  }
  return locator.filter({ visible: true });
}

/** Two "Add to cart" buttons are not a bug, so this takes the first one a person could use. */
function resolveLocator(page: Page, target: string) {
  return findTargets(page, target).first();
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Loads a page and lets it settle. Pages that never go quiet, such as ones that poll, are fine. */
async function openPath(page: Page, appUrl: string, target: string) {
  await page.goto(new URL(target, appUrl).toString(), { waitUntil: "load", timeout: 30000 });
  await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
}

export function describeAction(action: BrowserAction) {
  const name = action.label ?? action.target.replace(/^role:[^:]*:/, "").replace(/^(label|text):/, "");
  switch (action.kind) {
    case "goto":
      return `Open ${name}`;
    case "fill":
      return `Fill in ${name}`;
    case "hover":
      return `Point at ${name}`;
    case "click":
      return `Click ${name}`;
    case "wait_for_text":
      return `See "${name}"`;
    case "wait_for_url":
      return `Reach ${name}`;
    case "select":
      return `Choose ${action.value} in ${name}`;
    case "no_errors":
      return "See no errors";
  }
}

async function ensurePlaybackCursor(page: Page) {
  await page
    .evaluate(() => {
      const cursorId = "__reform_playback_cursor__";
      const styleId = "__reform_playback_cursor_style__";

      if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = `
          #${cursorId} {
            position: fixed;
            left: 0;
            top: 0;
            width: 18px;
            height: 18px;
            border-radius: 999px;
            border: 2px solid rgba(255, 255, 255, 0.92);
            background: rgba(98, 175, 255, 0.35);
            box-shadow:
              0 0 0 8px rgba(98, 175, 255, 0.14),
              0 10px 30px rgba(0, 0, 0, 0.24);
            transform: translate(-50%, -50%);
            pointer-events: none;
            z-index: 2147483647;
            transition:
              left 80ms linear,
              top 80ms linear,
              transform 90ms ease,
              box-shadow 120ms ease,
              opacity 120ms ease;
            opacity: 0;
          }
          #${cursorId}[data-visible="true"] {
            opacity: 1;
          }
          #${cursorId}[data-clicking="true"] {
            transform: translate(-50%, -50%) scale(0.88);
            box-shadow:
              0 0 0 12px rgba(255, 193, 107, 0.22),
              0 12px 32px rgba(0, 0, 0, 0.28);
          }
        `;
        document.head.appendChild(style);
      }

      if (!document.getElementById(cursorId)) {
        const cursor = document.createElement("div");
        cursor.id = cursorId;
        cursor.setAttribute("data-visible", "false");
        document.documentElement.appendChild(cursor);
      }
    })
    .catch(() => {});
}

async function setPlaybackCursorPosition(page: Page, point: { x: number; y: number }, clicking = false) {
  await page
    .evaluate(
      ({ x, y, clicking: isClicking }) => {
        const cursor = document.getElementById("__reform_playback_cursor__");
        if (!cursor) return;
        cursor.setAttribute("data-visible", "true");
        cursor.setAttribute("data-clicking", isClicking ? "true" : "false");
        cursor.setAttribute("style", `left:${x}px;top:${y}px;`);
      },
      { x: point.x, y: point.y, clicking },
    )
    .catch(() => {});
}

async function moveMouseToLocator(page: Page, locator: Locator, config: RunConfig) {
  await ensurePlaybackCursor(page);
  await locator.waitFor({ state: "visible", timeout: 3000 });
  await locator.scrollIntoViewIfNeeded().catch(() => {});

  const box = await locator.boundingBox();
  if (!box) return null;

  const point = {
    x: box.x + box.width / 2,
    y: box.y + box.height / 2,
  };
  const steps = config.visualPlayback.showCursor
    ? Math.max(2, Math.round(config.visualPlayback.moveDurationMs / 16))
    : 1;

  await page.mouse.move(point.x, point.y, { steps });
  await setPlaybackCursorPosition(page, point);
  return point;
}

export async function runAction(page: Page, watch: PageWatch, action: BrowserAction, config: RunConfig) {
  if (action.kind === "goto") {
    await openPath(page, config.appUrl, action.target);
    return;
  }

  if (action.kind === "no_errors") {
    await watch.quiet();
    const errors = [...watch.uncaughtErrors, ...failedRequests(watch.requests).map(describeRequest)];
    if (errors.length > 0) throw new Error(errors[0].split("\n")[0]);
    return;
  }

  if (action.kind === "wait_for_url") {
    let pattern: RegExp;
    try {
      pattern = new RegExp(action.target);
    } catch {
      pattern = new RegExp(action.target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
    await page.waitForURL(pattern, { timeout: stepTimeoutMs });
    return;
  }

  const locator = resolveLocator(page, action.target);
  if (action.kind === "wait_for_text") {
    await locator.waitFor({ state: "visible", timeout: stepTimeoutMs });
    return;
  }
  if (action.kind === "fill") {
    await locator.fill(action.value ?? "", { timeout: stepTimeoutMs });
    return;
  }

  if (action.kind === "select") {
    await locator.selectOption(action.value ?? "", { timeout: stepTimeoutMs });
    return;
  }

  if (config.visualPlayback.showCursor) {
    const point = await moveMouseToLocator(page, locator, config);
    if (point) {
      await sleep(config.visualPlayback.actionDelayMs);
      if (action.kind === "click") {
        await setPlaybackCursorPosition(page, point, true);
        await page.mouse.click(point.x, point.y, { delay: config.visualPlayback.actionDelayMs });
        await setPlaybackCursorPosition(page, point, false);
      }
      return;
    }
  }

  if (action.kind === "click") {
    await locator.click({ timeout: stepTimeoutMs });
  } else {
    await locator.hover({ timeout: stepTimeoutMs });
  }
}

export async function takeScreenshot(page: Page, fileName: string) {
  await mkdir(runtimeAssetsDir, { recursive: true });
  try {
    await page.screenshot({ path: path.join(runtimeAssetsDir, fileName), timeout: 10000 });
    return `/runtime/${fileName}`;
  } catch {
    // A missing picture must not stop the run.
    return "";
  }
}

function stripAnsi(text: string) {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** Runs the flow in a clean browser session and records everything that went wrong. */
export async function runFlow(
  browser: Browser,
  config: RunConfig,
  shotPrefix: string,
  onStep: StepListener = () => {},
): Promise<FlowResult> {
  const page = await browser.newPage();
  const watch = watchPage(page);

  let currentActionIndex: number | null = null;
  let failure: string | null = null;

  for (const [index, action] of config.browserActions.entries()) {
    currentActionIndex = index;
    onStep(index, "running");
    try {
      await runAction(page, watch, action, config);
    } catch (error) {
      const reason = stripAnsi(error instanceof Error ? error.message : String(error));
      failure = `Step ${index + 1}, "${describeAction(action)}", didn't work. ${reason}`;
    }
    const shot = await takeScreenshot(page, `${shotPrefix}-${index + 1}.png`);
    onStep(index, failure ? "failed" : "passed", shot);
    if (failure) break;
  }

  const bodyText = (await page.locator("body").innerText({ timeout: 2000 }).catch(() => "")) ?? "";
  const screenshot = await takeScreenshot(page, `${shotPrefix}.png`);
  const finalUrl = page.url();
  await page.close().catch(() => {});

  return {
    passed: failure === null,
    screenshot,
    flow: createFlowSnapshot(config, {
      currentActionIndex,
      failingActionIndex: failure ? currentActionIndex : null,
      failingAction: failure && currentActionIndex !== null ? config.browserActions[currentActionIndex] : null,
      finalUrl,
      failureReason: failure,
    }),
    evidence: {
      consoleErrors: [...watch.uncaughtErrors, ...watch.consoleErrors],
      networkFailures: failedRequests(watch.requests).map(describeRequest),
      domNotes: [
        `Current URL: ${finalUrl}`,
        `Visible text: ${bodyText.replace(/\s+/g, " ").trim().slice(0, 1500)}`,
        ...(failure ? [failure] : []),
      ],
    },
  };
}

export function createFlowSnapshot(
  config: RunConfig,
  result: Pick<
    FlowReplaySnapshot,
    "currentActionIndex" | "failingActionIndex" | "failingAction" | "finalUrl" | "failureReason"
  >,
): FlowReplaySnapshot {
  const start = config.browserActions.find((action) => action.kind === "goto");
  return {
    id: `flow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    label: config.goal,
    startUrl: new URL(start?.target ?? "/", config.appUrl).toString(),
    browserActions: config.browserActions,
    regressionChecks: config.regressionChecks,
    capturedAt: new Date().toISOString(),
    ...result,
  };
}

/** Opens each page and checks that its text is there. */
export async function runRegressionChecks(browser: Browser, config: RunConfig, checks: RegressionCheck[]) {
  const results: RegressionResult[] = [];

  for (const check of checks) {
    const page = await browser.newPage();
    try {
      await openPath(page, config.appUrl, check.path);
      if (check.expectText) {
        await resolveLocator(page, `text:${check.expectText}`).waitFor({ state: "visible", timeout: stepTimeoutMs });
      } else if ((await page.locator("body").innerText()).trim().length <= 20) {
        throw new Error("The page is empty.");
      }
      results.push({
        path: check.path,
        passed: true,
        detail: check.expectText ? `${check.path} shows "${check.expectText}".` : `${check.path} loads.`,
      });
    } catch {
      results.push({
        path: check.path,
        passed: false,
        detail: check.expectText
          ? `${check.path} doesn't show "${check.expectText}".`
          : `${check.path} doesn't load.`,
      });
    } finally {
      await page.close().catch(() => {});
    }
  }

  return results;
}
