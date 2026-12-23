#!/usr/bin/env node

import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reformRoot = path.resolve(__dirname, "..");
let targetDir = process.cwd();

const help = `Usage: reform [options]        test the web project in this folder
       reform demo             try Reform on a small shop with two planted bugs

  --explore           press everything in the app and map what it does
  --change-data       let exploring save, send and delete for real
  --goal "..."        what should work, in plain words
  --test <name>       start with a saved test from tests/<name>.json
  --url <address>     use an app that is already running, or the address yours starts on
  --cmd "..."         how to start your app, if it isn't "npm run dev"
  --offline           with demo: use scripted replies, so no key is needed
  --watch             show the test browser while it works
  --overlay           also put Reform's panel inside your app's pages
  --no-approval       apply fixes without asking first
  --no-open           don't open Reform in your browser
  --agent-port <n>    default 8787
  --proxy-port <n>    default 5190, used by --overlay
`;

function parseArgs(argv) {
  const options = {
    url: "",
    cmd: "",
    test: "",
    goal: "",
    demo: false,
    offline: false,
    watch: false,
    overlay: false,
    noApproval: false,
    noOpen: false,
    explore: false,
    changeData: false,
    agentPort: 8787,
    proxyPort: 5190,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const next = argv[index + 1];

    if (token === "--url" && next) {
      options.url = next;
      index += 1;
      continue;
    }

    if (token === "--cmd" && next) {
      options.cmd = next;
      index += 1;
      continue;
    }

    if (token === "--goal" && next) {
      options.goal = next;
      index += 1;
      continue;
    }

    if (token === "--test" && next) {
      options.test = next;
      index += 1;
      continue;
    }

    if (token === "--agent-port" && next) {
      options.agentPort = Number(next);
      index += 1;
      continue;
    }

    if (token === "--proxy-port" && next) {
      options.proxyPort = Number(next);
      index += 1;
      continue;
    }

    if (token === "--no-approval") {
      options.noApproval = true;
      continue;
    }

    if (token === "--explore") {
      options.explore = true;
      continue;
    }

    if (token === "--change-data") {
      options.changeData = true;
      continue;
    }

    // --no-browser is the older name.
    if (token === "--no-open" || token === "--no-browser") {
      options.noOpen = true;
      continue;
    }

    if (token === "demo" && index === 0) {
      options.demo = true;
      continue;
    }

    if (token === "--offline" || token === "--watch" || token === "--overlay") {
      options[token.slice(2)] = true;
      continue;
    }

    if (token === "--help" || token === "-h") {
      console.log(help);
      process.exit(0);
    }

    throw new Error(`Reform doesn't know "${token}". Run reform --help to see what it takes.`);
  }

  return options;
}

function readPackageJson(projectRoot) {
  const packageJsonPath = path.join(projectRoot, "package.json");
  if (!existsSync(packageJsonPath)) {
    throw new Error(`There is no package.json in ${projectRoot}. Run reform in your project's folder.`);
  }

  return JSON.parse(readFileSync(packageJsonPath, "utf8"));
}

function detectPackageManager(projectRoot) {
  if (existsSync(path.join(projectRoot, "pnpm-lock.yaml"))) {
    return "pnpm";
  }

  if (existsSync(path.join(projectRoot, "yarn.lock"))) {
    return "yarn";
  }

  if (existsSync(path.join(projectRoot, "bun.lockb")) || existsSync(path.join(projectRoot, "bun.lock"))) {
    return "bun";
  }

  return "npm";
}

function findFreePort(startPort) {
  let port = startPort;

  while (true) {
    const check = spawnSync(
      process.execPath,
      [
        "-e",
        `
          const net = require('node:net');
          const server = net.createServer();
          server.once('error', () => process.exit(1));
          server.once('listening', () => server.close(() => process.exit(0)));
          server.listen(${port}, '127.0.0.1');
        `,
      ],
      { stdio: "ignore" },
    );

    if (check.status === 0) {
      return port;
    }

    port += 1;
  }
}

function detectFramework(packageJson) {
  const deps = {
    ...packageJson.dependencies,
    ...packageJson.devDependencies,
  };

  if (deps.next) {
    return { name: "next", url: "http://127.0.0.1:3000" };
  }

  if (deps["@remix-run/react"]) {
    return { name: "remix", url: "http://127.0.0.1:3000" };
  }

  if (deps["react-scripts"]) {
    return { name: "react-scripts", url: "http://127.0.0.1:3000" };
  }

  if (deps.vite) {
    return { name: "vite", url: "http://127.0.0.1:5173" };
  }

  if (deps.astro) {
    return { name: "astro", url: "http://127.0.0.1:4321" };
  }

  return { name: "unknown", url: "http://127.0.0.1:3000" };
}

