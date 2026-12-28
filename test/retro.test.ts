import { expect, test } from "bun:test";
import { parseRetroLog } from "../lib/smithers/retro";

function header(hash: string, subject: string) {
  return [hash.repeat(40), "Ada", "ada@example.com", "2026-01-01 12:00:00 +0000", subject].join("\0");
}

test("retro counts insertions in test paths regardless of the subject", () => {
  const log = [
    header("a", "feat: search"),
    "\n80\t2\tsrc/search.test.ts",
    "",
    header("b", "fix: test mode"),
    "\n20\t0\tsrc/main.ts",
    "",
  ].join("\0");
  const { commits } = parseRetroLog(log);
  expect(commits.map((c) => c.testLoc)).toEqual([80, 0]);
  const added = commits.reduce((sum, c) => sum + c.insertions, 0);
  const tests = commits.reduce((sum, c) => sum + c.testLoc, 0);
  expect(100 * tests / added).toBe(80);
});

test("retro counts mixed changes, binary files and rename destinations once", () => {
  const log = [
    header("a", "refactor: a | b"),
    "\n4\t1\tsrc/contest.ts",
    "5\t2\t__tests__/search.ts",
    "3\t0\t",
    "src/old.ts",
    "src/new.spec.ts",
    "-\t-\ttest/logo.png",
    header("b", "docs: update"),
    "\n2\t1\tsrc/contest.ts",
    "",
  ].join("\0");
  const { commits, fileCounts } = parseRetroLog(log);
  expect(commits[0]).toMatchObject({
    subject: "refactor: a | b",
    filesChanged: 4,
    insertions: 12,
    deletions: 3,
    testLoc: 8,
  });
  expect(commits[1]?.testLoc).toBe(0);
  expect(fileCounts.get("src/contest.ts")).toBe(2);
  expect(fileCounts.get("src/new.spec.ts")).toBe(1);
  expect(fileCounts.has("src/old.ts")).toBe(false);
});
