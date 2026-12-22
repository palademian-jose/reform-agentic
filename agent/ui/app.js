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
/** @type {any} */
let map = null;
let mapIsStale = false;
let mapStart = Date.now();
let pressId = null;
/** Which of the two results is on the page: "run" or "map". */
let view = "run";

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
  $("explore").disabled = running;
  $("stop").hidden = !running;
  for (const button of $("flow-list").querySelectorAll("button")) button.disabled = running;

  // Before the first run there is only the goal to show.
  const started = running || Boolean(snapshot?.primaryFlow) || snapshot?.stage === "needs_review";
  $("run").hidden = view !== "run" || !started || !snapshot;
  // The map stays under a run, so that the next problem is one press away.
  $("map").hidden = !map;
  if (map) renderMap();
  if ($("run").hidden) return;

  const fixed = snapshot.stage === "verified" && snapshot.canUndo;
  const undone = snapshot.stage === "needs_review" && /undone/.test(snapshot.detail) && !running;
  const title =
    snapshot.stage === "verified" ? (fixed ? "Fixed" : "It works") : undone ? "Fix undone" : (titles[snapshot.stage] ?? "Working");
  document.title = snapshot.stage === "awaiting_approval" ? "Fix ready, Reform" : `${title}, Reform`;
  document.querySelector(".matter").dataset.tone = tones[snapshot.stage] ?? "";
  $("title").textContent = title;
  // The title already says the first word.
  $("detail").textContent = snapshot.detail.replace(/^Fixed\. /, "");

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

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const place = ({ name, file, line }) => `${name || "A function without a name"}  ${file}${line ? `:${line}` : ""}`;

/** A page can have several states, so a state is named after the press that leads to it. */
function screenName(screen) {
  const twins = map.screens.filter((other) => other.path === screen.path);
  if (twins[0] === screen) return screen.path;
  const way = map.actions.find((action) => action.leadsTo === screen.id);
  return `${screen.path} after "${way?.label ?? "a press"}"`;
}

function outcome(action) {
  if (action.status === "waiting") return map.status === "running" ? "Not pressed yet" : "Not pressed";
  if (action.status === "left") return "Left alone";
  if (action.problem) return "Goes wrong";
  if (action.leadsTo && action.leadsTo !== action.screenId) {
    return `To ${screenName(map.screens.find((screen) => screen.id === action.leadsTo))}`;
  }
  return action.effects[0] ?? "Stays here";
}

function describeStep({ kind, target, label, value }) {
  const name = label ?? target.replace(/^(role:[^:]*|label|text):/, "");
  return (
    { goto: `Open ${name}`, fill: `Type "${value}" in ${name}`, select: `Choose ${value} in ${name}`, hover: `Point at ${name}` }[kind] ??
    `Press ${name}`
  );
}

function renderScreen(screen) {
  const actions = map.actions.filter((action) => action.screenId === screen.id);
  const drawn = JSON.stringify([screenName(screen), screen.shot, pressId, map.status, actions.map((action) => [action.label, action.status, outcome(action)])]);
  let item = document.getElementById(`screen-${screen.id}`);
  // Redrawn only when it changed, so that the keyboard's place isn't lost.
  if (item?.dataset.drawn === drawn) return item;
  item ??= make("li", "", { id: `screen-${screen.id}` });
  item.dataset.drawn = drawn;

  const head = make("div", "", { class: "screen-head" });
  if (screen.shot) head.append(make("img", "", { src: `${screen.shot}?at=${mapStart}`, alt: "", loading: "lazy" }));
  head.append(make("h2", screen.title || screenName(screen)), make("p", screenName(screen)));

  const list = make("ul", "", { class: "presses" });
  for (const action of actions) {
    const state = action.problem ? "broken" : action.status;
    const button = make("button", "", { type: "button", "aria-pressed": String(action.id === pressId), "data-state": state });
    button.append(make("span", action.label, { class: "press-label" }), make("span", outcome(action), { class: "press-outcome" }));
    button.addEventListener("click", () => {
      pressId = action.id;
      render();
      $("press").scrollIntoView?.({ block: "nearest" });
    });
    const row = document.createElement("li");
    row.append(button);
    list.append(row);
  }
  if (actions.length === 0) list.append(make("li", "Nothing to press here."));

  const hadFocus = Array.from(item.querySelectorAll("button")).indexOf(document.activeElement);
  item.replaceChildren(head, list);
  item.querySelectorAll("button")[hadFocus]?.focus();
  return item;
}

