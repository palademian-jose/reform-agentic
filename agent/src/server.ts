import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { AgentLogEntry, BrowserAction, EditModeProposal, EditModeProgress, ElementDescriptor, ExploreMap, FlowStepEvent, PendingPatch, RepairStateSnapshot, RunConfig } from "@reform/shared";
import { defaultRunConfig, normalizeRunConfig } from "./config.ts";
import { runtimeAssetsDir } from "./browserFlow.ts";
import { createUnifiedDiff, replaceFirst } from "./diff.ts";
import { createSession, storeBackup, setSessionProjectRoot, setProposal, getSessionState, applyPatches, rollback as rollbackSession, clearSession } from "./editModeSession.ts";
import { exploreApp } from "./explorer.ts";
import { resolveElementToFile } from "./elementResolver.ts";
import { proposeElementEditWithLlm } from "./llm.ts";
import { describeModel } from "./models.ts";
import { renderEditModeScript } from "./editModeScript.ts";
import { renderOverlayScript } from "./overlayScript.ts";
import {
  collectEditModeContextFiles,
  inferLikelyRoutesForTarget,
  resolvePatchPath,
  scanProjectFramework,
  undoChanges,
  type FileChange,
} from "./project.ts";
import {
  initializeRepairState,
  runRepairFromLocalFailure,
  runRepairLoop,
  type ApprovalDecision,
  type RepairLoopHooks,
} from "./repairLoop.ts";
import { loadRuntimeConfig } from "./runtimeConfig.ts";
import { listFlows } from "./savedFlows.ts";

const uiDir = fileURLToPath(new URL("../ui", import.meta.url));
const uiFiles: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  "/styles.css": "styles.css",
  "/archivo.woff2": "archivo.woff2",
};
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

export interface AgentServerOptions {
  port: number;
  config: RunConfig;
  /** Origins besides the agent's own page that may call it, such as the overlay's. */
  allowedOrigins?: string[];
  launchBrowser?: RepairLoopHooks["launchBrowser"];
}

