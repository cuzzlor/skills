#!/usr/bin/env node
// dual-review — publish the PR version of the report to the pull request's Artifacts tab.
//
//   publish-pr-artifact.mjs <cacheDir>
//
// A later run by the same person adds a version to the same artifact, because the name is fixed.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ARTIFACT_NAME = "dual-review";
const INSTALL = "gh extension install github/gh-pr-artifact";

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

const cacheDir = process.argv[2] && !process.argv[2].startsWith("-") ? path.resolve(process.argv[2]) : null;
if (!cacheDir) fail("usage: publish-pr-artifact.mjs <cacheDir>", 2);

const meta = JSON.parse(fs.readFileSync(path.join(cacheDir, "meta.json"), "utf8"));
if (meta.mode !== "pr") fail("dual-review: a PR artifact requires a PR review (mode is not 'pr').");
const page = path.join(cacheDir, "pr-report.html");
if (!fs.existsSync(page)) fail("dual-review: pr-report.html is missing; run render-report.mjs first.");

function gh(args) {
  return execFileSync("gh", args, { cwd: meta.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

try {
  gh(["pr-artifact", "--help"]);
} catch {
  fail(`dual-review: the gh-pr-artifact extension is not available. Install it with: ${INSTALL}`);
}

// The commit is the reviewed one: the PR head can move while the review runs.
let output;
try {
  output = gh([
    "pr-artifact", "publish", meta.prUrl,
    "--name", ARTIFACT_NAME,
    "--body-file", page,
    "--type", "embedded_html",
    "--commit", meta.headSha,
  ]);
} catch (error) {
  const detail = [error.stdout, error.stderr].map((text) => String(text ?? "").trim()).filter(Boolean).join("\n");
  fail(`dual-review: GitHub did not accept the PR artifact: ${detail || error.message}`);
}

// Piped output is tab-separated: status, artifact number, name, source, reason.
const [status, number] = output.trim().split("\t");
const url = /^\d+$/.test(number ?? "") ? `${meta.prUrl}/artifacts/${number}` : null;
console.log(url ? `PR artifact ${status}: ${url}` : `Published the PR artifact: ${output.trim()}`);
