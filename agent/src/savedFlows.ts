import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserAction, RegressionCheck, SavedFlow } from "@reform/shared";

export interface FlowDefinition extends SavedFlow {
  browserActions: BrowserAction[];
  regressionChecks: RegressionCheck[];
}

/** Reads the project's `tests/*.json` flows. Other JSON files in there are left out. */
export async function listFlows(projectRoot: string): Promise<FlowDefinition[]> {
  const testsDir = path.join(projectRoot, "tests");
  const names = await readdir(testsDir).catch(() => [] as string[]);
  const flows: FlowDefinition[] = [];

  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    try {
      const parsed = JSON.parse(await readFile(path.join(testsDir, name), "utf8"));
      if (!Array.isArray(parsed.browserActions) || parsed.browserActions.length === 0) continue;
      const id = name.replace(/\.json$/, "");
      flows.push({
        id,
        goal: typeof parsed.goal === "string" && parsed.goal.trim() ? parsed.goal.trim() : id,
        browserActions: parsed.browserActions,
        regressionChecks: Array.isArray(parsed.regressionChecks) ? parsed.regressionChecks : [],
      });
    } catch {
      // Not a Reform flow.
    }
  }

  return flows;
}
