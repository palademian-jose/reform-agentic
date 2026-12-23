// Runs the last launched goal once in the terminal, without the page.
import { createInterface } from "node:readline/promises";
import { runRepairLoop } from "./repairLoop.ts";
import { loadRuntimeConfig } from "./runtimeConfig.ts";

const config = await loadRuntimeConfig();
if (!config?.goal) {
  throw new Error('Nothing to run yet. Start with: reform --goal "what should work"');
}

await runRepairLoop(config, {
  onLog: (entry) => console.log(entry.message),
  onState: (snapshot) => {
    process.exitCode = snapshot.stage === "verified" ? 0 : 1;
  },
  requestApproval: async (patch) => {
    console.log(`\n${patch.rootCause}\n\n${patch.edits.map((edit) => edit.diff).join("\n\n")}\n`);
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await terminal.question("Apply this fix? Type y, n, or what to change: ");
    terminal.close();
    if (/^y(es)?$/i.test(answer.trim())) return { approved: true };
    return { approved: false, note: /^n(o)?$/i.test(answer.trim()) ? "" : answer };
  },
});
