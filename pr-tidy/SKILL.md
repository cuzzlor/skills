---
name: pr-tidy
description: Tidy the prose in a branch's changes, or in any set of files chosen by path or glob. Inventories the Markdown docs, code comments, doc comments, public API schema descriptions (GraphQL SDL, code-first builders, OpenAPI) and user-facing UI text in scope, checks each against the code for accuracy, then rewrites it in plain technical English (short sentences, active voice, one term per concept), removes mannered prose, and strips implementation details from public descriptions. Use before opening a PR, or when asked to "tidy the docs and comments", "remove mannered prose", "review the wording in this branch", "check the schema descriptions", "tidy all the schema.graphql files except X", or "/pr-tidy".
argument-hint: [--base <ref>] [--committed] [--whole-files] [--all] [--report-only] [-- <pathspec>...]
allowed-tools: Bash(node:*), Bash(git diff:*), Bash(git log:*), Bash(git status:*), Bash(git ls-files:*), Read, Edit, Write, Grep, Glob, Agent
---

# pr-tidy

You are the editor of a change that is about to become a pull request. The code is done. Your job is the prose the change added or touched: docs, comments, schema descriptions and UI text. You check each passage against the code, then make it accurate, clear and short, in plain technical English. You remove mannered prose: figurative language, flourish and filler that stand in for a direct statement. Comments and documentation that a reader will trust must be true, and prose that a reader has to decode costs more than it gives.

The script `${CLAUDE_SKILL_DIR}/scripts/gather.mjs` owns the deterministic work: base resolution, the diff, classification of prose lines, a lint for known tells, and the post-edit check. You own judgement: what a passage means, whether the code agrees, what to keep, and how to say it. Run from inside the repository.

Copy this checklist into your working notes and tick each item as you go:

```
[ ] 1 gather      [ ] 2 read references   [ ] 3 accuracy pass   [ ] 4 rewrite pass
[ ] 5 public API  [ ] 6 UI text           [ ] 7 check           [ ] 8 report
```

## 1. Gather

```
node ${CLAUDE_SKILL_DIR}/scripts/gather.mjs $ARGUMENTS
```

When the user gave words instead of options ("the docs folder", "all the schema files"), do not pass them to the script. Translate them into options with the table below.

The script prints a digest: scope, the branch's commits, a table of changed files with prose, and lint hit counts. It also writes `candidates.md` (every prose line with its number, kind and lint hits) and `inventory.json` to the directory it names. Keep the directory path.

Defaults: base is `origin/HEAD`, scope is committed plus staged, unstaged and untracked changes, and only added or changed lines are in scope. `--committed` limits scope to commits. `--whole-files` puts every line of each changed file in scope. `--report-only` means report findings and change nothing. Anything after `--` is a git pathspec that narrows the diff.

`--all` ignores the diff. Every tracked or untracked file that matches the pathspec is in scope, whole. Use it when the user names files rather than a branch. Translate their words into a git pathspec:

