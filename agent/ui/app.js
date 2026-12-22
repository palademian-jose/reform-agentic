const $ = (id) => document.getElementById(id);

const titles = {
  planning: "Planning the test",
  observing: "Running the test",
  analyzing: "The test failed",
  tracing_issue: "Finding the cause",
  proposing_patch: "Writing the fix",
  awaiting_approval: "Here's what's broken",
  applying_fix: "Applying the fix",
  rebuilding: "Applying the fix",
  retesting: "Testing the fix",
  running_regressions: "Checking the other pages",
  needs_review: "Not fixed yet",
};
const tones = { analyzing: "broken", awaiting_approval: "broken", needs_review: "broken", verified: "mended" };

/** @type {any} */
let snapshot = null;
let steps = [];
let running = false;
let picked = null;
let newestShot = "";

async function post(path, body = {}) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const reply = await response.json();
  if (!response.ok) throw new Error(reply.message ?? "Reform didn't accept that.");
}

/** Runs a click's request, and shows what went wrong if it fails. */
async function act(request) {
  $("notice").textContent = "";
  try {
    await request();
  } catch (error) {
    $("notice").textContent = error instanceof TypeError ? "Reform isn't running. Start it again in your terminal." : error.message;
    render();
  }
}

function make(tag, text, attributes = {}) {
  const element = document.createElement(tag);
  element.textContent = text;
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  return element;
}

function statusOf(index) {
  const last = (pass) => steps.findLast((step) => step.pass === pass && step.index === index)?.status;
  const retesting = steps.some((step) => step.pass === "retest");
  return { now: (retesting && last("retest")) || (retesting ? "waiting" : last("first")) || "waiting", was: last("first") };
}

function renderSeam() {
  const labels = snapshot?.stepLabels ?? [];
  const seam = $("seam");
  if (seam.childElementCount !== labels.length || labels.some((label, i) => seam.children[i].textContent !== label)) {
    seam.replaceChildren(...labels.map((label) => make("li", label)));
  }
  labels.forEach((_, index) => {
    const { now, was } = statusOf(index);
    const item = seam.children[index];
    item.dataset.status = now;
    item.dataset.was = was ?? "";
    item.setAttribute("aria-current", now === "running" ? "step" : "false");
    item.title = { passed: "Worked", failed: "Didn't work", running: "Running", waiting: "Not run yet" }[now];
  });
  seam.dataset.mended = String(snapshot?.stage === "verified" && steps.some((step) => step.pass === "retest"));
}

function renderDiff(edit) {
  const box = make("div", "", { class: "diff" });
  const code = document.createElement("code");
  for (const line of edit.diff.split("\n").slice(3)) {
    const kind = line.startsWith("+") ? "in" : line.startsWith("-") ? "out" : "same";
    code.append(make("span", line || " ", { class: kind }));
  }
  const pre = make("pre", "", { tabindex: "0", "aria-label": `Changes to ${edit.filePath}` });
  pre.append(code);
  box.append(make("h3", edit.filePath), pre);
  return box;
}

function renderFix() {
  const patch = snapshot.pendingPatch;
  const waiting = snapshot.stage === "awaiting_approval" && running;
  $("fix").hidden = !patch?.edits.length || !["awaiting_approval", "verified", "needs_review"].includes(snapshot.stage);
  $("decision").hidden = !waiting;
  if ($("fix").hidden) {
    delete $("fix").dataset.id;
    return;
  }
  // Drawn once for each fix, so that a new log line doesn't clear a selection.
  if ($("fix").dataset.id === patch.id) return;
  $("fix").dataset.id = patch.id;
  $("cause").textContent = patch.rootCause;
  $("rationale").textContent = patch.rationale;
  $("diffs").replaceChildren(...patch.edits.map(renderDiff));
  $("byline").textContent = `Try ${patch.attempt} of ${snapshot.run.maxRetries}, written by ${patch.model || "the model"}.`;
  $("note").value = "";
  for (const id of ["approve", "reject"]) $(id).disabled = false;
}

function renderShot() {
  const { beforePath, afterPath } = snapshot.screenshots;
  const ended = !running || snapshot.stage === "awaiting_approval";
  const compare = ended && beforePath && afterPath;
  const side = picked ?? "after";
  const src = compare ? (side === "before" ? beforePath : afterPath) : newestShot || afterPath || beforePath;

  $("switch").hidden = !compare;
  $("show-before").setAttribute("aria-pressed", String(side === "before"));
  $("show-after").setAttribute("aria-pressed", String(side === "after"));
  $("shot").hidden = !src;
  $("no-shot").hidden = Boolean(src);
  $("shot-caption").textContent = compare ? "" : src ? "The app, as the test sees it" : "";
  if (src) {
    // The same file name is used again in the next run, so ask for a fresh one each time.
    const fresh = `${src}?run=${snapshot.run.id}-${steps.length}`;
    if ($("shot").getAttribute("src") !== fresh) $("shot").src = fresh;
    $("shot").alt = compare ? `The app ${side} the fix` : "The app, as the test sees it";
  }
}

