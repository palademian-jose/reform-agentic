import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser } from "playwright";
import type {
  AgentLogEntry,
  EvidenceSummary,
  FlowReplaySnapshot,
  FlowStepEvent,
  GoalRun,
  PatchSummary,
  PendingPatch,
  RegressionCheck,
  RegressionResult,
  RepairStage,
  RepairStateSnapshot,
  RunConfig,
  ScreenshotSummary,
} from "@reform/shared";
import { createFlowSnapshot, describeAction, runFlow, runRegressionChecks } from "./browserFlow.ts";
import { normalizeRunConfig } from "./config.ts";
import { outlinePage, planFlow } from "./flowPlanner.ts";
import { pickRepairTask, proposePatchWithLlm, type PreviousAttempt } from "./llm.ts";
import { describeModel } from "./models.ts";
import {
  collectCandidateFiles,
  ensureProjectRoot,
  planEdits,
  scanProjectFramework,
  undoChanges,
  writeChanges,
  type FileChange,
} from "./project.ts";

const runtimeDir = fileURLToPath(new URL("../runtime", import.meta.url));

export interface ApprovalDecision {
  approved: boolean;
  /** What the developer wants instead. With a note, Reform tries again. */
  note?: string;
}

export interface RepairLoopHooks {
  onState?: (snapshot: RepairStateSnapshot) => Promise<void> | void;
  onLog?: (entry: AgentLogEntry) => void;
  onStep?: (step: FlowStepEvent) => void;
  requestApproval?: (pendingPatch: PendingPatch) => Promise<ApprovalDecision>;
  /** Called with the edits of a verified fix, so that they can be undone later. */
  onFixKept?: (changes: FileChange[]) => void;
  launchBrowser?: (config: RunConfig) => Promise<Browser>;
  signal?: AbortSignal;
}

interface LocalEscalationInput extends Partial<RunConfig> {
  localEvidence?: EvidenceSummary;
  localFailureReason?: string;
  localCurrentUrl?: string;
}

/** Everything about a run except its stage and detail. Each snapshot sent out is this plus those two. */
interface RunRecord {
  config: RunConfig;
  run: GoalRun;
  primaryFlow: FlowReplaySnapshot | null;
  evidence: EvidenceSummary;
  patch: PatchSummary;
  screenshots: ScreenshotSummary;
  pendingPatch: PendingPatch | null;
  regressions: RegressionResult[];
  canUndo: boolean;
}

function createLog(level: AgentLogEntry["level"], message: string): AgentLogEntry {
  return {
    id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    level,
    message,
  };
}

function createRecord(config: RunConfig): RunRecord {
  return {
    config,
    run: {
      id: `run_${Date.now()}`,
      goal: config.goal,
      expectedOutcome: "The flow works and nothing that worked before is broken.",
      stage: "observing",
      retryCount: 0,
      maxRetries: config.maxRetries,
    },
    primaryFlow: null,
    evidence: { consoleErrors: [], networkFailures: [], domNotes: [] },
    patch: { filePath: "", reason: "", diffSummary: "" },
    screenshots: { beforePath: "", afterPath: "" },
    pendingPatch: null,
    regressions: [],
    canUndo: false,
  };
}