| User says | Arguments |
| --- | --- |
| all `schema.graphql` files except those in `api/src/schema` | `--all -- '*schema.graphql' ':!api/src/schema'` |
| the docs folder | `--all -- docs` |
| every Markdown file in the repo | `--all -- '*.md'` |
| the UI's error messages | `--all -- 'ui/src/*.tsx' 'ui/src/locales'` |
| this branch's changes under `api/` only | `-- api` |

Git pathspec rules: `*` also matches `/`, so `'*schema.graphql'` matches at any depth; `:!path` or `:(exclude)path` excludes; a bare directory means everything under it. Paths are relative to the directory you run the script from; `:/` is the repository root. Quote every glob. `--all` refuses to run without a pathspec; `-- .` means the whole repository, so confirm that is what the user wants before passing it.

If the script fails, relay its error and stop. If the digest reports zero prose lines and zero possibly stale passages, say so and stop.

In branch mode, read the commit subjects in the digest. They tell you the intent of the change, which you need to judge whether a comment or doc is still true. In `--all` mode there is no change to judge against; every passage is checked against the current code.

## 2. Read the references

Always read `references/style.md`. Then read the reference for each category the digest lists:

| Kind of prose line in the digest | Reference |
| --- | --- |
| `comment`, `inline comment` | `references/comments.md` |
| `doc` | `references/docs.md` |
| `schema` | `references/schema.md` |
| `ui text`, `ui text?` | `references/ui-text.md` |

Also look for a project style guide (`CLAUDE.md`, `CONTRIBUTING.md`, `docs/style*.md`, a `.vale.ini`, a Markdown formatter config). Where the project documents a convention, it wins over these references.

## 3. Accuracy pass

Work through `candidates.md` file by file, in the order given. Read the file itself around each candidate; the candidate line is a pointer, not the unit of work. The unit of work is the whole comment, description, paragraph or string.

`candidates.md` lists at most 400 prose lines for a file. When the digest marks a file "(truncated)", work through the listed lines, then read the rest of the file from the last listed line and treat its prose the same way. The lint counts in step 7 leave out those lines. If you do not cover them, say so in the report.

For each passage, read the code it describes and answer: is this still true after the change? Check names, defaults, units, failure modes, ordering, nullability and every claim about behaviour. Verify against the code, not against other prose. When a passage is wrong, fix it so it matches the code, or delete it. Record every accuracy fix; the report lists them separately because they change meaning.

When a passage is right and the code is unclear, prefer the structural fix if it is small and local: a better name, a constant, a type. Otherwise keep the comment. Do not widen the change beyond the files in scope.

Then work through the "Possibly stale passages" section at the end of `candidates.md`, if there is one. The diff did not touch these passages, but it changed the code they describe or something they name. Read each one against the new code. Fix it when it is no longer true. When it is still true, leave it exactly as it is: do not rewrite its wording, because that would widen the change. The list is a heuristic, so many entries will still be true, and a stale passage that names nothing specific will not be listed.

## 4. Rewrite pass

Apply `references/style.md` to every passage in scope. For each one, decide in this order:

1. **Delete** when the passage restates the code or signature, narrates the change's history, praises the work, or says something the reader already knows.
2. **Shorten** when it says something useful in too many words or with flourish. Say the literal thing.
3. **Keep** when it records a constraint, a non-obvious trade-off, a contract, or a workaround and its trigger. Prose that says *why* is what comments are for. Do not remove it because it is long; make it plain.

Edit prose only. Do not change identifiers, logic, string keys, schema names, types, nullability or directives. Do not reflow or reformat lines you did not edit. Keep the repository's spelling variant and its comment style (`//` versus `/** */`, wrap width). Keep line-comment wrapping consistent with the surrounding block.

The lint hits in `candidates.md` are hints. A hit means look; it does not mean change. A clean line can still be mannered, and this is the common case: figurative comments contain no listed word. Read every passage in scope, with or without hits.

In branch mode, a neighbouring passage outside the diff may be plainly mannered or wrong. Fix it when it is small and in the same comment block or section. Otherwise note it as a follow-up in the report.

## 5. Public API pass

Apply `references/schema.md` to each `schema` candidate. The reader is an API consumer who cannot see the code, so keep what they need to use the API and remove how it is built. Treat every schema as public unless the project says which schemas are internal.

## 6. UI text pass

Apply `references/ui-text.md` to each `ui text` candidate. `ui text?` is a weak guess: confirm that the string reaches a user before you edit it. Keep placeholders, interpolation tokens and i18n keys exactly as they are.

## 7. Check

```
node ${CLAUDE_SKILL_DIR}/scripts/gather.mjs --check --out <dir>
```

It re-inventories, re-lints, and compares the code in each edited file with the snapshot from step 1, untracked files included. Read each section it prints:

- **Files edited.** Confirm that this list matches what you intended.
- **Code changes.** Code outside comments, descriptions, markup text and strings changed on these lines. Import paths, object keys, i18n keys and schema names count as code. Revert each one unless it is a string literal that you re-wrapped.
- **String edits.** Each edited string, before and after. Confirm that each is prose, not a value that code reads. `[PLACEHOLDERS CHANGED]` marks a string whose interpolation tokens differ; restore them.
- **Not checked for code changes.** Files the check cannot read as code, including all Markdown. Review their diff, including fenced code blocks.
- **Remaining lint hits.** Each is a false positive or unfinished work. Fix the unfinished ones. For the rest, be able to say why in one clause.

Then run the project's cheap checks that cover the files you edited: a Markdown formatter (Prettier, oxfmt, dprint), a schema validator or codegen such as `npm run gql:generate`, a type check. Use the commands the project's `CLAUDE.md` or `package.json` names. Report their result. Do not skip a failing one.

Do not commit. The user reviews the diff and commits.

## 8. Report

Keep the report short. It has these parts, in this order:

1. One sentence: how many files edited, how many passages deleted, shortened or rewritten.
2. **Accuracy fixes.** Each one, as `path:line` and one sentence on what was wrong. Include the possibly stale passages you fixed, and give the number you checked. This is the section the user reads first.
3. **Public API changes.** Each removed implementation detail, as `path:line`. Note any description you could not make consumer-safe without a decision from the user.
4. **Not changed.** Lint hits you judged false positives (one clause each), passages outside scope you left for a follow-up, and anything you could not verify against the code.
5. The check summary: prose lines and lint hits before and after, and the result of any project checks you ran.

In `--report-only` mode, the report replaces the edits: list each proposed change as `path:line`, the current text, and the proposed text.

## Large scopes

When the digest lists more than about fifteen files with prose, which is common in `--all` mode, split the files across `general-purpose` subagents.

First write a short term list, so that agents working apart use the same words: each domain concept that several files name, the one term to use for it, and the repository's spelling variant. Take the terms from the code and the main docs.

A subagent starts with none of this context and does not know where the skill is. Launch them in one message, and put this in each prompt:

- the absolute path of the repository, and a list of files that no other agent has;
- the absolute path of `candidates.md`, with the instruction to read only the sections for its files, including their entries under "Possibly stale passages";
- these paths: `${CLAUDE_SKILL_DIR}/SKILL.md`, to follow steps 3 to 6, `${CLAUDE_SKILL_DIR}/references/style.md`, and the references that its kinds of prose need;
- the term list, and the commit subjects in branch mode;
- in `--report-only` mode, that it must not edit any file;
- what to reply with: counts of passages deleted, shortened and rewritten, accuracy fixes, public API changes, the stale passages it checked, and anything unresolved, each as `path:line`.

Give files that hold only possibly stale passages to an agent too, or check them yourself. Then run step 7 and write the report yourself. Never let two agents edit the same file.

## Troubleshooting

- **"could not determine a base branch"**: the repository has no `origin/HEAD` and `gh` cannot see it. Pass `--base origin/main` or the right ref.
- **"have no common commit"**: usually a shallow clone. Run `git fetch --unshallow`, or pass a different `--base`.
- **A generated file appears in the digest.** The script skips common generated paths. Pass a pathspec that excludes it, for example `-- . ':!src/generated'`, and tell the user.
- **A glob matched nothing.** The shell expanded it, or the pattern needs a leading `*` to match at depth. Quote the glob and re-run; `git ls-files -- '<glob>'` shows what a pathspec selects.
- **Line numbers in `candidates.md` drift after edits.** They are from the last gather. Re-run `--check` to refresh `candidates.md`, or read the file.
- **Test files.** UI-text guesses are suppressed in test files because their strings are fixtures. Comments in test files are still in scope.