function render() {
  $("start").disabled = running;
  $("stop").hidden = !running;
  for (const button of $("flow-list").querySelectorAll("button")) button.disabled = running;

  // Before the first run there is only the goal to show.
  const started = running || Boolean(snapshot?.primaryFlow) || snapshot?.stage === "needs_review";
  $("run").hidden = !started || !snapshot;
  if ($("run").hidden) return;

  const fixed = snapshot.stage === "verified" && snapshot.canUndo;
  const undone = snapshot.stage === "needs_review" && /undone/.test(snapshot.detail) && !running;
  const title =
    snapshot.stage === "verified" ? (fixed ? "Fixed" : "It works") : undone ? "Fix undone" : (titles[snapshot.stage] ?? "Working");
  document.title = snapshot.stage === "awaiting_approval" ? "Fix ready, Reform" : `${title}, Reform`;
  document.querySelector(".matter").dataset.tone = tones[snapshot.stage] ?? "";
  $("title").textContent = title;
  $("detail").textContent = snapshot.detail;

  renderSeam();
  renderFix();
  renderShot();

  $("checks").hidden = snapshot.regressions.length === 0;
  $("checks").replaceChildren(
    ...snapshot.regressions.map((check) =>
      make("li", check.failedBefore && !check.passed ? `${check.detail} It didn't before the fix either.` : check.detail, {
        "data-passed": String(check.passed),
      }),
    ),
  );
  $("undo").hidden = !fixed || running;

  const { consoleErrors, networkFailures } = snapshot.evidence;
  $("evidence").hidden = consoleErrors.length + networkFailures.length === 0;
  $("evidence-list").replaceChildren(...[...consoleErrors, ...networkFailures].map((entry) => make("li", entry)));
}

function addLogs(entries) {
  $("log").append(...entries.map((entry) => make("li", `${new Date(entry.timestamp).toLocaleTimeString()}  ${entry.message}`)));
}

const handlers = {
  state(payload) {
    snapshot = payload;
  },
  step(payload) {
    if (payload.pass === "retest" && payload.index === 0 && payload.status === "running") {
      steps = steps.filter((step) => step.pass !== "retest");
    }
    steps.push(payload);
    if (payload.shot) newestShot = payload.shot;
  },
  log: (payload) => addLogs([payload]),
  logs(payload) {
    $("log").replaceChildren();
    addLogs(payload);
  },
  run_started() {
    running = true;
    steps = [];
    newestShot = "";
    picked = null;
    $("log").replaceChildren();
  },
  run_ended() {
    running = false;
  },
};

function listen() {
  const events = new EventSource("/events");
  events.addEventListener("open", async () => {
    steps = [];
    running = (await (await fetch("/health")).json()).running;
    $("notice").textContent = "";
    render();
  });
  events.addEventListener("message", (event) => {
    const { type, payload } = JSON.parse(event.data);
    handlers[type]?.(payload);
    render();
  });
  events.addEventListener("error", () => {
    $("notice").textContent = "Lost touch with Reform. Trying again.";
  });
}

async function setUp() {
  const [health, { flows }] = await Promise.all(
    ["/health", "/flows"].map(async (path) => (await fetch(path)).json()),
  );
  $("app-link").href = health.config.appUrl;
  $("app-link").textContent = health.config.appUrl.replace(/^https?:\/\//, "");
  const { plan, diagnose, escalate } = health.models;
  $("models").textContent =
    health.config.llmProvider === "scripted"
      ? "None. This demo uses scripted replies."
      : plan === escalate
        ? plan || health.config.llmProvider
        : `${plan} plans, ${diagnose} finds the cause, ${escalate} takes over if a fix fails`;

  $("flows").hidden = flows.length === 0;
  $("flow-list").replaceChildren(
    ...flows.map((flow) => {
      const item = document.createElement("li");
      const button = make("button", flow.goal, { type: "button" });
      button.addEventListener("click", () => {
        $("goal").value = flow.goal;
        void act(() => post("/run", { flowId: flow.id }));
      });
      item.append(button);
      return item;
    }),
  );
  listen();
}

$("goal-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void act(() => post("/run", { goal: $("goal").value.trim() }));
});
$("goal").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!running) $("goal-form").requestSubmit();
  }
});
$("stop").addEventListener("click", () => act(() => post("/stop")));
$("undo").addEventListener("click", () => act(() => post("/undo")));
for (const [id, path] of [
  ["approve", "/approve"],
  ["reject", "/reject"],
]) {
  $(id).addEventListener("click", () => {
    for (const other of ["approve", "reject"]) $(other).disabled = true;
    void act(() => post(path));
  });
}
$("note-form").addEventListener("submit", (event) => {
  event.preventDefault();
  void act(() => post("/reject", { note: $("note").value.trim() }));
});
$("show-before").addEventListener("click", () => {
  picked = "before";
  render();
});
$("show-after").addEventListener("click", () => {
  picked = "after";
  render();
});

setUp().catch(() => {
  $("notice").textContent = "Couldn't reach Reform. Start it again in your terminal.";
});
