#!/usr/bin/env node
// dual-review — run the GPT review through opencode and write gpt.md.
//
//   run-opencode.mjs <cacheDir> [--model <id>] [--timeout <minutes>] [--bin <opencode>]
//
// Never exits non-zero for a reviewer failure: it writes gpt.skipped.json instead so the
// pipeline continues Claude-only.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { isReview } from "./findings.mjs";

function usageExit() {
  console.error("usage: run-opencode.mjs <cacheDir> [--model <id>] [--timeout <minutes>] [--bin <opencode>]");
  process.exit(2);
}

const argv = process.argv.slice(2);
const cacheDir = argv[0] && !argv[0].startsWith("-") ? path.resolve(argv[0]) : usageExit();
let modelOverride = null;
let timeoutMinutes = 20;
let bin = "opencode";
for (let i = 1; i < argv.length; i += 1) {
  const value = () => argv[++i] ?? usageExit();
  if (argv[i] === "--model") modelOverride = value();
  else if (argv[i] === "--timeout") timeoutMinutes = Number(value());
  else if (argv[i] === "--bin") bin = value();
  else usageExit();
}

const meta = JSON.parse(fs.readFileSync(path.join(cacheDir, "meta.json"), "utf8"));
const model = modelOverride ?? meta.gptModel;
const prompt = fs.readFileSync(meta.paths.reviewerPrompt, "utf8");
const startedAt = Date.now();
const log = [];

function note(line) {
  log.push(`${new Date().toISOString()} ${line}`);
  console.log(`[opencode] ${line}`);
}

function finish() {
  fs.writeFileSync(meta.paths.gptLog, `${log.join("\n")}\n`);
}

function skip(reason) {
  fs.rmSync(meta.paths.gpt, { force: true });
  fs.writeFileSync(
    meta.paths.gptSkipped,
    JSON.stringify({ reason, model, backend: "opencode", at: new Date().toISOString() }, null, 2),
  );
  note(`skipped — ${reason}`);
  finish();
  process.exit(0);
}

fs.rmSync(meta.paths.gpt, { force: true });
fs.rmSync(meta.paths.gptSkipped, { force: true });

// opencode configs reference provider keys as {env:NAME}. Interactive shells export those from rc
// files that a non-interactive runner never sources. When any such variable is missing here, run
// opencode through the user's shell with the rc sourced, so it inherits the same environment as
// their terminal. This script never reads the values itself.
function missingConfigEnv() {
  const home = process.env.HOME ?? "";
  const configFiles = [
    path.join(home, ".config", "opencode", "opencode.jsonc"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(meta.repoRoot, "opencode.jsonc"),
    path.join(meta.repoRoot, "opencode.json"),
  ];
  const names = new Set();
  for (const file of configFiles) {
    try {
      for (const match of fs.readFileSync(file, "utf8").matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
        names.add(match[1]);
      }
    } catch {}
  }
  return [...names].filter((name) => !process.env[name]);
}

// A run cannot answer a permission prompt. opencode cancels the web search tool's prompt even under
// --auto, emits an error event and exits 1, although the review continues. Deny the tool so the model
// is not offered it; webfetch needs no prompt and stays available.
function runEnv() {
  let config = {};
  try {
    config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "{}");
  } catch {}
  config.permission = { ...(config.permission ?? {}), websearch: "deny" };
  // opencode takes its directory from PWD, which spawn's cwd option does not update. Without this the
  // session opens in the directory this script was started from, and the reviewer reads that tree.
  return { ...process.env, PWD: meta.reviewCwd, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
}

function launch(command, commandArgs) {
  const options = { cwd: meta.reviewCwd, env: runEnv(), stdio: ["pipe", "pipe", "pipe"] };
  const missing = missingConfigEnv();
  const shell = process.env.SHELL ?? "";
  const rc = shell.endsWith("zsh") ? "~/.zshrc" : shell.endsWith("bash") ? "~/.bashrc" : null;
  if (missing.length === 0 || !rc || process.platform === "win32") return spawn(command, commandArgs, options);
  note(`${missing.join(", ")} not set in this environment; running under ${shell} with ${rc} sourced`);
  const quoted = [command, ...commandArgs].map((arg) => `'${arg.replaceAll("'", `'\\''`)}'`).join(" ");
  return spawn(shell, ["-c", `source ${rc} >/dev/null 2>&1; exec ${quoted}`], options);
}

// --standalone starts a private server, which reads OPENCODE_CONFIG_CONTENT; the background service
// ignores it.
const args = ["run", "--standalone", "--format", "json", "--agent", "plan", "--auto", "-m", model];
note(`starting ${bin} ${args.join(" ")} in ${meta.reviewCwd}`);

const child = launch(bin, args);
let spawnError = null;
let stderr = "";
let eventError = "";
let timedOut = false;
let messageId = "";
let messageText = [];
const usage = { input: 0, output: 0 };

const timer = setTimeout(() => {
  timedOut = true;
  child.kill("SIGTERM");
}, timeoutMinutes * 60 * 1000);

child.on("error", (error) => {
  spawnError = error;
});
child.stderr.on("data", (chunk) => {
  stderr += chunk.toString();
});
child.stdin.on("error", () => {});
child.stdin.end(prompt);

readline.createInterface({ input: child.stdout }).on("line", (line) => {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  const part = event?.part;
  if (event?.type === "error") {
    eventError = event.error?.data?.message ?? event.error?.message ?? event.error?.name ?? "unknown error";
    note(`error event: ${eventError}`);
  } else if (event?.type === "tool_use" && part?.tool) {
    note(`tool: ${part.tool}`);
  } else if (event?.type === "step_finish" && part?.tokens) {
    usage.input += (part.tokens.input ?? 0) + (part.tokens.cache?.read ?? 0) + (part.tokens.cache?.write ?? 0);
    usage.output += part.tokens.output ?? 0;
  } else if (event?.type === "text" && typeof part?.text === "string") {
    if (part.messageID !== messageId) {
      messageId = part.messageID ?? "";
      messageText = [];
    }
    messageText.push(part.text);
  }
});

child.on("close", (code) => {
  clearTimeout(timer);
  const elapsedSeconds = Math.round((Date.now() - startedAt) / 100) / 10;
  const finalText = messageText.join("\n").trim();
  if (spawnError?.code === "ENOENT" || code === 127) skip(`${bin} CLI not found on PATH; set LITELLM_BASE_URL to use the LiteLLM backend instead`);
  if (timedOut) skip(`timed out after ${timeoutMinutes} minutes`);
  // An error event does not end the run: opencode reports it and the model carries on. Keep the review
  // whenever a final response arrived.
  if (!finalText) {
    const detail = eventError || stderr.trim().split("\n").slice(-5).join("\n") || (code === 0 ? "no final response" : `exit code ${code}`);
    skip(detail);
  }
  if (!isReview(finalText)) skip(`the final response is not a complete review${eventError ? `; last error: ${eventError}` : ""}`);
  if (code !== 0) note(`opencode exited ${code}${eventError ? ` after: ${eventError}` : ""}; keeping the final response`);
  fs.writeFileSync(meta.paths.gpt, `${finalText}\n`);
  fs.writeFileSync(
    meta.paths.gptUsage,
    JSON.stringify({ model, backend: "opencode", input: usage.input, output: usage.output, elapsedSeconds }, null, 2),
  );
  note(`done in ${elapsedSeconds}s — ${usage.input} tokens in / ${usage.output} out → ${meta.paths.gpt}`);
  finish();
});
