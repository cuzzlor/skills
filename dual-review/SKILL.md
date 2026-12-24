---
name: dual-review
description: Two independent code reviews — a Claude subagent and a GPT model, run through opencode or a LiteLLM proxy — over a PR, a remote branch, or the current branch's diff, run concurrently and synthesised into one calibrated review, published as an artifact and optionally posted to the PR as line comments and a PR artifact. Triggers: "dual review", "review this PR with both models", "second-opinion review", "/dual-review 123".
argument-hint: [pr-number|pr-url|branch|origin/branch] [--base <ref>] [--working-tree] [--model <provider/model>] [--backend opencode|litellm] [--claude-model opus|sonnet|haiku] [--post] [--pending] [--force]
allowed-tools: Bash(node:*), Read, Agent, Artifact, mcp__claude-artifacts__publish_files, mcp__claude-artifacts__get_artifact, AskUserQuestion
---

# Dual review

Two reviewers see the same request independently — a Claude subagent, and a GPT model — then a fresh Claude subagent consolidates their findings into one calibrated review. The scripts in `${CLAUDE_SKILL_DIR}/scripts/` own everything deterministic: target resolution, diff annotation, the GPT review, parsing, the report page, and GitHub posting. You own orchestration and judgement. Never restate a script's mechanics; run it and act on its output.

All artifacts live in `<repo>/.dual-review/<key>/` (auto-excluded from git). Non-empty model outputs are reused on rerun; `--force` discards them. Optional per-repo defaults: `<repo>/.dual-review/config.json` with `model`, `backend`, `base`, `claudeModel`.

The GPT review has two backends. `opencode` runs the opencode CLI; gather picks it when `opencode` is on `PATH`. `litellm` calls a LiteLLM proxy directly, with read-only file tools; gather picks it when opencode is absent and `LITELLM_BASE_URL` is set, as in a Claude Code cloud session. `--backend` overrides the choice.

Run from inside the repository to review. `$ARGUMENTS` is passed straight to the gather script.

## 1. Gather

```
node ${CLAUDE_SKILL_DIR}/scripts/gather.mjs $ARGUMENTS
```

It prints `meta.json`. Keep it — later steps need `cacheDir`, `reviewCwd`, `mode`, `paths`, `cached`, `post`, `pending`, `claudeModel`, `gptModel`, `gptBackend`. Do **not** read `request.md` or `diff.patch` into your own context; they can be large and they are for the reviewers.

If it fails, relay the error verbatim and stop (common causes: not a git repo, no open PR for the branch, unresolvable `--base`, `gh` not authenticated).

If `cached.synthesis` is true, tell the user you are reusing the cached synthesis and skip to step 4.

## 2. Run both reviews concurrently

Launch both **in the same message** so they overlap. Skip either whose `cached` flag is true.

**GPT review** — `Bash` with `run_in_background: true`, where `<gptBackend>` is `opencode` or `litellm` from `meta.json`:

```
node ${CLAUDE_SKILL_DIR}/scripts/run-<gptBackend>.mjs <cacheDir>
```

**Claude review** — `Agent` with `subagent_type: "general-purpose"`, `run_in_background: true`, and `model: <meta.claudeModel>` only when it is set. Prompt, verbatim with the paths filled in:

> You are an independent code reviewer. Your working directory for this task is `<reviewCwd>` — run every command and read every file relative to it. Read `<cacheDir>/reviewer-prompt.md` and follow it exactly; it names the request file to review. Do not modify any file in the repository. When your review is complete, write the full review Markdown to `<cacheDir>/claude.md` (create or overwrite it), then reply with only the word `done`.

Then wait for both completion notifications. Do not poll, do not predict either result, and do not start synthesis until both have finished. While waiting, if the user asks, say the reviews are still running.

When the notifications arrive:
- If `<cacheDir>/gpt.skipped.json` exists, read its `reason`, tell the user the GPT review was skipped and why, and continue Claude-only.
- If `<cacheDir>/claude.md` is missing or empty, stop and report that the Claude review failed; synthesis requires it.

