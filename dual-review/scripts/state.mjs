// dual-review — what is remembered about a review target (a PR or a branch) between commits: the
// published page and the findings of recent runs. It lives in the git common directory, so every
// worktree of the repository shares it.

import fs from "node:fs";
import path from "node:path";

const MAX_RUNS = 5;

export function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    return { url: state.url ?? null, runs: Array.isArray(state.runs) ? state.runs : [] };
  } catch {
    return { url: null, runs: [] };
  }
}

export function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...state, runs: state.runs.slice(-MAX_RUNS) }, null, 2));
}

// The run before this one. A repeat of a recorded run compares with what preceded it.
export function previousRun(state, key) {
  const index = state.runs.findIndex((run) => run.key === key);
  return (index === -1 ? state.runs.at(-1) : state.runs[index - 1]) ?? null;
}

export function recordRun(state, run) {
  const index = state.runs.findIndex((other) => other.key === run.key);
  if (index === -1) state.runs.push(run);
  else state.runs[index] = run;
}
