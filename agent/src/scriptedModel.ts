import { readFile } from "node:fs/promises";
import path from "node:path";
import type { RunConfig } from "@reform/shared";
import type { ModelTask } from "./models.ts";

/**
 * Canned replies for the offline demo and the tests. They go through the same
 * parsing, patching and retesting as a model's reply, but no model is called.
 */
export const scriptFileName = "reform.script.json";

interface ScriptedFlow {
  /** The flow whose goal contains all of these words. */
  goalWords: string[];
  plan: unknown;
  /** One reply for each attempt, in order. */
  fixes: unknown[];
}

export async function requestScripted(config: RunConfig, task: ModelTask, user: string) {
  const raw = await readFile(path.join(config.projectRoot, scriptFileName), "utf8");
  const script = JSON.parse(raw) as { flows: ScriptedFlow[] };
  const goal = config.goal.toLowerCase();
  const flow = script.flows.find((entry) => entry.goalWords.every((word) => goal.includes(word)));

  if (!flow || task === "edit") {
    throw new Error(
      "The offline demo only knows its two saved flows. Set ANTHROPIC_API_KEY to test a goal of your own.",
    );
  }

  if (task === "plan") {
    return JSON.stringify(flow.plan);
  }

  const attempts = (JSON.parse(user) as { previous_attempts?: unknown[] }).previous_attempts?.length ?? 0;
  const fix = flow.fixes[Math.min(attempts, flow.fixes.length - 1)];
  return JSON.stringify(fix);
}
