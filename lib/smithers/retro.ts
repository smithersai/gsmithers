type RetroCommit = {
  hash: string;
  author: string;
  email: string;
  timestamp: string;
  subject: string;
  insertions: number;
  deletions: number;
  filesChanged: number;
  testLoc: number;
};

function isTestPath(path: string): boolean {
  return /(?:^|\/)(?:__tests__|tests?|specs?)\//i.test(path)
    || /(?:^|\/)(?:test_[^/]+|[^/]+[._](?:test|spec)|tests?)\.[^/]+$/i.test(path);
}

// With -z each header field and numstat record ends in NUL. Renames and
// copies leave the path field empty and supply two more NUL-delimited paths.
export function parseRetroLog(log: string) {
  const records = log.split("\0");
  const commits: RetroCommit[] = [];
  const fileCounts = new Map<string, number>();
  let commit: RetroCommit | undefined;

  for (let i = 0; i < records.length; i++) {
    const record = records[i]!.replace(/^\n+/, "");
    if (!record) continue;
    if (/^[a-f0-9]{40}$/.test(record)) {
      commit = {
        hash: record,
        author: records[++i]!,
        email: records[++i]!,
        timestamp: records[++i]!,
        subject: records[++i]!,
        insertions: 0,
        deletions: 0,
        filesChanged: 0,
        testLoc: 0,
      };
      commits.push(commit);
      continue;
    }
    const stat = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(record);
    if (!commit || !stat) continue;
    let path = stat[3];
    if (!path) {
      i += 2;
      path = records[i];
    }
    if (!path) continue;
    fileCounts.set(path, (fileCounts.get(path) ?? 0) + 1);
    commit.filesChanged++;
    // Binary files count as changes but have no line counts.
    const added = stat[1] === "-" ? 0 : Number(stat[1]);
    commit.insertions += added;
    commit.deletions += stat[2] === "-" ? 0 : Number(stat[2]);
    if (isTestPath(path)) commit.testLoc += added;
  }
  return { commits, fileCounts };
}
