const contextLines = 3;

/** Replaces the first match only, and takes `after` literally, `$` signs included. */
export function replaceFirst(content: string, before: string, after: string) {
  return content.replace(before, () => after);
}

/** One hunk that spans everything that changed, with a few unchanged lines around it. */
export function createUnifiedDiff(filePath: string, before: string, after: string) {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  let start = 0;

  while (
    start < beforeLines.length &&
    start < afterLines.length &&
    beforeLines[start] === afterLines[start]
  ) {
    start += 1;
  }

  let beforeEnd = beforeLines.length;
  let afterEnd = afterLines.length;

  while (
    beforeEnd > start &&
    afterEnd > start &&
    beforeLines[beforeEnd - 1] === afterLines[afterEnd - 1]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }

  const lead = beforeLines.slice(Math.max(0, start - contextLines), start);
  const trail = beforeLines.slice(beforeEnd, beforeEnd + contextLines);
  const removed = beforeLines.slice(start, beforeEnd);
  const added = afterLines.slice(start, afterEnd);
  const hunkStart = start - lead.length + 1;
  const unchanged = lead.length + trail.length;

  return [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${hunkStart},${removed.length + unchanged} +${hunkStart},${added.length + unchanged} @@`,
    ...lead.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...trail.map((line) => ` ${line}`),
  ].join("\n");
}
