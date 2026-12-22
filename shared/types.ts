export type RepairStage =
  | "planning"
  | "observing"
  | "analyzing"
  | "tracing_issue"
  | "proposing_patch"
  | "awaiting_approval"
  | "applying_fix"
  | "rebuilding"
  | "retesting"
  | "running_regressions"
  | "verified"
  | "needs_review";

export type BrowserActionKind =
  | "goto"
  | "fill"
  | "hover"
  | "click"
  | "wait_for_text"
  | "wait_for_url"
  | "select"
  | "no_errors";

export interface BrowserAction {
  kind: BrowserActionKind;
  target: string;
  value?: string;
  /** What to call the target when its own text is a selector. */
  label?: string;
}

export interface FlowReplaySnapshot {
  id: string;
  label: string;
  startUrl: string;
  browserActions: BrowserAction[];
  regressionChecks: RegressionCheck[];
  capturedAt: string;
  currentActionIndex: number | null;
  failingActionIndex: number | null;
  failingAction: BrowserAction | null;
  finalUrl: string;
  failureReason: string | null;
}

export interface RegressionCheck {
  path: string;
  expectText?: string;
}

export interface VisualPlaybackConfig {
  headless: boolean;
  showCursor: boolean;
  moveDurationMs: number;
  actionDelayMs: number;
}

/** `scripted` replays canned replies for the offline demo. No model is called. */
export type LlmProvider = "anthropic" | "openrouter" | "zai" | "openai" | "scripted";

export interface RunConfig {
  goal: string;
  projectRoot: string;
  appUrl: string;
  requireApproval: boolean;
  autoRetestLocal: boolean;
  maxRetries: number;
  llmProvider: LlmProvider;
  /** Overrides the model for every job. Empty means the provider's own choice. */
  model: string;
  visualPlayback: VisualPlaybackConfig;
  /** The steps to run. Empty means Reform plans them from the goal. */
  browserActions: BrowserAction[];
  regressionChecks: RegressionCheck[];
  /** Whether exploring may send requests that change the app's data. */
  allowChanges: boolean;
}

export type StepStatus = "waiting" | "running" | "passed" | "failed";

/** One browser step as it runs, so the page can follow along. */
export interface FlowStepEvent {
  pass: "first" | "retest";
  index: number;
  status: StepStatus;
  /** Path of a picture of the app after this step. */
  shot?: string;
}

/** A function in the app's own code. */
export interface AppFunction {
  name: string;
  file: string;
  /** Known when the function is found in the project's files. */
  line?: number;
}

/** One state of the app that Reform has seen: a page and the controls it offers. */
export interface AppScreen {
  id: string;
  path: string;
  title: string;
  /** How many presses it takes to get here. */
  depth: number;
  shot: string;
}

/** One thing that a person can press on a screen, and what came of pressing it. */
export interface AppAction {
  id: string;
  screenId: string;
  label: string;
  status: "waiting" | "done" | "left";
  /** Why it was left alone. */
  reason?: string;
  /** The screen it ends on. The same as `screenId` when it stays there. */
  leadsTo?: string;
  effects: string[];
  requests: string[];
  functions: AppFunction[];
  problem?: string;
  /** Every step from a clean start up to and including this one. */
  steps: BrowserAction[];
}

export interface ExploreMap {
  status: "running" | "done" | "stopped" | "failed";
  detail: string;
  /** Whether requests that change data were sent, or held back. */
  changedData: boolean;
  screens: AppScreen[];
  actions: AppAction[];
  /** Loop-free ways through the app, as action ids. Long lists are cut. */
  paths: string[][];
  pathCount: number;
  pathCountIsMinimum: boolean;
  functionsRun: number;
  functionsFound: number;
  functionsNotRun: AppFunction[];
  /** What this map leaves out, in plain words. */
  gaps: string[];
}

export interface SavedFlow {
  id: string;
  goal: string;
}

export interface GoalRun {
  id: string;
  goal: string;
  stage: RepairStage;
  targetSelector?: string;
  summary?: string;
  expectedOutcome?: string;
  retryCount?: number;
  maxRetries?: number;
}

export interface EvidenceSummary {
  consoleErrors: string[];
  networkFailures: string[];
  domNotes: string[];
}

export interface PatchSummary {
  filePath: string;
  reason: string;
  diffSummary: string;
}

export interface ProposedFilePatch {
  filePath: string;
  before: string;
  after: string;
  reason: string;
  diff: string;
}

export interface PendingPatch {
  id: string;
  /** What is broken, in plain words. */
  rootCause: string;
  rationale: string;
  /** Which attempt this is, counted from 1. */
  attempt: number;
  /** The model that wrote it. */
  model: string;
  targetFiles: string[];
  confidence: number;
  edits: ProposedFilePatch[];
}

export interface ScreenshotSummary {
  beforePath: string;
  afterPath: string;
}

export interface RegressionResult {
  path: string;
  passed: boolean;
  /** The check already failed before Reform changed anything. */
  failedBefore?: boolean;
  detail: string;
}

export interface AgentLogEntry {
  id: string;
  timestamp: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface RepairStateSnapshot {
  run: GoalRun;
  config: RunConfig;
  stage: RepairStage;
  timestamp: string;
  detail: string;
  /** The steps in plain words, in the order of `config.browserActions`. */
  stepLabels?: string[];
  primaryFlow?: FlowReplaySnapshot | null;
  evidence: EvidenceSummary;
  patch: PatchSummary;
  screenshots: ScreenshotSummary;
  pendingPatch: PendingPatch | null;
  regressions: RegressionResult[];
  /** Whether a verified fix is in the project and can still be undone. */
  canUndo?: boolean;
}

export interface FrameworkInfo {
  name: string;
  metaFramework: string | null;
  version: string | null;
  confidence: number;
  evidence: string[];
}

export interface ElementDescriptor {
  tagName: string;
  id: string | null;
  className: string;
  textContent: string;
  innerHTML?: string;
  outerHTML?: string;
  attributes: Record<string, string>;
  boundingBox: { x: number; y: number; width: number; height: number };
  componentName: string | null;
  parentComponentNames: string[];
  cssSelector: string;
  children?: Array<{
    tagName: string;
    id: string | null;
    className: string;
    textContent: string;
    attributes: Record<string, string>;
  }>;
  descendants?: Array<{
    tagName: string;
    id: string | null;
    className: string;
    textContent: string;
    depth: number;
    attributes: Record<string, string>;
  }>;
  childCount?: number;
  totalDescendants?: number;
}

export interface EditModeRequest {
  element: ElementDescriptor;
  mode: "auto" | "custom";
  customPrompt: string | null;
  currentUrl: string;
  projectRoot: string;
}

export interface EditModeProposal {
  id: string;
  element: ElementDescriptor;
  patches: ProposedFilePatch[];
  rationale: string;
  confidence: number;
}

export interface EditModeProgress {
  proposalId: string;
  stage: "resolving" | "analyzing" | "generating" | "applying";
  detail: string;
  filePath?: string;
  lineNumber?: number;
}