async function emit(record: RunRecord, stage: RepairStage, detail: string, hooks: RepairLoopHooks) {
  record.run = { ...record.run, stage };
  const snapshot: RepairStateSnapshot = {
    ...record,
    stage,
    detail,
    timestamp: new Date().toISOString(),
    stepLabels: record.config.browserActions.map(describeAction),
  };
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(path.join(runtimeDir, "repair-state.json"), `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  hooks.onLog?.(createLog(stage === "needs_review" ? "warn" : "info", `${stage}: ${detail}`));
  await hooks.onState?.(snapshot);
}

export async function initializeRepairState(input?: Partial<RunConfig>, hooks: RepairLoopHooks = {}) {
  await emit(createRecord(normalizeRunConfig(input)), "observing", "Ready for a goal.", hooks);
}

export async function launchChromium(config: RunConfig): Promise<Browser> {
  // Loaded here so that the page and the CLI can start, and explain, without a browser.
  const { chromium } = await import("playwright");
  try {
    return await chromium.launch({ headless: !config.visualPlayback.showCursor && config.visualPlayback.headless });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Executable doesn't exist/i.test(message)) {
      throw new Error("Reform's test browser isn't installed. Run: npx playwright install chromium");
    }
    throw error;
  }
}

async function assertAppIsUp(appUrl: string) {
  try {
    await fetch(appUrl, { redirect: "manual", signal: AbortSignal.timeout(10000) });
  } catch {
    throw new Error(`Nothing is answering at ${appUrl}. Start the app, then run the test again.`);
  }
}

/** Asks the model for a fix and places it in the files' current content, without writing. */
async function proposeFix(
  record: RunRecord,
  attempt: number,
  currentUrl: string,
  previousAttempts: PreviousAttempt[],
  hooks: RepairLoopHooks,
) {
  const { config, evidence } = record;
  const candidateFiles = await collectCandidateFiles(config, evidence);
  if (candidateFiles.length === 0) {
    throw new Error(`No source files found in ${config.projectRoot}.`);
  }

  const task = pickRepairTask(previousAttempts);
  await emit(
    record,
    "tracing_issue",
    `Looking for the cause in ${candidateFiles.length} files with ${describeModel(config, task) || config.llmProvider}.`,
    hooks,
  );

  const proposal = await proposePatchWithLlm({
    config,
    evidence,
    candidateFiles,
    currentUrl,
    previousAttempts,
    framework: await scanProjectFramework(config.projectRoot).catch(() => null),
  });
  const { patches, changes, skipped } = await planEdits(config.projectRoot, proposal.patches);
  for (const reason of skipped) {
    hooks.onLog?.(createLog("warn", `edit_skipped: ${reason}`));
  }

  const pendingPatch: PendingPatch = {
    id: `patch_${Date.now()}`,
    attempt,
    model: proposal.model,
    rootCause: proposal.rootCause || proposal.rationale,
    rationale: proposal.rationale,
    confidence: proposal.confidence,
    targetFiles: [...new Set(patches.map((patch) => patch.filePath))],
    edits: patches,
  };
  // A fix with a part missing is a different fix, so don't offer half of one.
  const problem = skipped[0] ?? (patches.length === 0 ? "The model found no safe edit." : null);
  return { pendingPatch, changes, problem, regressionChecks: proposal.regressionChecks };
}

async function decide(record: RunRecord, pendingPatch: PendingPatch, hooks: RepairLoopHooks): Promise<ApprovalDecision> {
  record.pendingPatch = pendingPatch;
  record.patch = {
    filePath: pendingPatch.targetFiles[0] ?? "",
    reason: pendingPatch.rationale,
    diffSummary: pendingPatch.edits.map((edit) => edit.reason).join(" | "),
  };
  await emit(record, "proposing_patch", "Found a cause and wrote a fix.", hooks);
  if (!record.config.requireApproval) {
    return { approved: true };
  }
  await emit(record, "awaiting_approval", "The fix is waiting for you. No file has changed yet.", hooks);
  return (await hooks.requestApproval?.(pendingPatch)) ?? { approved: false };
}

function asAttempt(outcome: PreviousAttempt["outcome"], detail: string, patch: PendingPatch): PreviousAttempt {
  return {
    outcome,
    detail,
    patches: patch.edits.map(({ filePath, before, after }) => ({ filePath, before, after })),
  };
}

/**
 * The in-page overlay found a failure itself. Diagnose it from what the overlay
 * saw and apply the approved fix. The overlay then replays the flow.
 */
export async function runRepairFromLocalFailure(input?: LocalEscalationInput, hooks: RepairLoopHooks = {}) {
  const config = normalizeRunConfig(input);
  await ensureProjectRoot(config.projectRoot);
  const record = createRecord(config);
  const detail = input?.localFailureReason || "The overlay reported a failure.";
  const currentUrl = input?.localCurrentUrl ?? config.appUrl;
  record.run.retryCount = 1;
  record.evidence = {
    consoleErrors: input?.localEvidence?.consoleErrors ?? [],
    networkFailures: input?.localEvidence?.networkFailures ?? [],
    domNotes: [...(input?.localEvidence?.domNotes ?? []), `Overlay failure reason: ${detail}`],
  };
  record.primaryFlow = createFlowSnapshot(config, {
    currentActionIndex: 0,
    failingActionIndex: null,
    failingAction: null,
    finalUrl: currentUrl,
    failureReason: detail,
  });

  try {
    await emit(record, "observing", "Received a failure from the overlay.", hooks);
    const { pendingPatch, changes, problem } = await proposeFix(record, 1, currentUrl, [], hooks);
    if (problem) {
      record.pendingPatch = pendingPatch;
      await emit(record, "needs_review", `${problem} Nothing was changed.`, hooks);
      return;
    }
    const decision = await decide(record, pendingPatch, hooks);
    if (!decision.approved) {
      await emit(record, "needs_review", "You turned the fix down. Nothing was changed.", hooks);
      return;
    }
    await writeChanges(changes);
    record.canUndo = true;
    hooks.onFixKept?.(changes);
    await emit(record, "applying_fix", "Writing the fix.", hooks);
    // The overlay looks for this sentence before it replays the flow.
    await emit(
      record,
      "needs_review",
      "Patch applied from captured same-tab failure evidence. Rerun the flow in the browser to verify the fix.",
      hooks,
    );
  } catch (error) {
    await emit(record, "needs_review", error instanceof Error ? error.message : String(error), hooks);
  }
}

/**
 * The whole loop: plan the test if there is none, run it, find the cause of a
 * failure, propose a fix, and after a yes apply it and test again. Only a fix
 * that passes stays in the project. Every other one is undone.
 */
export async function runRepairLoop(input?: Partial<RunConfig>, hooks: RepairLoopHooks = {}) {
  const config = normalizeRunConfig(input);
  const record = createRecord(config);
  let browser: Browser | null = null;
  /** Edits that are on disk but not verified yet. */
  let unproven: FileChange[] = [];

  const stopIfAsked = () => {
    if (hooks.signal?.aborted) throw new Error("Stopped.");
  };
  const undoUnproven = async () => {
    const leftAlone = await undoChanges(unproven);
    unproven = [];
    return leftAlone.length > 0
      ? ` ${leftAlone.join(", ")} changed in the meantime, so check it by hand.`
      : "";
  };
  const closeBrowser = () => void browser?.close().catch(() => {});

  try {
    await ensureProjectRoot(config.projectRoot);
    await assertAppIsUp(config.appUrl);
    browser = await (hooks.launchBrowser ?? launchChromium)(config);
    hooks.signal?.addEventListener("abort", closeBrowser, { once: true });
    stopIfAsked();

    if (config.browserActions.length === 0) {
      await emit(record, "planning", "Turning the goal into browser steps.", hooks);
      const page = await browser.newPage();
      await page.goto(config.appUrl, { waitUntil: "load" });
      await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {});
      const outline = await page.evaluate(outlinePage);
      await page.close();
      const plan = await planFlow(config, outline);
      config.browserActions = plan.browserActions;
      config.regressionChecks = config.regressionChecks.length > 0 ? config.regressionChecks : plan.regressionChecks;
      stopIfAsked();
    }

    const runPass = (pass: FlowStepEvent["pass"], shotPrefix: string) =>
      runFlow(browser!, config, shotPrefix, (index, status, shot) => hooks.onStep?.({ pass, index, status, shot }));

    await emit(record, "observing", "Running the test in a clean browser.", hooks);
    const firstRun = await runPass("first", "before");
    stopIfAsked();
    record.evidence = firstRun.evidence;
    record.primaryFlow = firstRun.flow;
    record.screenshots = { beforePath: firstRun.screenshot, afterPath: "" };

    if (firstRun.passed) {
      await emit(record, "running_regressions", "The test passed. Checking the other pages.", hooks);
      record.regressions = await runRegressionChecks(browser, config, config.regressionChecks);
      const failed = record.regressions.filter((entry) => !entry.passed);
      await emit(
        record,
        failed.length === 0 ? "verified" : "needs_review",
        failed.length === 0
          ? "It works. Nothing needed fixing."
          : `The test passed, but another page has a problem. ${failed[0].detail}`,
        hooks,
      );
      return;
    }

    await emit(record, "analyzing", firstRun.flow.failureReason ?? "The test failed.", hooks);
    const previousAttempts: PreviousAttempt[] = [];
    // What already failed before any edit can't be blamed on the fix.
    let baseline: RegressionResult[] | null = null;
    let lastProblem = "";

    for (let attempt = 1; attempt <= config.maxRetries; attempt += 1) {
      record.run.retryCount = attempt;
      const { pendingPatch, changes, problem, regressionChecks } = await proposeFix(
        record,
        attempt,
        firstRun.flow.finalUrl,
        previousAttempts,
        hooks,
      );
      stopIfAsked();

      if (problem) {
        lastProblem = problem;
        previousAttempts.push(asAttempt("failed", problem, pendingPatch));
        record.pendingPatch = { ...pendingPatch, edits: [] };
        continue;
      }

      const decision = await decide(record, pendingPatch, hooks);
      stopIfAsked();
      if (!decision.approved) {
        if (!decision.note?.trim()) {
          await emit(record, "needs_review", "You turned the fix down. Nothing was changed.", hooks);
          return;
        }
        lastProblem = "You turned the last fix down.";
        previousAttempts.push(asAttempt("rejected", decision.note.trim(), pendingPatch));
        continue;
      }

      if (!baseline) {
        baseline = await runRegressionChecks(browser, config, config.regressionChecks);
      }
      // A page the model suggests only counts if it works before the fix.
      const suggested = regressionChecks
        .filter((check) => /^\/(?!\/)/.test(check.path))
        .filter((check) => !config.regressionChecks.some((known) => known.path === check.path))
        .slice(0, 3);
      const suggestedBaseline = await runRegressionChecks(browser, config, suggested);
      const checks: RegressionCheck[] = [
        ...config.regressionChecks,
        ...suggested.filter((_, index) => suggestedBaseline[index].passed),
      ];
      stopIfAsked();

      unproven = changes;
      await writeChanges(changes);
      await emit(record, "applying_fix", `Changed ${pendingPatch.targetFiles.join(", ")}.`, hooks);
      await emit(record, "retesting", "Running the same test again on the changed code.", hooks);

      // A dev server may need a moment to rebuild, so a first miss isn't final.
      let retest = await runPass("retest", `after-${attempt}`);
      for (let wait = 1; !retest.passed && wait <= 2; wait += 1) {
        stopIfAsked();
        await new Promise((resolve) => setTimeout(resolve, 1500));
        retest = await runPass("retest", `after-${attempt}`);
      }
      stopIfAsked();
      record.primaryFlow = retest.flow;
      record.screenshots = { ...record.screenshots, afterPath: retest.screenshot };

      let failure = retest.passed ? "" : (retest.flow.failureReason ?? "The test still fails.");
      if (retest.passed) {
        await emit(record, "running_regressions", "The test passes. Checking that nothing else broke.", hooks);
        const results = await runRegressionChecks(browser, config, checks);
        const failedBefore = baseline;
        record.regressions = results.map((result, index) => ({
          ...result,
          ...(failedBefore[index] && !failedBefore[index].passed ? { failedBefore: true } : {}),
        }));
        const broken = record.regressions.find((result) => !result.passed && !result.failedBefore);
        failure = broken ? `The test passes, but the fix broke another page. ${broken.detail}` : "";
      }
      stopIfAsked();

      if (!failure) {
        unproven = [];
        record.canUndo = true;
        hooks.onFixKept?.(changes);
        await emit(record, "verified", "Fixed. The same test passes now, and nothing else broke.", hooks);
        return;
      }

      const note = await undoUnproven();
      record.regressions = [];
      lastProblem = failure;
      previousAttempts.push(asAttempt("failed", failure, pendingPatch));
      if (attempt < config.maxRetries) {
        await emit(record, "analyzing", `That fix didn't hold, so it was undone. ${failure}${note}`, hooks);
      } else if (note) {
        lastProblem = `${failure}${note}`;
      }
    }

    await emit(
      record,
      "needs_review",
      `No fix worked in ${config.maxRetries} tries, and your files are as they were. ${lastProblem}`,
      hooks,
    );
  } catch (error) {
    const note = unproven.length > 0 ? await undoUnproven() : "";
    const message = hooks.signal?.aborted
      ? "Stopped. Your files are as they were."
      : error instanceof Error
        ? error.message
        : String(error);
    hooks.onLog?.(createLog("error", message));
    await emit(record, "needs_review", `${message}${note}`, hooks);
  } finally {
    hooks.signal?.removeEventListener("abort", closeBrowser);
    if (config.visualPlayback.showCursor && !hooks.signal?.aborted) {
      hooks.onLog?.(createLog("info", "The browser window stays open for you to look at. Close it when you're done."));
    } else {
      closeBrowser();
    }
  }
}
