import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RunConfig } from "@reform/shared";
import { defaultModelFor, detectProvider, isLlmProvider } from "./models.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../..");

export const defaultRunConfig: RunConfig = {
  autoRetestLocal: true,
  maxRetries: 3,
  goal: "",
  projectRoot: path.resolve(process.env.REFORM_PROJECT_ROOT ?? rootDir),
  appUrl: process.env.REFORM_APP_URL ?? "http://127.0.0.1:3000",
  requireApproval: true,
  llmProvider: detectProvider(),
  model: defaultModelFor(detectProvider()),
  visualPlayback: {
    headless: true,
    showCursor: false,
    moveDurationMs: 250,
    actionDelayMs: 80,
  },
  browserActions: [],
  regressionChecks: [],
  allowChanges: false,
};

export function normalizeRunConfig(input?: Partial<RunConfig>): RunConfig {
  const merged: RunConfig = {
    ...defaultRunConfig,
    ...input,
    visualPlayback: {
      ...defaultRunConfig.visualPlayback,
      ...input?.visualPlayback,
    },
    browserActions: input?.browserActions ?? defaultRunConfig.browserActions,
    regressionChecks: input?.regressionChecks ?? defaultRunConfig.regressionChecks,
  };

  return {
    ...merged,
    llmProvider: isLlmProvider(merged.llmProvider) ? merged.llmProvider : defaultRunConfig.llmProvider,
    projectRoot: path.resolve(merged.projectRoot),
  };
}