## 3. Synthesise

`Agent` with `subagent_type: "general-purpose"`, foreground (`run_in_background: false`). Prompt:

> Your working directory for this task is `<reviewCwd>`. Read `<cacheDir>/synthesis-prompt.md` and follow it exactly; it lists the absolute paths of the review request and the two reviews. Write the consolidated review Markdown to `<cacheDir>/synthesis.md` (create or overwrite it), then reply with only the word `done`.

If `synthesis.md` is missing or empty afterwards, stop and report it.

## 4. Parse and render

```
node ${CLAUDE_SKILL_DIR}/scripts/findings.mjs <cacheDir>
node ${CLAUDE_SKILL_DIR}/scripts/render-report.mjs <cacheDir>
```

`findings.mjs` prints a compact summary (counts by severity and source, how many findings anchor to diff lines).

If `findings.mjs` fails because the synthesis does not follow the required format, delete `synthesis.md` and repeat step 3 with the reported problems added to the prompt. If that synthesis was cached (`cached.synthesis`), start again from step 1 without `--force` instead: it reuses the cached reviews and restores the worktree. If the second synthesis also fails, run `findings.mjs` with `--allow-incomplete` and tell the user what is missing.

`render-report.mjs` writes `report.html` and prints the artifact title and description to use.

## 5. Publish the artifact

Each PR or branch has one page, and a run on new commits updates it. `render-report.mjs` prints its `url`, or `null` before the first publish.

- **With the `Artifact` tool:** `file_path: <cacheDir>/report.html`, the printed `title` and `description`, and `icon: "search"`. When `url` is set, pass it and omit `icon`.
- **Otherwise, with `publish_files` from the `claude-artifacts` server:** `files: [{ as: "index.html", path: <page> }]` with the printed `page`, `title` and `icon: "search"`. When `url` is set, first call `get_artifact` with it, then pass the returned `slug`, `version` as `base_version`, and `read` as `shared_live` when it is not `owner`; omit `icon`.

If the tool refuses the file because this session may not read its folder, do not copy the file elsewhere or send its content another way. Continue with steps 6 to 8, and in the report give the path of `page` and say once that it is not published because the session was started outside the reviewed repository. Point to the fix under Troubleshooting. Do not suggest `/add-dir`: the VS Code extension does not have it.

If the page at `url` no longer exists or you cannot edit it, publish a new one. With neither tool, give the user the path of `page`. After publishing, record the URL:

```
node ${CLAUDE_SKILL_DIR}/scripts/render-report.mjs <cacheDir> --save-url <artifact-url>
```

The page is designed by the template; publish it as-is rather than restyling it per run.

## 6. Report to the user

In the terminal: the synthesis Summary paragraph, the severity and agreement counts, what is new, still open and closed since the previous run when there was one, the artifact link, and the cache directory. Note any skipped reviewer. Keep it short — the artifact carries the detail.

## 7. Post to the PR (PR mode only)

Only when `meta.mode` is `"pr"`. Two things can go to the PR: a comment review with the findings, and the report as an artifact in the PR's **Artifacts** tab.

- If `meta.post` is true: post without asking. Add `--submit` unless `meta.pending` is true.
- Otherwise ask with `AskUserQuestion`, using the counts from `findings.mjs`. In a non-interactive session, skip this step.
  - With at least one finding that is not already raised: "Post N line comments and M unanchored findings to PR #n?" with options *Submit a comment review and attach the report* (recommended), *Leave the review pending, without the report*, *Skip*.
  - With none: "Attach the report to PR #n?" with options *Attach the report* and *Skip*.

**Comment review** — only with at least one finding that is not already raised:

```
node ${CLAUDE_SKILL_DIR}/scripts/post-review.mjs <cacheDir> [--submit]
```