function withScriptRunner(packageManager, scriptName, extraArgs = []) {
  if (packageManager === "pnpm") {
    return { command: "pnpm", args: [scriptName, ...extraArgs] };
  }

  if (packageManager === "yarn") {
    return { command: "yarn", args: [scriptName, ...extraArgs] };
  }

  if (packageManager === "bun") {
    return { command: "bun", args: ["run", scriptName, ...extraArgs] };
  }

  return {
    command: "npm",
    args: ["run", scriptName, ...(extraArgs.length > 0 ? ["--", ...extraArgs] : [])],
  };
}

function buildFrameworkArgs(frameworkName, port) {
  if (frameworkName === "vite" || frameworkName === "astro") {
    return ["--host", "127.0.0.1", "--port", String(port), "--strictPort"];
  }

  if (frameworkName === "next") {
    return ["--hostname", "127.0.0.1", "--port", String(port)];
  }

  if (frameworkName === "react-scripts") {
    return [];
  }

  return [];
}

function detectDevCommand(projectRoot, packageJson, packageManager, frameworkName, port) {
  const frameworkArgs = buildFrameworkArgs(frameworkName, port);

  if (packageJson.scripts?.dev) {
    return withScriptRunner(packageManager, "dev", frameworkArgs);
  }

  if (packageJson.scripts?.start) {
    return withScriptRunner(packageManager, "start", frameworkArgs);
  }

  throw new Error("Could not find a dev or start script in the target project.");
}

function prefixStream(child, prefix) {
  child.stdout?.on("data", (chunk) => {
    process.stdout.write(`[${prefix}] ${chunk}`);
  });

  child.stderr?.on("data", (chunk) => {
    process.stderr.write(`[${prefix}] ${chunk}`);
  });
}