export async function startAgentServer(options: AgentServerOptions) {
  let port = options.port;
  const baseConfig = options.config;
  const projectRoot = baseConfig.projectRoot;
  const eventStreams = new Set<ServerResponse>();
  let activeRun: Promise<void> | null = null;
  let stopRun: AbortController | null = null;
  let latestSnapshot: RepairStateSnapshot | null = null;
  let lastLogs: AgentLogEntry[] = [];
  let lastSteps: FlowStepEvent[] = [];
  let latestMap: ExploreMap | null = null;
  let keptFix: FileChange[] | null = null;
  let pendingApproval:
    | {
        patch: PendingPatch;
        resolve: (decision: ApprovalDecision) => void;
      }
    | null = null;
  let cachedFramework: import("@reform/shared").FrameworkInfo | null = null;

  function broadcast(payload: unknown) {
    for (const stream of eventStreams) {
      sendEvent(stream, payload);
    }
  }

  function sendEvent(stream: ServerResponse, payload: unknown) {
    stream.write(`data: ${JSON.stringify(payload)}\n\n`);
  }

  /**
   * Reform can edit files, so a website the user happens to visit must not be
   * able to talk to it. Browsers name the calling site in Origin, and the Host
   * check stops a site that points its own name at this machine.
   */
  function isTrustedCaller(request: IncomingMessage) {
    const own = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (!own.includes(request.headers.host ?? "")) return false;
    const origin = request.headers.origin;
    if (!origin) return request.headers["sec-fetch-site"] !== "cross-site" || request.method === "GET";
    return own.some((host) => origin === `http://${host}`) || (options.allowedOrigins ?? []).includes(origin);
  }

  function rememberLog(entry: AgentLogEntry) {
    lastLogs = [...lastLogs.slice(-199), entry];
    console.log(`[reform.run][${entry.level}] ${entry.message}`);
    broadcast({ type: "log", payload: entry });
  }

  async function handleSnapshot(snapshot: RepairStateSnapshot) {
    latestSnapshot = snapshot;
    broadcast({ type: "state", payload: snapshot });
  }

  async function requestApproval(patch: PendingPatch) {
    broadcast({ type: "approval_requested", payload: patch });
    return await new Promise<ApprovalDecision>((resolve) => {
      pendingApproval = { patch, resolve };
    });
  }

  function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
    response.writeHead(statusCode, {
      "Content-Type": "application/json",
    });
    response.end(`${JSON.stringify(payload)}\n`);
  }

  async function readJsonBody<T>(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }

    if (chunks.length === 0) {
      return null as T | null;
    }

    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  }

  function broadcastEditProgress(progress: EditModeProgress) {
    broadcast({ type: "edit_progress", payload: progress });
  }

  async function processEditProposal(
    proposalId: string,
    body: {
      element: ElementDescriptor;
      mode?: "auto" | "custom";
      customPrompt?: string | null;
      currentUrl?: string;
      projectRoot: string;
    },
    config: RunConfig,
  ): Promise<void> {
    try {
      broadcastEditProgress({
        proposalId,
        stage: "resolving",
        detail: "Finding source file for selected element...",
      });

      const resolved = await resolveElementToFile(body.projectRoot, body.element, body.currentUrl);
      if (!resolved) {
        broadcast({
          type: "edit_error",
          payload: { proposalId, error: "Could not map the selected element to any source file." },
        });
        return;
      }

      broadcastEditProgress({
        proposalId,
        stage: "analyzing",
        detail: `Generating edit proposal for ${resolved.filePath}...`,
        filePath: resolved.filePath,
        lineNumber: resolved.lineNumber ?? undefined,
      });

      const relatedFiles = await collectEditModeContextFiles({
        projectRoot: body.projectRoot,
        primaryFilePath: resolved.filePath,
        primaryContent: resolved.content,
        focusedSnippet: resolved.focusedSnippet,
        currentUrl: body.currentUrl,
        element: body.element,
      });

      const result = await proposeElementEditWithLlm({
        config,
        element: body.element,
        fileContent: resolved.content,
        filePath: resolved.filePath,
        relatedFiles,
        lineNumber: resolved.lineNumber,
        focusedSnippet: resolved.focusedSnippet,
        focusedStartLine: resolved.focusedStartLine,
        focusedEndLine: resolved.focusedEndLine,
        customPrompt: body.customPrompt || null,
        currentUrl: body.currentUrl || "",
        framework: cachedFramework,
      });

      broadcastEditProgress({
        proposalId,
        stage: "generating",
        detail: "Preparing changes for review...",
      });

      const proposal: EditModeProposal = {
        id: proposalId,
        element: body.element,
        patches: [],
        rationale: result.rationale,
        confidence: result.confidence,
      };

      // Read files and compute diffs — do NOT write to disk yet
      setSessionProjectRoot(proposalId, body.projectRoot);
      let appliedPatches = 0;
      let skippedPatches = 0;
      for (let i = 0; i < result.patches.length; i++) {
        const patch = result.patches[i];
        let normalizedFilePath = patch.filePath;
        let absolutePath = path.isAbsolute(normalizedFilePath)
          ? normalizedFilePath
          : path.join(body.projectRoot, normalizedFilePath);
        let originalContent: string;

        try {
          await resolvePatchPath(body.projectRoot, normalizedFilePath);
          originalContent = await readFile(absolutePath, "utf8");
        } catch {
          if (resolved.content.includes(patch.before)) {
            normalizedFilePath = resolved.filePath;
            absolutePath = path.isAbsolute(normalizedFilePath)
              ? normalizedFilePath
              : path.join(body.projectRoot, normalizedFilePath);
            originalContent = resolved.content;
          } else {
            skippedPatches++;
            continue;
          }
        }

        if (!originalContent.includes(patch.before)) {
          console.log(`Skipped proposal patch ${i + 1}/${result.patches.length} in ${patch.filePath}: before snippet mismatch`);
          skippedPatches++;
          continue;
        }

        appliedPatches++;
        // Store backup for potential rollback
        storeBackup(proposalId, absolutePath, originalContent);

        const patchedContent = replaceFirst(originalContent, patch.before, patch.after);
        proposal.patches.push({
          filePath: normalizedFilePath,
          before: patch.before,
          after: patch.after,
          reason: patch.reason,
          diff: createUnifiedDiff(normalizedFilePath, originalContent, patchedContent),
        });
      }

      console.log(`Proposal for ${proposalId}: Applied ${appliedPatches}, skipped ${skippedPatches} patches`);

      if (proposal.patches.length === 0) {
        broadcast({
          type: "edit_error",
          payload: {
            proposalId,
            error:
              skippedPatches > 0
                ? "The generated edit did not match the current source files. Try a more specific prompt or reselect the element."
                : "No usable edit proposal was generated for the selected element.",
          },
        });
        clearSession(proposalId);
        return;
      }

      setProposal(proposalId, proposal);

      broadcast({ type: "edit_complete", payload: { proposalId, proposal } });
    } catch (error) {
      broadcast({
        type: "edit_error",
        payload: {
          proposalId,
          error: error instanceof Error ? error.message : "Could not propose edit.",
        },
      });
    }
  }

  const httpServer = createServer(async (request, response) => {
    if (!request.url) {
      sendJson(response, 400, { error: "Missing request URL." });
      return;
    }

    if (!isTrustedCaller(request)) {
      sendJson(response, 403, { ok: false, message: "This site isn't allowed to use Reform." });
      return;
    }
    if (request.headers.origin) {
      response.setHeader("Access-Control-Allow-Origin", request.headers.origin);
      response.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
      response.setHeader("Access-Control-Allow-Headers", "Content-Type");
      response.setHeader("Vary", "Origin");
    }

    const requestUrl = new URL(request.url, `http://127.0.0.1:${port}`);
    const pathname = requestUrl.pathname;

    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    if (request.method === "GET" && uiFiles[pathname]) {
      const fileName = uiFiles[pathname];
      response.writeHead(200, {
        "Content-Type": contentTypes[path.extname(fileName)],
        "Cache-Control": "no-cache",
      });
      response.end(await readFile(path.join(uiDir, fileName)));
      return;
    }

    if (request.method === "GET" && pathname === "/events") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      if (latestSnapshot) sendEvent(response, { type: "state", payload: latestSnapshot });
      for (const step of lastSteps) sendEvent(response, { type: "step", payload: step });
      if (latestMap) sendEvent(response, { type: "map", payload: latestMap });
      if (lastLogs.length > 0) sendEvent(response, { type: "logs", payload: lastLogs });
      if (pendingApproval) sendEvent(response, { type: "approval_requested", payload: pendingApproval.patch });
      eventStreams.add(response);
      request.on("close", () => eventStreams.delete(response));
      return;
    }

    if (request.method === "GET" && pathname === "/flows") {
      const flows = await listFlows(projectRoot);
      sendJson(response, 200, { ok: true, flows: flows.map(({ id, goal }) => ({ id, goal })) });
      return;
    }

    if (request.method === "POST" && pathname === "/stop") {
      if (!stopRun) {
        sendJson(response, 409, { ok: false, message: "Nothing is running." });
        return;
      }
      stopRun.abort();
      pendingApproval?.resolve({ approved: false });
      pendingApproval = null;
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && pathname === "/undo") {
      if (activeRun || !keptFix || !latestSnapshot) {
        sendJson(response, 409, { ok: false, message: "There is no fix to undo." });
        return;
      }
      const leftAlone = await undoChanges(keptFix);
      keptFix = null;
      await handleSnapshot({
        ...latestSnapshot,
        stage: "needs_review",
        canUndo: false,
        timestamp: new Date().toISOString(),
        detail:
          leftAlone.length > 0
            ? `You edited ${leftAlone.join(", ")} after the fix, so Reform left it alone. The rest is undone.`
            : "The fix is undone. Your files are as they were before the run.",
      });
      sendJson(response, 200, { ok: true, leftAlone });
      return;
    }

    if (request.method === "GET" && pathname === "/health") {
      sendJson(response, 200, {
        ok: true,
        running: activeRun !== null,
        awaitingApproval: pendingApproval !== null,
        config: latestSnapshot?.config ?? baseConfig,
        overlayScriptUrl: `http://127.0.0.1:${port}/overlay.js`,
        framework: cachedFramework,
        models: {
          plan: describeModel(baseConfig, "plan"),
          diagnose: describeModel(baseConfig, "diagnose"),
          escalate: describeModel(baseConfig, "escalate"),
        },
      });
      return;
    }

    if (request.method === "GET" && pathname === "/framework-info") {
      try {
        const framework = await scanProjectFramework(projectRoot);
        cachedFramework = framework;
        sendJson(response, 200, { ok: true, framework });
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          message: error instanceof Error ? error.message : "Could not detect framework.",
        });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/overlay.js") {
      response.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
      });
      response.end(renderOverlayScript(`http://127.0.0.1:${port}`));
      return;
    }

    if (request.method === "GET" && pathname === "/edit-mode.js") {
      response.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
      });
      response.end(renderEditModeScript(`http://127.0.0.1:${port}`));
      return;
    }

    if (request.method === "GET" && pathname.startsWith("/runtime/")) {
      const fileName = path.basename(pathname);
      const absolutePath = path.join(runtimeAssetsDir, fileName);

      try {
        const content = await readFile(absolutePath);
        const contentType = fileName.endsWith(".png")
          ? "image/png"
          : fileName.endsWith(".jpg") || fileName.endsWith(".jpeg")
            ? "image/jpeg"
            : "application/octet-stream";
        response.writeHead(200, {
          "Content-Type": contentType,
            "Cache-Control": "no-store",
        });
        response.end(content);
      } catch {
        sendJson(response, 404, { error: "Runtime asset not found." });
      }
      return;
    }

    if (request.method === "POST" && pathname === "/run") {
      if (activeRun) {
        sendJson(response, 409, { ok: false, message: "A repair run is already in progress." });
        return;
      }

      const body = await readJsonBody<
        Partial<RunConfig> & {
          localEvidence?: RepairStateSnapshot["evidence"];
          localFailureReason?: string;
          localCurrentUrl?: string;
          flowId?: string;
        }
      >(request);
      let config = normalizeRunConfig({
        ...baseConfig,
        // The steps Reform was started with belong to that goal, not to a new one.
        ...(body?.goal ? { browserActions: [], regressionChecks: [] } : {}),
        ...body,
        projectRoot,
      });
      if (!isLocalAddress(config.appUrl) && new URL(config.appUrl).origin !== new URL(baseConfig.appUrl).origin) {
        sendJson(response, 400, { ok: false, message: "The app address isn't the one Reform was started for." });
        return;
      }
      if (body?.flowId) {
        const flow = (await listFlows(projectRoot)).find((entry) => entry.id === body.flowId);
        if (!flow) {
          sendJson(response, 404, { ok: false, message: `There is no saved flow called ${body.flowId}.` });
          return;
        }
        config = { ...config, goal: flow.goal, browserActions: flow.browserActions, regressionChecks: flow.regressionChecks };
      }
      if (!config.goal.trim()) {
        sendJson(response, 400, { ok: false, message: "Say what should work first." });
        return;
      }
      const useLocalFailurePath = Boolean(body?.localEvidence || body?.localFailureReason);

      lastSteps = [];
      lastLogs = [];
      keptFix = null;
      stopRun = new AbortController();
      const hooks: RepairLoopHooks = {
        onState: handleSnapshot,
        onLog: rememberLog,
        onStep: (step) => {
          lastSteps = [
            ...lastSteps.filter((entry) => entry.pass !== step.pass || entry.index !== step.index),
            step,
          ].filter((entry) => entry.pass !== step.pass || entry.index <= step.index);
          broadcast({ type: "step", payload: step });
        },
        onFixKept: (changes) => {
          keptFix = changes;
        },
        requestApproval,
        launchBrowser: options.launchBrowser,
        signal: stopRun.signal,
      };
      broadcast({ type: "run_started" });
      activeRun = (useLocalFailurePath
        ? runRepairFromLocalFailure({ ...body, ...config }, hooks)
        : runRepairLoop(config, hooks)
      )
        .catch((error) => {
          rememberLog({
            id: `${Date.now()}_run_error`,
            timestamp: new Date().toISOString(),
            level: "error",
            message: error instanceof Error ? error.message : "Unknown run error",
          });
        })
        .finally(() => {
          activeRun = null;
          stopRun = null;
          pendingApproval = null;
          broadcast({ type: "run_ended" });
        });

      sendJson(response, 202, { ok: true, message: "Repair run started.", config });
      return;
    }

    if (request.method === "POST" && pathname === "/explore") {
      if (activeRun) {
        sendJson(response, 409, { ok: false, message: "Reform is busy. Stop what it's doing first." });
        return;
      }
      const body = await readJsonBody<{ allowChanges?: boolean; startFlowId?: string }>(request);
      let startSteps: BrowserAction[] = [];
      if (body?.startFlowId) {
        const flow = (await listFlows(projectRoot)).find((entry) => entry.id === body.startFlowId);
        if (!flow) {
          sendJson(response, 404, { ok: false, message: `There is no saved flow called ${body.startFlowId}.` });
          return;
        }
        startSteps = flow.browserActions;
      }

      const config = { ...baseConfig, allowChanges: body?.allowChanges === true };
      stopRun = new AbortController();
      broadcast({ type: "explore_started" });
      activeRun = exploreApp(
        config,
        { startSteps },
        {
          onMap: (map) => {
            latestMap = map;
            broadcast({ type: "map", payload: map });
          },
          launchBrowser: options.launchBrowser,
          signal: stopRun.signal,
        },
      )
        .then((map) => console.log(`[reform.explore] ${map.detail}`))
        .catch((error) => console.error(`[reform.explore] ${error instanceof Error ? error.message : error}`))
        .finally(() => {
          activeRun = null;
          stopRun = null;
          broadcast({ type: "run_ended" });
        });

      sendJson(response, 202, { ok: true });
      return;
    }

    if (request.method === "POST" && pathname === "/infer-route") {
      const body = await readJsonBody<{
        projectRoot?: string;
        target?: string;
        label?: string;
      }>(request);

      if (!body?.target) {
        sendJson(response, 400, { ok: false, message: "target is required." });
        return;
      }

      try {
        const candidates = await inferLikelyRoutesForTarget(projectRoot, body.target, body.label);
        sendJson(response, 200, {
          ok: true,
          route: candidates[0]?.route ?? null,
          candidates,
        });
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          message: error instanceof Error ? error.message : "Could not infer a route from the project.",
        });
      }
      return;
    }

    if (request.method === "POST" && pathname === "/approve") {
      if (!pendingApproval) {
        sendJson(response, 409, { ok: false, message: "No pending patch to approve." });
        return;
      }

      pendingApproval.resolve({ approved: true });
      pendingApproval = null;
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && pathname === "/reject") {
      if (!pendingApproval) {
        sendJson(response, 409, { ok: false, message: "No pending patch to reject." });
        return;
      }

      const body = await readJsonBody<{ note?: string }>(request);
      pendingApproval.resolve({ approved: false, note: typeof body?.note === "string" ? body.note.slice(0, 2000) : undefined });
      pendingApproval = null;
      sendJson(response, 200, { ok: true });
      return;
    }

    if (request.method === "POST" && pathname === "/inspect/resolve-element") {
      const body = await readJsonBody<{
        element?: ElementDescriptor;
        projectRoot?: string;
        currentUrl?: string;
      }>(request);
      if (!body?.element) {
        sendJson(response, 400, { ok: false, message: "element is required." });
        return;
      }
      try {
        const result = await resolveElementToFile(projectRoot, body.element, body.currentUrl);
        sendJson(response, 200, { ok: true, result });
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          message: error instanceof Error ? error.message : "Could not resolve element to source file.",
        });
      }
      return;
    }

    if (request.method === "POST" && pathname === "/inspect/propose-edit") {
      const body = await readJsonBody<{
        element?: ElementDescriptor;
        mode?: "auto" | "custom";
        customPrompt?: string | null;
        currentUrl?: string;
        projectRoot?: string;
      }>(request);
      if (!body?.element) {
        sendJson(response, 400, { ok: false, message: "element is required." });
        return;
      }

      const proposalId = createSession();
      sendJson(response, 202, { ok: true, proposalId });

      // Process in background — progress broadcast via WebSocket
      const config = latestSnapshot?.config ?? baseConfig;
      processEditProposal(proposalId, {
        element: body.element,
        mode: body.mode,
        customPrompt: body.customPrompt,
        currentUrl: body.currentUrl,
        projectRoot,
      }, config).catch((err) => {
        console.error("Edit proposal processing failed:", err);
      });
      return;
    }

    if (request.method === "POST" && pathname === "/inspect/apply") {
      const body = await readJsonBody<{
        proposalId?: string;
        approved?: boolean;
      }>(request);
      if (!body?.proposalId) {
        sendJson(response, 400, { ok: false, message: "proposalId is required." });
        return;
      }
      try {
        if (body.approved) {
          await applyPatches(body.proposalId);
          sendJson(response, 200, { ok: true, applied: true, revertAvailable: true });
        } else {
          clearSession(body.proposalId);
          sendJson(response, 200, { ok: true, applied: false });
        }
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          message: error instanceof Error ? error.message : "Could not apply decision.",
        });
      }
      return;
    }

    if (request.method === "GET" && pathname === "/inspect/session") {
      const proposalId = requestUrl.searchParams.get("proposalId");
      if (!proposalId) {
        sendJson(response, 400, { ok: false, message: "proposalId query parameter is required." });
        return;
      }
      const session = getSessionState(proposalId);
      if (!session) {
        sendJson(response, 404, { ok: false, message: "Edit session not found." });
        return;
      }
      sendJson(response, 200, { ok: true, session });
      return;
    }

    if (request.method === "POST" && pathname === "/inspect/revert") {
      const body = await readJsonBody<{
        proposalId?: string;
      }>(request);
      if (!body?.proposalId) {
        sendJson(response, 400, { ok: false, message: "proposalId is required." });
        return;
      }
      try {
        await rollbackSession(body.proposalId);
        clearSession(body.proposalId);
        sendJson(response, 200, { ok: true, reverted: true });
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          message: error instanceof Error ? error.message : "Could not revert applied edit.",
        });
      }
      return;
    }

    sendJson(response, 404, { error: "Not found." });
  });

  await initializeRepairState(baseConfig, {
    onState: handleSnapshot,
    onLog: rememberLog,
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, "127.0.0.1", resolve);
  });
  port = (httpServer.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      stopRun?.abort();
      pendingApproval?.resolve({ approved: false });
      await activeRun;
      for (const stream of eventStreams) stream.end();
      await new Promise((resolve) => httpServer.close(resolve));
    },
  };
}

function isLocalAddress(appUrl: string) {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(appUrl).hostname);
  } catch {
    return false;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const config = (await loadRuntimeConfig()) ?? defaultRunConfig;
  const server = await startAgentServer({
    port: Number(process.env.REFORM_AGENT_PORT ?? "8787"),
    config,
    allowedOrigins: (process.env.REFORM_ALLOWED_ORIGINS ?? "").split(",").filter(Boolean),
  });
  console.log(`reform.agent.server listening on ${server.url}`);
}
