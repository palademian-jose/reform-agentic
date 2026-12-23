import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Page } from "playwright";
import { normalizeRunConfig } from "../src/config.ts";
import { startAgentServer } from "../src/server.ts";
import { checkLayout } from "./layoutCheck.ts";

/** Walks through Reform's page in Chromium with the tea shop, and saves a picture of each state. */
const outDir = fileURLToPath(new URL("../runtime/page-shots", import.meta.url));
const demoDir = fileURLToPath(new URL("../../demo/tea-shop", import.meta.url));
const sizes = { desktop: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } };

const projectRoot = await mkdtemp(path.join(os.tmpdir(), "reform-shots-"));
await cp(demoDir, projectRoot, { recursive: true });
await mkdir(outDir, { recursive: true });
const app = spawn(process.execPath, ["server.mjs"], { cwd: projectRoot, env: { ...process.env, PORT: "0" } });
const appUrl = await new Promise<string>((resolve) => {
  app.stdout.on("data", (chunk) => resolve(String(chunk).match(/http:\S+/)![0]));
});
const server = await startAgentServer({
  port: 0,
  config: normalizeRunConfig({ projectRoot, appUrl, llmProvider: "scripted", requireApproval: true, allowChanges: true }),
});
const browser = await chromium.launch();
const errors: string[] = [];

async function shoot(page: Page, name: string) {
  for (const [size, viewport] of Object.entries(sizes)) {
    await page.setViewportSize(viewport);
    // Lets the seam finish moving.
    await page.waitForTimeout(800);
    const { faults, outline } = await page.evaluate(checkLayout);
    errors.push(...faults.map((fault) => `${name}, ${size}: ${fault}`));
    console.log(`\n${name}, ${size}\n${outline.join("\n")}`);
    await page.screenshot({ path: path.join(outDir, `${name}-${size}.png`), fullPage: true });
  }
  await page.setViewportSize(sizes.desktop);
}

try {
  const page = await browser.newPage({ viewport: sizes.desktop });
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await page.goto(server.url);
  await page.locator("#flow-list button").first().waitFor();
  await shoot(page, "1-start");

  await page.locator("#explore").click();
  await page.getByText("problems found").waitFor({ timeout: 120_000 });
  await shoot(page, "2-map");
  await page.locator(".presses button", { hasText: "Add Jasmine pearl" }).first().click();
  await shoot(page, "3-problem");

  await page.locator("#press-fix").click();
  await page.locator("#approve").waitFor({ timeout: 60_000 });
  await shoot(page, "4-fix");
  await page.locator("#approve").click();
  await page.locator("#undo").waitFor({ timeout: 60_000 });
  await shoot(page, "5-fixed");
} finally {
  await browser.close();
  await server.close();
  app.kill();
}

if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
}
