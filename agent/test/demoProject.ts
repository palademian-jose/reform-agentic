import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { chromium } from "playwright";
import { launchDomBrowser } from "./domBrowser.ts";

const demoDir = fileURLToPath(new URL("../../demo/tea-shop", import.meta.url));

/** A private copy of the tea shop, running on a free port. */
export async function startDemoProject(t: TestContext) {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), "reform-demo-"));
  await cp(demoDir, projectRoot, { recursive: true });
  const app = spawn(process.execPath, ["server.mjs"], { cwd: projectRoot, env: { ...process.env, PORT: "0" } });
  t.after(() => app.kill());
  const appUrl = await new Promise<string>((resolve, reject) => {
    app.stdout.on("data", (chunk) => resolve(String(chunk).match(/http:\S+/)![0]));
    app.on("exit", () => reject(new Error("The tea shop didn't start.")));
  });
  return { projectRoot, appUrl, read: (file: string) => readFile(path.join(projectRoot, file), "utf8") };
}

/** Chromium when it's installed, and always when REFORM_TEST_BROWSER=chromium. Otherwise the stand-in. */
export async function pickBrowser() {
  try {
    await (await chromium.launch()).close();
    return { name: "Chromium", launch: () => chromium.launch() };
  } catch (error) {
    if (process.env.REFORM_TEST_BROWSER === "chromium") throw error;
    return { name: "the DOM stand-in", launch: launchDomBrowser };
  }
}