async function writeLaunchConfig(config) {
  const runtimePath = path.join(reformRoot, "agent/runtime");
  await mkdir(runtimePath, { recursive: true });
  await writeFile(path.join(runtimePath, "launch-config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/** The saved test to start with. Without --test or --goal there is none, and the page asks. */
async function loadSelectedTest(selectedTestId) {
  if (!selectedTestId) {
    return null;
  }
  const { listFlows } = await import("../agent/src/savedFlows.ts");
  const flows = await listFlows(targetDir);
  const chosen = flows.find((flow) => flow.id === selectedTestId.replace(/\.json$/, ""));
  if (!chosen) {
    const known = flows.map((flow) => flow.id).join(", ") || "none";
    throw new Error(`There is no saved test called "${selectedTestId}". Saved tests: ${known}`);
  }
  return chosen;
}

async function buildTargetConfig(options, appUrl) {
  const { defaultModelFor, detectProvider } = await import("../agent/src/models.ts");
  const provider = options.offline ? "scripted" : detectProvider();
  const test = await loadSelectedTest(options.test);

  return {
    goal: test?.goal ?? options.goal,
    projectRoot: targetDir,
    appUrl,
    requireApproval: !options.noApproval,
    autoRetestLocal: true,
    maxRetries: 3,
    llmProvider: provider,
    model: defaultModelFor(provider),
    visualPlayback: {
      headless: !options.watch,
      showCursor: options.watch,
      moveDurationMs: 350,
      actionDelayMs: 120,
    },
    browserActions: test?.browserActions ?? [],
    regressionChecks: test?.regressionChecks ?? [],
    // The demo works on a copy, so there is nothing to lose.
    allowChanges: options.demo || options.changeData,
  };
}

/** Copies the demo shop, so that Reform's fixes don't change the original. */
async function prepareDemo() {
  const copy = await mkdtemp(path.join(os.tmpdir(), "reform-tea-shop-"));
  await cp(path.join(reformRoot, "demo/tea-shop"), copy, { recursive: true });
  return copy;
}

function openInBrowser(url) {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  const child = spawn(command, args, { stdio: "ignore", detached: true });
  child.on("error", () => console.log(`Open ${url} in your browser.`));
  child.unref();
}

async function isAnswering(url) {
  try {
    await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(3000) });
    return true;
  } catch {
    return false;
  }
}

function spawnManaged(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  prefixStream(child, options.label);
  child.on("error", (error) => console.error(`[${options.label}] ${error.message}`));
  return child;
}

/** Waits until something answers, whatever the status, or until the process behind it ends. */
async function waitForUrl(url, child, timeoutMs = 60000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (await isAnswering(url)) return;
    if (child && child.exitCode !== null) {
      throw new Error("It stopped before it was ready. Its own messages are above.");
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Nothing answered at ${url} within a minute.`);
}

/** Finds what to start and where it will answer. No command means the app already runs. */
async function planTargetApp(options) {
  if (options.url && !options.cmd && (await isAnswering(options.url))) {
    return { appUrl: new URL(options.url).origin, command: null };
  }

  const packageJson = readPackageJson(targetDir);
  const framework = detectFramework(packageJson);
  const wantedUrl = new URL(options.url || framework.url);
  const wantedPort = Number(wantedUrl.port) || 3000;
  if (options.cmd) {
    // A command of the user's own may not listen to PORT, so its address is what they gave.
    const command = process.platform === "win32" ? "cmd" : "bash";
    return {
      appUrl: wantedUrl.origin,
      command: { command, args: [process.platform === "win32" ? "/c" : "-lc", options.cmd] },
      port: wantedPort,
    };
  }

  const port = findFreePort(wantedPort);
  return {
    appUrl: `http://127.0.0.1:${port}`,
    command: detectDevCommand(targetDir, packageJson, detectPackageManager(targetDir), framework.name, port),
    port,
  };
}

async function main() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    throw new Error(`Reform needs Node 22.18 or newer. This is ${process.versions.node}.`);
  }

  const options = parseArgs(process.argv.slice(2));
  const envFile = path.join(reformRoot, ".env");
  if (existsSync(envFile)) {
    process.loadEnvFile(envFile);
  }
  if (options.demo) {
    targetDir = await prepareDemo();
  } else if (options.offline) {
    throw new Error("--offline only works with the demo: reform demo --offline");
  }

  const target = await planTargetApp(options);
  await writeLaunchConfig(await buildTargetConfig(options, target.appUrl));

  const agentPort = findFreePort(options.agentPort);
  const proxyPort = options.overlay ? findFreePort(options.proxyPort) : null;
  const agentUrl = `http://127.0.0.1:${agentPort}`;
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  const overlayUrl = `${agentUrl}/overlay.js`;

  const children = [];
  const cleanup = () => {
    for (const child of children) {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      cleanup();
      process.exit(0);
    });
  }
  process.on("exit", cleanup);

  let app = null;
  if (target.command) {
    app = spawnManaged(target.command.command, target.command.args, {
      cwd: targetDir,
      // BROWSER=none keeps create-react-app from opening a tab of its own.
      env: { ...process.env, PORT: String(target.port), BROWSER: "none" },
      label: "app",
    });
    children.push(app);
  }

  const agent = spawnManaged(process.execPath, [path.join(reformRoot, "agent/src/server.ts")], {
    cwd: reformRoot,
    env: {
      ...process.env,
      REFORM_AGENT_PORT: String(agentPort),
      REFORM_ALLOWED_ORIGINS: options.overlay ? proxyUrl : "",
    },
    label: "agent",
  });
  children.push(agent);

  if (options.overlay) {
    children.push(
      spawnManaged(
        process.execPath,
        [
          path.join(reformRoot, "scripts/proxy-server.mjs"),
          "--port",
          String(proxyPort),
          "--target-origin",
          target.appUrl,
          "--overlay-url",
          overlayUrl,
        ],
        { cwd: reformRoot, env: process.env, label: "proxy" },
      ),
    );
  }

  await waitForUrl(target.appUrl, app);
  await waitForUrl(`${agentUrl}/health`, agent);

  console.log(`
Reform is ready: ${agentUrl}
  Testing        ${target.appUrl}
  Project        ${targetDir}${options.overlay ? `\n  With overlay   ${proxyUrl}` : ""}
Press Ctrl+C to stop.
`);

  if (options.explore) {
    await fetch(`${agentUrl}/explore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowChanges: options.demo || options.changeData }),
    });
  } else if (options.goal || options.test) {
    await fetch(`${agentUrl}/run`, { method: "POST" });
  }
  if (!options.noOpen) {
    openInBrowser(agentUrl);
  }

  await new Promise(() => {});
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