function renderPress() {
  const action = map.actions.find((entry) => entry.id === pressId);
  $("press").hidden = !action;
  if (!action) return;
  const fill = (id, entries) => $(id).replaceChildren(...entries.map((entry) => make("li", entry)));
  $("press-title").textContent = action.label;
  $("press-problem").hidden = !action.problem;
  $("press-problem").textContent = action.problem ?? "";
  $("press-fix").hidden = !action.problem;
  $("press-fix").disabled = running;
  fill("press-effects", action.reason ? [action.reason] : action.status === "waiting" ? [outcome(action)] : action.effects);
  fill("press-steps", action.steps.map(describeStep));
  fill("press-functions", action.functions.map(place));
  $("press-functions-box").hidden = action.functions.length === 0;
  fill("press-requests", action.requests);
  $("press-requests-box").hidden = action.requests.length === 0;
}

function renderMap() {
  const problems = new Set(map.actions.map((action) => action.problem).filter(Boolean)).size;
  const title = {
    running: "Exploring your app",
    failed: "Reform couldn't explore the app",
    stopped: "Stopped before the end",
    done: problems > 0 ? `${plural(problems, "problem")} found` : "Nothing went wrong",
  }[map.status];
  $("map-title").textContent = title;
  $("map-head").dataset.tone = map.status === "done" ? (problems > 0 ? "broken" : "mended") : map.status === "failed" ? "broken" : "";
  const facts = `${plural(map.screens.length, "screen")}, ${plural(map.pathCount, "path")}${map.pathCountIsMinimum ? " or more" : ""}, ${map.functionsRun} of ${plural(map.functionsFound, "function")} run.`;
  $("map-detail").textContent = map.status === "failed" ? map.detail : `${map.detail} ${facts}`;
  $("map-stale").hidden = !mapIsStale;
  if (view === "map") document.title = `${title}, Reform`;

  const screens = map.screens.map(renderScreen);
  const list = $("screens");
  if (list.childElementCount !== screens.length || screens.some((screen, index) => list.children[index] !== screen)) {
    list.replaceChildren(...screens);
  }
  renderPress();
  if (map.status === "running") return;

  const labels = new Map(map.actions.map((action) => [action.id, action.label]));
  $("gaps").replaceChildren(...map.gaps.map((gap) => make("li", gap)));
  $("paths-title").textContent =
    map.paths.length < map.pathCount
      ? `The first ${map.paths.length} of ${map.pathCount}${map.pathCountIsMinimum ? " or more" : ""} paths`
      : plural(map.pathCount, "path");
  $("paths").replaceChildren(...map.paths.map((path) => make("li", path.map((id) => labels.get(id)).join(", then "))));
  $("unused").hidden = map.functionsNotRun.length === 0;
  $("unused-title").textContent = `${plural(map.functionsNotRun.length, "function")} that no press ran`;
  $("unused-list").replaceChildren(...map.functionsNotRun.map((entry) => make("li", place(entry))));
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
  map(payload) {
    if (!map) view = snapshot?.primaryFlow ? view : "map";
    map = payload;
  },
  explore_started() {
    running = true;
    view = "map";
    map = null;
    mapIsStale = false;
    mapStart = Date.now();
    pressId = null;
    $("screens").replaceChildren();
  },
  run_started() {
    running = true;
    view = "run";
    steps = [];
    newestShot = "";
    picked = null;
    $("log").replaceChildren();
  },
  run_ended() {
    running = false;
    if (view === "run" && snapshot?.canUndo) mapIsStale = true;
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

  $("allow-changes").checked = health.config.allowChanges;
  $("start-from-row").hidden = flows.length === 0;
  $("start-from").append(...flows.map((flow) => make("option", `the saved test "${flow.goal}"`, { value: flow.id })));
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
$("explore").addEventListener("click", () =>
  act(() => post("/explore", { allowChanges: $("allow-changes").checked, startFlowId: $("start-from").value })),
);
$("press-fix").addEventListener("click", () => {
  const action = map.actions.find((entry) => entry.id === pressId);
  const screen = map.screens.find((entry) => entry.id === action.screenId);
  const goal = `"${action.label}"${screen ? ` on ${screen.path}` : ""} works without an error`;
  $("goal").value = goal;
  const pages = [...new Set(map.screens.map((entry) => entry.path))].slice(0, 5);
  void act(async () => {
    await post("/run", {
      goal,
      browserActions: [...action.steps, { kind: "no_errors", target: "the page" }],
      regressionChecks: pages.map((path) => ({ path })),
    });
    $("goal-form").scrollIntoView?.();
  });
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
