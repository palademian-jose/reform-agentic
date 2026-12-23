import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { planEdits, undoChanges, writeChanges } from "../src/project.ts";

async function makeProject() {
  const parent = await mkdtemp(path.join(os.tmpdir(), "reform-edits-"));
  const root = path.join(parent, "app");
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  await writeFile(path.join(root, "a.js"), "const price = 1;\nconst tax = 1;\n");
  await writeFile(path.join(root, ".env"), "KEY=1");
  await writeFile(path.join(root, "node_modules", "x.js"), "KEY=1");
  await writeFile(path.join(parent, "outside.js"), "KEY=1");
  await symlink(path.join(parent, "outside.js"), path.join(root, "link.js"));
  return { root, parent };
}

const edit = (filePath: string, before: string, after: string) => ({ filePath, before, after, reason: "", diff: "" });

test("edits outside the project, to secrets and to installed packages are refused", async () => {
  const { root, parent } = await makeProject();
  for (const file of ["../outside.js", path.join(parent, "outside.js"), "link.js", ".env", "node_modules/x.js", "none.js"]) {
    const { patches, skipped } = await planEdits(root, [edit(file, "KEY=1", "KEY=2")]);
    assert.equal(patches.length, 0, file);
    assert.equal(skipped.length, 1, file);
  }
});

test("dollar signs in an edit are kept as written", async () => {
  const { root } = await makeProject();
  const after = "price = `$${a}$&$'`";
  const { changes } = await planEdits(root, [edit("a.js", "price = 1", after)]);
  await writeChanges(changes);
  assert.ok((await readFile(path.join(root, "a.js"), "utf8")).includes(after));
});

test("an edit that fits several places is refused", async () => {
  const { root } = await makeProject();
  assert.match((await planEdits(root, [edit("a.js", "= 1", "= 2")])).skipped[0], /2 times/);
});

test("two edits to one file are applied together, and undone together", async () => {
  const { root } = await makeProject();
  const file = path.join(root, "a.js");
  const { changes } = await planEdits(root, [edit("a.js", "price = 1", "price = 2"), edit("a.js", "tax = 1", "tax = 3")]);
  await writeChanges(changes);
  assert.equal(await readFile(file, "utf8"), "const price = 2;\nconst tax = 3;\n");
  assert.deepEqual(await undoChanges(changes), []);
  assert.equal(await readFile(file, "utf8"), "const price = 1;\nconst tax = 1;\n");
});

test("someone else's later edits are never overwritten", async () => {
  const { root } = await makeProject();
  const file = path.join(root, "a.js");
  const { changes } = await planEdits(root, [edit("a.js", "price = 1", "price = 2")]);

  await writeFile(file, "mine");
  await assert.rejects(writeChanges(changes), /changed while the fix was waiting/);
  assert.deepEqual(await undoChanges(changes), ["a.js"]);
  assert.equal(await readFile(file, "utf8"), "mine");
});