Relay its posted/failed counts. The review is always a `COMMENT` review — never approve or request changes on the author's behalf. Findings already posted by an earlier run at the same line are skipped automatically. If it fails, do not attach the report.

**PR artifact** — after the review is submitted, or alone when there is nothing to post. Never with a pending review (`meta.pending`, or the pending option): others could read the report before the review is submitted.

```
node ${CLAUDE_SKILL_DIR}/scripts/publish-pr-artifact.mjs <cacheDir>
```

It publishes `pr-report.html`, which leaves out the raw reviews and the dropped findings. Relay the link it prints. If it fails, relay the reason and continue; the review stands without it. Do not install the extension unless the user agrees.

## 8. Clean up

```
node ${CLAUDE_SKILL_DIR}/scripts/gather.mjs cleanup <cacheDir>
```

Removes the detached worktree if one was created for a PR or remote branch. Always run it, including after a failure in steps 2–7.

## Troubleshooting

- **GPT review skipped: `opencode CLI not found on PATH`.** Install opencode, or set `LITELLM_BASE_URL` (and `LITELLM_API_KEY`) to use the LiteLLM backend.
- **LiteLLM review skipped: `could not reach <host>`.** In a Claude Code cloud session, the environment's network access must allow the LiteLLM host: add it under Allowed domains, or add a network secret for that host, which also allows it.
- **LiteLLM review skipped: HTTP 401.** Set `LITELLM_API_KEY`, or add a network secret for the LiteLLM host with the `Authorization` header and the `Bearer` prefix. With a network secret, leave `LITELLM_API_KEY` unset.
- **LiteLLM review skipped: unknown model.** The LiteLLM backend removes a leading `litellm/` from the model id, so `litellm/azure/gpt-6.2-sol` becomes `azure/gpt-6.2-sol`. Pass `--model` with a model name that the proxy serves.
- **GPT review skipped with an authentication error (opencode).** opencode reads provider keys from `{env:NAME}` placeholders in its config. When such a variable is absent from the environment, `run-opencode.mjs` runs opencode through the user's shell with `~/.zshrc` (or `~/.bashrc`) sourced so the key is inherited. If it is still missing, the export lives somewhere that shell does not source — move it to `~/.zshenv` or export it before starting Claude Code.
- **"could not resolve <branch>"** — the branch is neither local nor on `origin`; pass `origin/<name>` for another remote name, or a PR number.
- **Findings at wrong lines.** Reviewers are told to use the request's gutter numbers; a finding whose line is not part of the diff is carried in the review body instead of being posted inline, never silently dropped.
- **Publishing refused: only files this session is allowed to read can be attached.** The session was started outside the reviewed repository, which is common with worktrees. To fix it for every session, the user adds the folder that holds their repositories and worktrees to `permissions.additionalDirectories` in `~/.claude/settings.json`, as a full path such as `["/Users/you/dev"]`, and starts a new session. This also lets those sessions read and edit files there, so do not change the setting unless the user agrees. To fix it once, open the repository or worktree in its own window; a run there on the same commit reuses the cached review.
- **Pending review already exists.** GitHub allows one pending review per person on a PR, and the REST API cannot add comments to it. Submit or delete it on GitHub, then post again.
- **PR artifact not published.** It needs the GitHub CLI extension: `gh extension install github/gh-pr-artifact`.
- **PR artifact published, but its link opens the PR overview and there is no Artifacts tab.** Pull request artifacts are in public preview. Each person who wants to see the tab enables **Pull Request Artifacts** under **Feature preview** in their GitHub profile menu. `gh pr-artifact list <pr> --commit all` shows what is published.
- **Comparison with the previous run.** The page address and the findings of the last five runs are kept per PR or branch in `<git common dir>/dual-review/`, shared by all worktrees. Delete the target's file there to start fresh.
- **Stale cache.** The cache key includes the head SHA (and base SHA for branch diffs), so new commits get a fresh directory automatically; `--force` reruns the models for the same commit.
