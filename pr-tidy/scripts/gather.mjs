#!/usr/bin/env node
// pr-tidy: inventory the prose in a branch's changes and lint it for mannered-prose tells.
//
//   gather.mjs [--base <ref>] [--committed] [--whole-files] [--out <dir>] [-- <pathspec>...]
//   gather.mjs --all [--out <dir>] -- <pathspec>...
//   gather.mjs --check [--out <dir>]
//
// Writes <out>/inventory.json, <out>/candidates.md and <out>/digest.md, and prints digest.md.
// --check re-runs the inventory and lint, then reports what changed since the first run.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changedDeclarations, codeNames, isHistory, namePattern, staleComments } from "./stale.mjs";
import { codeTokens, tokenize } from "./tokenize.mjs";

const MAX_BUFFER = 256 * 1024 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CANDIDATE_LINES_PER_FILE = 400;
const MAX_NAMES = 400;
const MAX_MENTIONS_PER_NAME = 10;

const HELP = `pr-tidy gather — inventory the prose in this branch's changes.

Usage:
  gather.mjs [options] [-- <pathspec>...]
  gather.mjs --all [options] -- <pathspec>...
  gather.mjs --check [--out <dir>]

Options:
  --base <ref>      compare against this ref (default: origin/HEAD, else the gh default branch, else main)
  --committed       review committed changes only (default: also staged, unstaged and untracked files)
  --whole-files     treat every line of each changed file as in scope, not only added lines
  --all             ignore the branch diff: every tracked or untracked file matching the pathspec is in scope, whole
                    (a pathspec is required; use '-- .' for the whole repository)
  --report-only     recorded in the inventory; tells the skill to report findings instead of editing
  --out <dir>       output directory (default: a per-repo directory under the OS temp dir)
  --check           re-inventory, re-lint, and compare the code in the working tree with the snapshot from the first run
  --json            print inventory.json instead of digest.md

Pathspec: git syntax. '*' also matches '/', so '*schema.graphql' matches at any depth; ':!dir' or ':(exclude)dir'
excludes; paths are relative to the current directory, and ':/' is the repository root; quote globs so the shell does not expand them. Example: --all -- '*schema.graphql' ':!api/src/schema'
`;

function fail(message) {
  console.error(`pr-tidy: ${message}`);
  process.exit(1);
}

function run(cmd, args, { cwd, allowFail = false, input } = {}) {
  try {
    return execFileSync(cmd, args, { cwd, input, encoding: "utf8", maxBuffer: MAX_BUFFER, stdio: ["pipe", "pipe", "pipe"] });
  } catch (error) {
    if (allowFail) return null;
    const stderr = error.stderr ? String(error.stderr).trim() : "";
    fail(`${cmd} ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`);
  }
}

function parseArgs(argv) {
  const opts = { base: null, committed: false, wholeFiles: false, all: false, reportOnly: false, out: null, check: false, json: false, pathspec: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      opts.pathspec = argv.slice(i + 1);
      break;
    }
    switch (arg) {
      case "--help":
      case "-h":
        console.log(HELP);
        process.exit(0);
      case "--base":
        opts.base = argv[++i] ?? fail("--base needs a ref");
        break;
      case "--committed":
        opts.committed = true;
        break;
      case "--whole-files":
        opts.wholeFiles = true;
        break;
      case "--all":
        opts.all = true;
        break;
      case "--report-only":
        opts.reportOnly = true;
        break;
      case "--out":
        opts.out = argv[++i] ?? fail("--out needs a directory");
        break;
      case "--check":
        opts.check = true;
        break;
      case "--json":
        opts.json = true;
        break;
      default:
        fail(`unknown argument ${arg}\n\n${HELP}`);
    }
  }
  if (opts.all && !opts.check && !opts.pathspec.length) fail("--all needs a pathspec after --; use '-- .' for the whole repository");
  return opts;
}

// ---------------------------------------------------------------------------
// Git

function repoRoot() {
  const root = run("git", ["rev-parse", "--show-toplevel"], { allowFail: true });
  if (!root) fail("not inside a git repository");
  return root.trim();
}

function resolveBase(cwd, requested) {
  const resolves = (ref) => run("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd, allowFail: true }) !== null;
  if (requested) return resolves(requested) ? requested : fail(`could not resolve --base ${requested}`);
  const originHead = run("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd, allowFail: true })?.trim();
  if (originHead && resolves(originHead)) return originHead;
  const gh = run("gh", ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"], { cwd, allowFail: true })?.trim();
  const candidates = [...(gh ? [`origin/${gh}`, gh] : []), "origin/main", "main", "origin/master", "master"];
  return candidates.find(resolves) ?? fail("could not determine a base branch; pass --base <ref>");
}

// Selection commands run in the directory the user ran the script from, so that their pathspecs resolve there. Without
// an including pathspec the scope is the whole repository.
function selection(cwd, prefix, pathspec) {
  const excludesOnly = pathspec.every((p) => /^:(?:[!^]|\([^)]*\bexclude\b)/.test(p));
  return { cwd: path.join(cwd, prefix), pathspec: excludesOnly ? [":/", ...pathspec] : pathspec };
}

function treeFiles({ cwd, pathspec }) {
  const out = run("git", ["ls-files", "-z", "--full-name", "--cached", "--others", "--exclude-standard", "--", ...pathspec], { cwd });
  return new Map(out.split("\0").filter(Boolean).map((file) => [file, { status: "tree" }]));
}

function changedFiles({ cwd, pathspec }, mergeBase, committed) {
  const target = committed ? ["HEAD"] : [];
  const out = run("git", ["diff", "--name-status", "-z", "-M", "--no-relative", mergeBase, ...target, "--", ...pathspec], { cwd });
  const files = new Map();
  const fields = out.split("\0");
  for (let i = 0; fields[i]; ) {
    const status = fields[i++][0];
    const from = fields[i++];
    if (status === "R" || status === "C") files.set(fields[i++], { status, from });
    else files.set(from, { status });
  }
  if (!committed) for (const file of untrackedFiles(cwd, pathspec)) files.set(file, { status: "A", untracked: true });
  return files;
}

function untrackedFiles(cwd, pathspec = []) {
  return run("git", ["ls-files", "-z", "--full-name", "--others", "--exclude-standard", "--", ...pathspec], { cwd }).split("\0").filter(Boolean);
}

// The lines (in the new file) that the diff added or changed, and the lines after which it deleted code.
function changedLines(cwd, mergeBase, committed, file, from) {
  const target = committed ? ["HEAD"] : [];
  const out = run("git", ["--literal-pathspecs", "diff", "-U0", "-M", "--no-color", "--no-ext-diff", mergeBase, ...target, "--", ...(from ? [from] : []), file], { cwd, allowFail: true }) ?? "";
  const added = new Set();
  const removedAfter = new Set();
  let deletion = null;
  for (const line of out.split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      const start = Number(m[1]);
      const count = m[2] === undefined ? 1 : Number(m[2]);
      for (let n = start; n < start + count; n++) added.add(n);
      deletion = count === 0 ? start : null;
    } else if (deletion !== null && /^-\s*(?!\/\/|#|\*|\/\*|"""|--)\S/.test(line)) removedAfter.add(deletion);
  }
  return { added, removedAfter };
}

function branchCommits(cwd, mergeBase) {
  const out = run("git", ["log", "--format=%h%x00%s%x00%b%x1e", `${mergeBase}..HEAD`], { cwd, allowFail: true }) ?? "";
  return out
    .split("\x1e")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((record) => {
      const [sha, subject, body] = record.split("\x00");
      return { sha, subject, body: (body ?? "").trim() };
    });
}

// ---------------------------------------------------------------------------
// Classification

const DOC_EXT = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".asciidoc", ".txt"]);
const SCHEMA_EXT = new Set([".graphql", ".gql", ".graphqls", ".proto", ".prisma"]);
// Text files that are configuration or data, not documentation.
const NOT_DOC_PATTERN = /(^|\/)(requirements[^/]*|constraints|robots|CMakeLists|humans|ads|llms[^/]*)\.txt$|(^|\/)LICEN[CS]E[^/]*$/i;
const UI_EXT = new Set([".tsx", ".jsx", ".vue", ".svelte", ".html", ".astro"]);
const CODE_EXT = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte", ".astro",
  ".py", ".rb", ".go", ".rs", ".java", ".kt", ".kts", ".scala", ".cs", ".fs", ".swift", ".m", ".mm",
  ".c", ".h", ".cc", ".cpp", ".hpp", ".php", ".sh", ".bash", ".zsh", ".ps1", ".sql", ".tf", ".hcl",
  ".yaml", ".yml", ".toml", ".ini", ".cfg", ".graphql", ".gql", ".graphqls", ".proto", ".prisma", ".css", ".scss", ".less", ".bicep",
]);
const I18N_PATTERN = /(^|\/)(locales?|i18n|translations?|lang|messages|strings)(\/|\.)|\.(po|pot|resx|strings|xlf|xliff|arb)$|(^|\/)[a-z]{2}(-[A-Z]{2})?\.json$/;
const OPENAPI_PATTERN = /(^|\/)(openapi|swagger|api-?spec)[^/]*\.(ya?ml|json)$/i;
const TEST_PATTERN = /(^|\/)(__tests__|__mocks__|test|tests|spec|fixtures?|e2e|cypress|playwright|storybook|stories)\/|\.(test|spec|stories|e2e|fixture)\.[cm]?[jt]sx?$/;
const SKIP_PATTERN = /(^|\/)(node_modules|dist|build|coverage|\.next|\.turbo|generated|__generated__|__snapshots__)\/|\.(lock|snap|min\.js|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|pdf)$|(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|CHANGELOG\.md)$|\.generated\.|\.d\.ts$/;

// Code-first schema builders and decorators that carry public API descriptions.
const SCHEMA_CODE_SIGNAL = /from\s+["'](graphql|@pothos\/|nexus|type-graphql|@nestjs\/graphql|@graphql-tools|graphql-compose|@apollo\/server|graphql-yoga|@graphql-yoga|grafast|postgraphile)|\bbuilder\.(objectType|queryType|mutationType|inputType|enumType|interfaceType|unionType|queryField|mutationField|objectRef)\(|\b(objectType|inputObjectType|enumType|extendType|makeSchema|mutationField|queryField)\(|new\s+GraphQL(Object|Input|Enum|Interface|Union|Scalar)Type\(|@(ObjectType|InputType|ArgsType|Resolver|Field|Query|Mutation)\(/;
const INLINE_SCHEMA_PATTERN = /\b(description|deprecationReason|deprecated)\s*[:(]\s*["'`]|@Field\(|@ObjectType\(|@InputType\(|@ArgsType\(|\.description\(|summary:\s*["'`]|\/\*\*[^*]*@(summary|description)/;
const GQL_TEMPLATE_PATTERN = /\b(gql|graphql)`|#graphql/;
// Strings likely shown to a user: JSX text, common UI props, thrown user errors, validation messages, notifications.
const UI_PROP_PATTERN = /\b(label|title|placeholder|aria-label|ariaLabel|alt|helperText|description|tooltip|heading|subheading|caption|emptyText|emptyMessage|loadingText|confirmText|cancelText|successMessage|errorMessage|message|text)\s*[=:]\s*["'`{]/;
const UI_CALL_PATTERN = /\b(toast|notify|notification|snackbar|alert|confirm|showMessage|setError|setStatus|t)\s*(\.\w+)?\(\s*["'`]/;
const USER_ERROR_PATTERN = /\bnew\s+(GraphQLError|UserInputError|ForbiddenError|AuthenticationError|ValidationError|BadRequest\w*|NotFound\w*|Conflict\w*|Unprocessable\w*|HttpException|ApiError|UserError|DomainError)\s*\(\s*["'`]|\.(min|max|length|email|url|regex|refine|nonempty|required|invalid_type_error|message)\s*\([^)]*["'`][A-Z]/;
const TITLE_STRING_PATTERN = /["'`]([A-Z][a-z][^"'`]{2,}?(\s[^"'`]+){1,})["'`]/;

function classifyFile(file) {
  const ext = path.extname(file).toLowerCase();
  const base = path.basename(file);
  const categories = new Set();
  if (!NOT_DOC_PATTERN.test(file) && (DOC_EXT.has(ext) || (!ext && /^(README|CONTRIBUTING|CHANGELOG|SECURITY|ARCHITECTURE|DECISIONS?|ADR)/i.test(base)))) categories.add("docs");
  if (SCHEMA_EXT.has(ext) || OPENAPI_PATTERN.test(file) || /schema\.json$/.test(file)) categories.add("schema");
  if (I18N_PATTERN.test(file)) categories.add("ui");
  if (CODE_EXT.has(ext) && !categories.has("docs")) categories.add("code");
  if (UI_EXT.has(ext)) categories.add("ui");
  return { ext, categories };
}

const SUPPRESSED_COMMENT = /^\s*(\/\/|#|\*|\/\*+|<!--)?\s*(eslint|prettier|ts-|@ts-|biome-|noqa|pylint|type:|istanbul|c8|v8|sourceMappingURL|SPDX|Copyright|\(c\)|©|region|endregion|pragma|TODO\(|FIXME\()/i;

function isI18nResource(file) {
  return I18N_PATTERN.test(file) && /\.(json|ya?ml|po|pot|resx|strings|xlf|xliff|arb)$/.test(file);
}

function tokenizeFile(file, content) {
  return tokenize(content, path.extname(file).toLowerCase(), { allValues: isI18nResource(file) });
}

// Extract prose-bearing lines from a file's content. Returns [{ line, kind, text, prose }], where `text` is the whole
// line and `prose` is the part of it that the lint reads.
function extractCandidates(file, content, inScope, { categories }) {
  const lines = content.split("\n");
  const found = categories.has("docs") ? docCandidates(lines) : sourceCandidates(file, content, lines, categories);
  const out = [];
  for (const { line, kind, prose } of found) {
    if (!inScope(line)) continue;
    if (!/\p{L}{2,}/u.test(prose)) continue; // no words
    if (kind !== "doc" && SUPPRESSED_COMMENT.test(prose)) continue;
    const text = lines[line - 1];
    out.push({ line, kind, text: text.length > 400 ? `${text.slice(0, 400)}…` : text, prose });
  }
  return out;
}

function docCandidates(lines) {
  const out = [];
  let inFrontMatter = false;
  let inFence = false;
  lines.forEach((text, i) => {
    const trimmed = text.trim();
    if (i === 0 && trimmed === "---") { inFrontMatter = true; return; }
    if (inFrontMatter) { if (trimmed === "---") inFrontMatter = false; return; }
    if (/^(```|~~~)/.test(trimmed)) { inFence = !inFence; return; }
    if (inFence || !trimmed) return;
    if (/^\|[\s:-|]+\|$/.test(trimmed)) return; // table separator
    if (/^<!--.*-->$/.test(trimmed)) return;
    out.push({ line: i + 1, kind: "doc", prose: text });
  });
  return out;
}

function sourceCandidates(file, content, lines, categories) {
  const spans = tokenizeFile(file, content);
  if (!spans) return [];
  const i18n = isI18nResource(file);
  const schemaFile = categories.has("schema");
  const schemaCode = !schemaFile && SCHEMA_CODE_SIGNAL.test(content);
  const ui = categories.has("ui") && !TEST_PATTERN.test(file);
  const isTest = TEST_PATTERN.test(file);

  const starts = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === "\n") starts.push(i + 1);
  // For each line, the prose of each kind, and the line with comments blanked out for the pattern-based guesses.
  const byLine = lines.map(() => ({ kinds: new Map(), strings: [] }));
  const visible = [...lines];
  let line = 0;
  for (const span of spans) {
    while (line + 1 < starts.length && starts[line + 1] <= span.start) line++;
    const inline = span.type === "comment" && lines[line].slice(0, span.start - starts[line]).trim() !== "";
    for (let n = line; n < lines.length && starts[n] < span.end; n++) {
      const from = Math.max(0, span.start - starts[n]);
      const to = Math.min(lines[n].length, span.end - starts[n]);
      let kind = null;
      if (span.type === "comment") kind = inline ? "comment-inline" : "comment";
      else if (span.type === "doc") kind = path.extname(file) === ".py" ? "comment" : "schema-description";
      else if (span.lang === "graphql" || (schemaFile && !i18n)) kind = span.prose ? "schema-description" : null;
      else if (i18n && (span.keyed || span.type === "text")) kind = "ui-text";
      else if (span.type === "text" && !isTest) kind = "ui-text";
      const entry = byLine[n];
      if (span.type === "string") entry.strings.push(lines[n].slice(from, to).replace(/^["'`]+|["'`]+$/g, ""));
      if (kind) entry.kinds.set(kind, [entry.kinds.get(kind), lines[n].slice(from, to)].filter(Boolean).join(" "));
      if (span.type === "comment" || span.type === "doc") visible[n] = visible[n].slice(0, from) + " ".repeat(Math.max(0, to - from)) + visible[n].slice(to);
    }
  }

  const out = [];
  byLine.forEach(({ kinds, strings }, i) => {
    const text = visible[i];
    // The pattern-based guesses read the whole line, but the prose is only in its strings. Class names and other
    // single lower-case words are left out when the line has a string that looks like text.
    const sentences = strings.filter((s) => /^[A-Z]|\s/.test(s.trim()));
    const guessed = (sentences.length ? sentences : strings).join(" ");
    if (strings.length && !schemaFile && !i18n) {
      if (schemaCode && INLINE_SCHEMA_PATTERN.test(text)) kinds.set("schema-description", guessed);
      else if (!isTest && !kinds.has("ui-text")) {
        if ((ui && UI_PROP_PATTERN.test(text)) || USER_ERROR_PATTERN.test(text) || UI_CALL_PATTERN.test(text)) kinds.set("ui-text", guessed);
        else if (ui && TITLE_STRING_PATTERN.test(text) && !/^\s*(import|export|from|require|console\.|log)/.test(text)) kinds.set("ui-text?", guessed);
      }
    }
    for (const [kind, prose] of kinds) out.push({ line: i + 1, kind, prose });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Lint: mannered-prose tells and leak indicators. Every pattern is a hint for a human-quality judgement,
// never a verdict; the SKILL and references decide what to do with a hit.

const TELLS = [
  // Vocabulary: filler, self-praise, hedges, and formal words with a plain equivalent.
  ["filler", /\b(in order to|for the purpose of|it is (important|worth) (to )?not(e|ing)|note that|please note|it should be noted|needless to say|as (you can|we) (can )?see|basically|essentially|actually|simply|just|easily|of course|obviously|clearly|(?<!the )very|really|quite|somewhat|fairly|a (little|bit|number of|variety of|range of)|the fact that|at this point in time|in the event that|in terms of|with regard to|with respect to|due to the fact|on the other hand|going forward|at the end of the day|when it comes to|first and foremost)\b/i],
  ["self-praise", /\b(robust|seamless(ly)?|elegant(ly)?|comprehensive(ly)?|powerful|cutting[- ]edge|state[- ]of[- ]the[- ]art|best[- ]in[- ]class|world[- ]class|intuitive|effortless(ly)?|beautiful(ly)?|cleanly|clean (and|code|design|interface|api|solution|abstraction|architecture|separation)|gracefully|nicely|neatly|perfectly|blazing(ly)?[- ]fast|lightning[- ]fast|highly|truly|incredibly|extremely|delightful|clever|sophisticated|efficiently|first-class)\b/i],
  ["ai-vocabulary", /\b(delve|delves|delving|leverage[sd]?|leveraging|utili[sz]e[sd]?|utili[sz]ing|utili[sz]ation|facilitate[sd]?|streamline[sd]?|streamlining|empower(s|ed|ing)?|harness(es|ed|ing)? (the|its|their|our|your) (full )?(power|potential|capabilit\w+)|unlock(s|ed|ing)? (the |its |their |new |your )?(full )?(power|potential|value|insights|possibilities)|elevate[sd]?|enhance[sd]?|enhancing|foster(s|ed|ing)?|underpin(s|ned|ning)?|pivotal|crucial|vital|paramount|holistic|synerg(y|ies|istic)|tapestry|landscape|realm of|journey|navigat(e|es|ing) (the )?(complex\w*|challenges|landscape|world|intricacies)|orchestrate[sd]?|encompass(es|ed|ing)?|multifaceted|nuanced|meticulous(ly)?|intricate|myriad|plethora|bespoke|ecosystem|paradigm|game[- ]changer|cornerstone|bedrock|testament|beacon|dive (deep|into)|deep[- ]dive|at its core|in essence|in today's|ever-evolving|it's worth|worth noting|importantly|notably|interestingly|crucially|significantly|arguably|ultimately|undoubtedly|remember that|keep in mind|bear in mind|think of (it|this) as|acts? as a|serves? as a|plays? a (key|crucial|vital|central|critical) role|is (key|central|critical|essential) to)\b/i],
  ["hedge", /\b(may want to|might want to|(?<!what )you may(?! not)|you might|could potentially|potentially|arguably|generally speaking|in most cases|typically|it is (likely|possible) that|should (generally|typically|usually)|tends? to|(?<!\b(what|which|this|that|the|a|each|any|every|same|one|some|another|new|other) )(kind|sort) of|more or less|somewhat|perhaps|maybe|seems? to|appears? to|hopefully|ideally)\b/i],
  ["narration", /\b(this (function|method|class|module|file|component|hook|type|interface|helper|utility|script|section|document|page|guide) (is|will|does|provides|contains|describes|handles|implements|defines|represents|exposes|is responsible)|is responsible for|is used to|is designed to|is intended to|is meant to|allows? (you|us|the user|users|callers?) to|enables? (you|us|the user|users) to|helps? (you|us|to)|lets? (you|us)|makes? it (possible|easy|easier|simple) to|provides? (a|the) (ability|way|means) to|in this (section|document|file|guide|module),?|the following (section|code|function|snippet)|as (mentioned|described|noted|discussed|shown) (above|below|earlier|previously)|see (above|below))\b/i],
  ["change-narration", /\b(updated to|changed to|refactored|now (uses|returns|supports|handles|accepts|takes|calls|checks)|no longer(?! than)|previously|(?<!\b(is|are|be|was|were|been|being|can|get) |\()used to|was (moved|renamed|changed|updated|added|removed)|has been (moved|renamed|changed|updated|added|removed|refactored)|new(ly)? (added|implementation)|added (support for|to support)|to (address|fix) (the )?(issue|bug|feedback|review|comment)|per (the )?(review|feedback|discussion)|as (requested|discussed|per))\b/i],
  ["restating-code", /^\s*(\/\/|#|\*|\/\*+|<!--)?\s*(increment|decrement|set|get|return|returns|check|checks|call|calls|create|creates|initiali[sz]e|loop (over|through)|iterate (over|through)|import|define|declare|assign|log|print|throw|catch|if|else|otherwise|handle) (the |a |an )?[\w.]+( (to|from|of|by|for) [\w.]+)?\.?\s*(-->|\*\/)?\s*$/i],
  ["second-person-marketing", /\b(you'll (love|find|see|notice|appreciate)|we (are|'re) (excited|proud|happy|pleased|thrilled)|feel free to|don't hesitate|happy (coding|hacking)|enjoy!|good luck|have fun|welcome to|thank you for|thanks for)\b/i],
  ["antithesis", /\b(not (just|only|merely|simply) .{2,60}?,? but (also )?|isn't (just|only|about) .{2,40} — it's|rather than (just|simply|merely)|is more than (just )?a|goes beyond|beyond (just|simply|merely))/i],
  ["rhetorical-question", /^\s*(\/\/|#|\*|<!--)?\s*(why|what|how|when|where|who|so what|ever wonder|wondering|want to|need to|looking for)\b[^?]{2,80}\?\s*$/i],
  ["rule-of-three", /\b(\w+(ly|ive|ful|able|ible|ous|al|ent|ant|ic|less)), (\w+(ly|ive|ful|able|ible|ous|al|ent|ant|ic|less)),? (and|or) \w+\b/i],
  ["em-dash", /\s—\s|—|\s–\s|(?<!\b(?:npm|npx|pnpm|yarn|node|git|docker|cargo)\b.*)(?<=\w)\s--\s(?=\w)/],
  ["exclamation", /[A-Za-z)]!(?!=)/],
  ["please", /\bplease\b/i],
  ["ensure", /\bensur(e|es|ed|ing)\b/i],
  ["allow-enable", /\b(allow|allows|allowing|enable|enables|enabling)\b(?!-)/i],
  ["etc", /\b(etc\.?|and so on|(?<!more )and more(?=\s*([.,;:)!]|$))|among others|and the like)\b/i],
  ["gerund-heading", /^\s*#{1,6}\s+(?!(?:reasoning|pricing|billing|logging|caching|testing|monitoring|troubleshooting|onboarding|contributing|licensing|routing|streaming|training|engineering|versioning|networking|scheduling|warning|finding|setting|meeting|string|thing|nothing|everything|remaining|existing|missing|supporting|underlying|following|during)\b)\w+ing\b/i],
  ["long-sentence", /(?:^|[.!?]\s+)(?:[`\w[\]()/-]+[^\w.!?`\[\]()/-]+){28,}[`\w[\]()/-]+[.!?]/],
  ["bold-lead-in", /^\s*[-*]\s+\*\*[^*]+\*\*[:\s]/],
  ["parenthetical", /\((e\.g\.|i\.e\.)/i],
  // Leak indicators: words that usually mean an implementation detail is in a public description.
  ["leak", /\b(database|db|table|column|row|(database|unique|composite|search|vector) index|cache[sd]?|caching|redis|postgres(ql)?|sql|typeorm|prisma|migration|resolver|loader|dataloader|service|repository|entity|entities|queue|job|worker|cron|bullmq|kafka|lambda|internal(ly)?|legacy|deprecated in favou?r|ticket|jira|PR|pull request|issue #|refactor|hack|workaround|for now|temporary|temporarily|in the future|eventually|TODO|FIXME|the UI|the frontend|the client|the backend|the server|on the server|server[- ]side|client[- ]side|under the hood|behind the scenes|we|our|us|the team|staff)\b/i],
  ["tech-leak", /\b(database|db|sql|postgres(ql)?|redis|resolver|graphql|api|endpoint|server|backend|frontend|cache|queue|worker|cron|migration|typeorm|prisma|lambda|entity|dataloader|token|jwt|payload|status code|[45]\d\d|timeout|null|undefined|NaN|exception|stack trace|stacktrace|error code|internal)\b/i],
  ["ui-blame", /\b(you (entered|provided|forgot|failed|must|need to|didn't|did not)|invalid|illegal|forbidden|mandatory|fatal|oops|whoops|uh-oh|sorry|something went wrong|an error (has )?occurred|unexpected error|unknown error|failed to|error:)\b/i],
];

// Which tells apply to which candidate kinds.
const KIND_TELLS = {
  "doc": new Set(["filler", "self-praise", "ai-vocabulary", "hedge", "narration", "change-narration", "second-person-marketing", "antithesis", "rhetorical-question", "rule-of-three", "em-dash", "exclamation", "please", "ensure", "allow-enable", "etc", "gerund-heading", "long-sentence", "bold-lead-in", "parenthetical"]),
  "comment": new Set(["filler", "self-praise", "ai-vocabulary", "hedge", "narration", "change-narration", "restating-code", "antithesis", "rhetorical-question", "rule-of-three", "em-dash", "exclamation", "please", "ensure", "allow-enable", "etc", "long-sentence"]),
  "comment-inline": new Set(["filler", "self-praise", "ai-vocabulary", "hedge", "narration", "change-narration", "restating-code", "em-dash", "please", "ensure", "etc"]),
  "schema-description": new Set(["filler", "self-praise", "ai-vocabulary", "hedge", "narration", "change-narration", "antithesis", "rule-of-three", "em-dash", "exclamation", "please", "ensure", "allow-enable", "etc", "long-sentence", "parenthetical", "leak"]),
  "ui-text": new Set(["filler", "self-praise", "ai-vocabulary", "hedge", "exclamation", "please", "etc", "tech-leak", "ui-blame", "em-dash"]),
  "ui-text?": new Set(["filler", "self-praise", "exclamation", "please", "tech-leak", "ui-blame"]),
};

// The text a tell applies to: without the delimiters of a description or string, and with code spans, link targets and
// quoted text replaced, because a quoted word is mentioned rather than used.
function lintText({ kind, prose }) {
  const text = prose.trim().replace(/^(?:"""|'''|["'`])|(?:"""|'''|["'`])$/g, "").replace(/(`+)[^`].*?\1/g, "CODE").replace(/\]\([^)]*\)/g, "]");
  return kind.startsWith("ui-text") ? text : text.replace(/"[^"]{1,120}"|“[^”]{1,120}”|(?<![\w)])'[^']{1,120}'(?!\w)/g, "QUOTE");
}

function lintCandidate(candidate) {
  const applicable = KIND_TELLS[candidate.kind] ?? new Set();
  const hits = [];
  const text = lintText(candidate);
  for (const [name, pattern] of TELLS) {
    if (!applicable.has(name)) continue;
    const m = pattern.exec(text);
    if (m) hits.push({ tell: name, match: m[0].length > 60 ? `${m[0].slice(0, 60)}…` : m[0] });
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Inventory

function outDir(cwd, requested) {
  if (requested) return path.resolve(requested);
  const key = createHash("sha1").update(cwd).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), "pr-tidy", `${path.basename(cwd)}-${key}`);
}

function readWorkingFile(cwd, file, committed) {
  if (committed) return run("git", ["show", `HEAD:${file}`], { cwd, allowFail: true });
  const abs = path.join(cwd, file);
  if (!fs.existsSync(abs)) return null;
  const stat = fs.statSync(abs);
  if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) return null; // binary
  return buf.toString("utf8");
}

function buildInventory(cwd, opts, previous) {
  const all = opts.all || previous?.all || false;
  const head = run("git", ["rev-parse", "HEAD"], { cwd }).trim();
  const base = previous ? previous.base : all ? null : resolveBase(cwd, opts.base);
  const mergeBase = previous ? previous.mergeBase : all ? null
    : run("git", ["merge-base", base, "HEAD"], { cwd, allowFail: true })?.trim()
      || fail(`${base} and HEAD have no common commit; in a shallow clone, run git fetch --unshallow`);
  const branch = run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd }).trim();
  // Edits land in the working tree, so the second inventory reads it even when the first read HEAD.
  const committed = !previous && opts.committed;
  const wholeFiles = all || opts.wholeFiles || previous?.wholeFiles || false;
  const pathspec = opts.pathspec.length ? opts.pathspec : previous?.pathspec ?? [];
  const prefix = previous ? previous.prefix : run("git", ["rev-parse", "--show-prefix"]).trim();
  const scope = selection(cwd, prefix, pathspec);

  const files = [];
  let skipped = 0;
  const selected = all ? treeFiles(scope) : changedFiles(scope, mergeBase, committed);
  const known = previous?.committed ? new Set(previous.files.map((f) => f.file)) : null;
  for (const [file, meta] of selected) {
    if (known && !known.has(file)) continue;
    if (meta.status === "D") continue;
    if (SKIP_PATTERN.test(file)) { skipped++; continue; }
    const classification = classifyFile(file);
    const content = readWorkingFile(cwd, file, committed && !all);
    if (content === null) { skipped++; continue; }
    const added = meta.untracked || wholeFiles ? null : changedLines(cwd, mergeBase, committed, file, meta.from).added;
    const inScope = added ? (n) => added.has(n) : () => true;
    let candidates = extractCandidates(file, content, inScope, classification);
    let truncated = false;
    if (candidates.length > MAX_CANDIDATE_LINES_PER_FILE) { candidates = candidates.slice(0, MAX_CANDIDATE_LINES_PER_FILE); truncated = true; }
    for (const c of candidates) c.hits = lintCandidate(c);
    const kinds = {};
    for (const c of candidates) kinds[c.kind] = (kinds[c.kind] ?? 0) + 1;
    files.push({
      file,
      status: meta.status,
      untracked: Boolean(meta.untracked),
      categories: [...classification.categories],
      addedLines: added ? added.size : content.split("\n").length,
      kinds,
      hitCount: candidates.reduce((n, c) => n + c.hits.length, 0),
      truncated,
      candidates,
    });
  }
  files.sort((a, b) => b.hitCount - a.hitCount || b.candidates.length - a.candidates.length || a.file.localeCompare(b.file));

  return {
    repo: cwd,
    branch,
    head,
    base,
    mergeBase,
    committed,
    all,
    wholeFiles,
    reportOnly: opts.reportOnly,
    pathspec,
    prefix,
    generatedAt: new Date().toISOString(),
    commits: all ? [] : branchCommits(cwd, mergeBase),
    files,
    skipped,
    stale: previous ? previous.stale ?? [] : all ? [] : findStale(cwd, { mergeBase, committed, wholeFiles, selected, files, scope }),
  };
}

// Prose outside the diff that the diff may have made untrue. See stale.mjs.
function findStale(cwd, { mergeBase, committed, wholeFiles, selected, files, scope }) {
  const stale = [];
  const oldNames = new Set();
  const newNames = new Set();
  const changedNames = new Set();
  const goneFiles = new Map(); // base name to old path
  for (const [file, meta] of selected) {
    if (SKIP_PATTERN.test(file)) continue;
    const ext = path.extname(file).toLowerCase();
    const oldPath = meta.from ?? file;
    if (meta.status === "D" || (meta.status === "R" && path.basename(oldPath) !== path.basename(file))) goneFiles.set(path.basename(oldPath), oldPath);
    if (classifyFile(file).categories.has("docs") || isI18nResource(file) || TEST_PATTERN.test(file)) continue;
    const before = meta.status === "A" ? null : run("git", ["show", `${mergeBase}:${oldPath}`], { cwd, allowFail: true });
    const oldSpans = before && before.length <= MAX_FILE_BYTES && tokenizeFile(oldPath, before);
    if (oldSpans) for (const name of codeNames(before, oldSpans, path.extname(oldPath).toLowerCase())) oldNames.add(name);
    const source = meta.status === "D" ? null : readWorkingFile(cwd, file, committed);
    const spans = source && tokenizeFile(file, source);
    if (!spans) continue;
    for (const name of codeNames(source, spans, ext)) newNames.add(name);
    if (meta.status === "A") continue;
    const version = { source, spans, ext, ...changedLines(cwd, mergeBase, committed, file, meta.from) };
    for (const name of changedDeclarations(version)) changedNames.add(name);
    if (!wholeFiles) for (const s of staleComments(version)) stale.push({ file, ...s });
  }

  const removed = [...oldNames].filter((n) => !newNames.has(n));
  const changed = [...changedNames].filter((n) => oldNames.has(n));
  const names = new Set([...goneFiles.keys(), ...removed, ...changed].slice(0, MAX_NAMES));
  if (!names.size) return stale;

  // Read every file that contains one of the names. A name still used in code somewhere was not removed.
  const grep = run("git", ["grep", "-l", "-z", "-I", "-F", ...(committed ? [] : ["--untracked"]), "-f", "-", ...(committed ? ["HEAD"] : []), "--"], { cwd, input: [...names].join("\n") + "\n", allowFail: true }) ?? "";
  const pattern = namePattern(names);
  const inUse = new Set();
  const mentions = [];
  const reviewed = new Map(files.map((f) => [f.file, new Set(f.candidates.map((c) => c.line))]));
  const present = treeFiles({ cwd, pathspec: [":/"] });
  const wanted = treeFiles(scope);
  for (const file of present.keys()) if (goneFiles.has(path.basename(file)) && fs.existsSync(path.join(cwd, file))) inUse.add(path.basename(file));
  for (const entry of grep.split("\0").filter(Boolean)) {
    const file = committed ? entry.replace(/^HEAD:/, "") : entry;
    if (SKIP_PATTERN.test(file)) continue;
    const source = readWorkingFile(cwd, file, committed);
    if (source === null) continue;
    const isDoc = classifyFile(file).categories.has("docs");
    const spans = isDoc ? null : tokenizeFile(file, source);
    const lines = source.split("\n");
    let line = 1;
    let at = 0;
    let next = 0;
    for (const m of source.matchAll(pattern)) {
      for (; at < m.index; at++) if (source[at] === "\n") line++;
      while (spans && next < spans.length && spans[next].end <= m.index) next++;
      const span = spans && spans[next]?.start <= m.index ? spans[next] : null;
      const prose = isDoc || span?.type === "comment" || span?.type === "doc";
      if (!prose) { if (!goneFiles.has(m[0])) inUse.add(m[0]); continue; }
      if (!isHistory(file) && wanted.has(file) && !reviewed.get(file)?.has(line)) mentions.push({ file, line, isDoc, name: m[0], text: lines[line - 1].trim() });
    }
  }

  const seen = new Map();
  const perName = {};
  const isRemoved = new Set(removed.filter((n) => !inUse.has(n)));
  for (const { file, line, isDoc, name, text } of mentions) {
    let reason;
    if (goneFiles.has(name)) {
      if (inUse.has(name)) continue;
      reason = `names \`${name}\`, which was deleted or renamed`;
    } else if (isRemoved.has(name)) reason = `names \`${name}\`, which is no longer in the code`;
    else if (changedNames.has(name) && isDoc) reason = `names \`${name}\`, which changed`;
    else continue;
    const key = `${file}:${line}`;
    if (seen.has(key)) { if (!seen.get(key).reason.includes(`\`${name}\``)) seen.get(key).reason += `; ${reason}`; continue; }
    perName[name] = (perName[name] ?? 0) + 1;
    if (perName[name] > MAX_MENTIONS_PER_NAME) continue;
    const entry = { file, line, endLine: line, text, reason };
    seen.set(key, entry);
    stale.push(entry);
  }
  for (const [name, n] of Object.entries(perName)) {
    if (n > MAX_MENTIONS_PER_NAME) stale.push({ file: null, name, more: n - MAX_MENTIONS_PER_NAME });
  }
  return stale;
}

// Records the state before any edit: HEAD, plus a blob for each file that differs from it or is untracked. The blobs go
// into the object database without a ref, so git removes them later.
function snapshot(cwd) {
  const head = run("git", ["rev-parse", "HEAD"], { cwd }).trim();
  const blobs = {};
  const present = [];
  for (const file of [...differingFiles(cwd, head), ...untrackedFiles(cwd)]) {
    const stat = fs.statSync(path.join(cwd, file), { throwIfNoEntry: false });
    if (stat?.isFile() && stat.size <= MAX_FILE_BYTES) present.push(file);
    else blobs[file] = null;
  }
  if (present.length) {
    const shas = run("git", ["hash-object", "-w", "--no-filters", "--stdin-paths"], { cwd, input: present.join("\n") + "\n" }).trim().split("\n");
    present.forEach((file, i) => { blobs[file] = shas[i]; });
  }
  return { head, blobs };
}

function differingFiles(cwd, ref) {
  return run("git", ["diff", "--name-only", "--no-renames", "-z", ref, "--"], { cwd }).split("\0").filter(Boolean);
}

function snapshotContent(cwd, snap, file) {
  if (file in snap.blobs) return snap.blobs[file] && run("git", ["cat-file", "blob", snap.blobs[file]], { cwd, allowFail: true });
  return run("git", ["show", `${snap.head}:${file}`], { cwd, allowFail: true });
}

// ---------------------------------------------------------------------------
// Rendering

const KIND_LABEL = { "doc": "doc", "comment": "comment", "comment-inline": "inline comment", "schema-description": "schema", "ui-text": "ui text", "ui-text?": "ui text?" };

function summariseKinds(kinds) {
  return Object.entries(kinds).map(([k, n]) => `${n} ${KIND_LABEL[k] ?? k}`).join(", ") || "—";
}

function renderDigest(inv, dir) {
  const totalCandidates = inv.files.reduce((n, f) => n + f.candidates.length, 0);
  const totalHits = inv.files.reduce((n, f) => n + f.hitCount, 0);
  const tellCounts = {};
  const kindTotals = {};
  for (const f of inv.files) for (const c of f.candidates) {
    kindTotals[c.kind] = (kindTotals[c.kind] ?? 0) + 1;
    for (const h of c.hits) tellCounts[h.tell] = (tellCounts[h.tell] ?? 0) + 1;
  }
  const categories = new Set(inv.files.filter((f) => f.candidates.length).flatMap((f) => f.categories));
  const lines = [];
  lines.push(`# pr-tidy inventory`);
  lines.push("");
  lines.push(`- Repo: \`${inv.repo}\``);
  lines.push(`- Branch: \`${inv.branch}\` at \`${inv.head.slice(0, 10)}\`${inv.all ? " (the diff is ignored in --all mode)" : `; base \`${inv.base}\` (merge-base \`${inv.mergeBase.slice(0, 10)}\`)`}`);
  lines.push(`- Mode: ${inv.reportOnly ? "report only (no edits)" : "edit"}`);
  lines.push(inv.all
    ? `- Scope: whole tree, every line of each file matching pathspec ${inv.pathspec.join(" ")}`
    : `- Scope: ${inv.committed ? "committed changes only" : "committed + staged + unstaged + untracked"}${inv.wholeFiles ? "; whole files" : "; added/changed lines only"}${inv.pathspec.length ? `; pathspec ${inv.pathspec.join(" ")}` : ""}`);
  lines.push(`- Files: ${inv.files.length} reviewed, ${inv.files.filter((f) => f.candidates.length).length} with prose, ${inv.skipped} skipped (generated, binary, lockfiles)`);
  lines.push(`- Prose lines: ${totalCandidates} (${summariseKinds(kindTotals)}); lint hits: ${totalHits}`);
  const stale = inv.stale.filter((s) => s.file);
  if (!inv.all) lines.push(`- Possibly stale passages outside the diff: ${stale.length}${stale.length ? ` in ${new Set(stale.map((s) => s.file)).size} files` : ""}`);
  lines.push(`- Categories present: ${[...categories].sort().join(", ") || "none"}`);
  lines.push(`- Detail: \`${path.join(dir, "candidates.md")}\` (prose lines with numbers and hits), \`${path.join(dir, "inventory.json")}\``);
  lines.push("");
  if (inv.commits.length) {
    lines.push(`## Commits on the branch (${inv.commits.length})`);
    lines.push("");
    for (const c of inv.commits.slice(0, 30)) lines.push(`- \`${c.sha}\` ${c.subject}`);
    if (inv.commits.length > 30) lines.push(`- … ${inv.commits.length - 30} more`);
    lines.push("");
  }
  lines.push(`## Files with prose`);
  lines.push("");
  lines.push(`| File | Status | Categories | Prose lines | Lint hits |`);
  lines.push(`| --- | --- | --- | --- | --- |`);
  for (const f of inv.files) {
    if (!f.candidates.length) continue;
    lines.push(`| \`${f.file}\` | ${f.status}${f.untracked ? " (untracked)" : ""} | ${f.categories.join(", ")} | ${summariseKinds(f.kinds)}${f.truncated ? " (truncated)" : ""} | ${f.hitCount} |`);
  }
  const noProse = inv.files.filter((f) => !f.candidates.length);
  if (noProse.length) {
    lines.push("");
    lines.push(`Changed files with no prose detected (${noProse.length}): ${noProse.map((f) => `\`${f.file}\``).join(", ")}`);
  }
  if (totalHits) {
    lines.push("");
    lines.push(`## Lint hits by tell`);
    lines.push("");
    for (const [tell, n] of Object.entries(tellCounts).sort((a, b) => b[1] - a[1])) lines.push(`- ${tell}: ${n}`);
  }
  return lines.join("\n") + "\n";
}

function renderCandidates(inv) {
  const lines = [`# pr-tidy prose candidates`, "", `Line numbers refer to the current file. \`kind\` says how the line was detected; \`ui text?\` is a weak guess. Tells are hints, not verdicts.`, ""];
  for (const f of inv.files) {
    if (!f.candidates.length) continue;
    lines.push(`## ${f.file}`);
    lines.push("");
    lines.push(`categories: ${f.categories.join(", ")}; ${summariseKinds(f.kinds)}; ${f.hitCount} hits${f.truncated ? `; truncated to ${MAX_CANDIDATE_LINES_PER_FILE} lines` : ""}`);
    lines.push("");
    for (const c of f.candidates) {
      const hits = c.hits.length ? `  ⟵ ${c.hits.map((h) => `${h.tell}: "${h.match}"`).join("; ")}` : "";
      lines.push(`${String(c.line).padStart(5)} [${KIND_LABEL[c.kind] ?? c.kind}] ${c.text}${hits}`);
    }
    lines.push("");
  }
  if (inv.stale.length) {
    lines.push("# Possibly stale passages", "", "The diff did not touch these. Check each for accuracy only, and leave it alone when it is still true.", "");
    let file = null;
    const entries = inv.stale.filter((s) => s.file).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    for (const s of entries) {
      if (s.file !== file) { lines.push(`${file ? "\n" : ""}## ${s.file}`, ""); file = s.file; }
      lines.push(`${String(s.line).padStart(5)} ${clip(s.text, 300)}  ⟵ ${s.reason}`);
    }
    for (const s of inv.stale.filter((e) => !e.file)) lines.push("", `… ${s.more} more lines name \`${s.name}\`; search for it.`);
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Check mode

const PLACEHOLDER = /\{\{?\s*[\w.]+\s*(?=[,}])|%(?:\(\w+\))?[sdif@]|\$\w+/g;
const clip = (t, max = 150) => (t.length > max ? `${t.slice(0, max)}…` : t);

// Files whose content differs from the snapshot, with both versions. `null` means the file does not exist.
function editedFiles(cwd, snap) {
  const names = new Set([...differingFiles(cwd, snap.head), ...untrackedFiles(cwd), ...Object.keys(snap.blobs)]);
  const edited = [];
  for (const file of [...names].sort()) {
    if (snap.blobs[file] === null && fs.existsSync(path.join(cwd, file))) continue; // too large, or not a regular file
    const before = snapshotContent(cwd, snap, file)?.replace(/\r\n/g, "\n") ?? null;
    const after = readWorkingFile(cwd, file, false)?.replace(/\r\n/g, "\n") ?? null;
    if (before !== after) edited.push({ file, before, after });
  }
  return edited;
}

// Hunks between two lists of single-line values, as [startA, countA, startB, countB] with zero-based starts.
function diffLists(dir, a, b) {
  const paths = ["before", "after"].map((name) => path.join(dir, `check.${name}.tmp`));
  fs.writeFileSync(paths[0], a.map((t) => `${t}\n`).join(""));
  fs.writeFileSync(paths[1], b.map((t) => `${t}\n`).join(""));
  const result = spawnSync("git", ["diff", "--no-index", "--text", "-U0", "--no-color", "--no-ext-diff", "--", ...paths], { encoding: "utf8", maxBuffer: MAX_BUFFER });
  for (const p of paths) fs.rmSync(p, { force: true });
  if (result.status !== 0 && result.status !== 1) fail(`git diff --no-index failed: ${result.stderr || result.error}`);
  const hunks = [];
  for (const m of result.stdout.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const [countA, countB] = [Number(m[2] ?? 1), Number(m[4] ?? 1)];
    hunks.push([Number(m[1]) - (countA ? 1 : 0), countA, Number(m[3]) - (countB ? 1 : 0), countB]);
  }
  return hunks;
}

// Compares two versions of a file. Returns null when the file type has no tokenizer.
function compareCode(dir, { file, before, after }) {
  const ext = path.extname(file).toLowerCase();
  const versions = [before, after].map((source) => {
    const spans = tokenizeFile(file, source);
    return spans && { source, lines: source.split("\n"), spans, tokens: codeTokens(source, spans, ext) };
  });
  if (!versions[0]) return null;

  const code = [];
  const same = versions[0].tokens.length === versions[1].tokens.length && versions[0].tokens.every((t, i) => t.token === versions[1].tokens[i].token);
  if (!same) {
    for (const [startA, countA, startB, countB] of diffLists(dir, ...versions.map((v) => v.tokens.map((t) => t.token)))) {
      for (const [sign, version, start, count] of [["-", versions[0], startA, countA], ["+", versions[1], startB, countB]]) {
        for (const n of new Set(version.tokens.slice(start, start + count).map((t) => t.line))) {
          const entry = `${sign} ${file}:${n}: ${clip(version.lines[n - 1].trim())}`;
          if (!code.includes(entry)) code.push(entry);
        }
      }
    }
  }

  const [was, now] = versions.map((v) => v.spans.filter((s) => s.type === "string").map((s) => ({
    value: v.source.slice(s.start, s.end),
    line: v.source.slice(0, s.start).split("\n").length,
  })));
  const strings = [];
  const show = (value) => clip(value.replace(/\s*\n\s*/g, " "), 100);
  const pairs = was.length === now.length
    ? was.map((s, i) => [s, now[i]]).filter(([a, b]) => a.value !== b.value)
    : diffLists(dir, ...[was, now].map((list) => list.map((s) => JSON.stringify(s.value)))).flatMap(([startA, countA, startB, countB]) =>
        Array.from({ length: Math.max(countA, countB) }, (_, i) => [i < countA ? was[startA + i] : null, i < countB ? now[startB + i] : null]));
  for (const [a, b] of pairs) {
    const placeholders = [a, b].map((s) => (s?.value.match(PLACEHOLDER) ?? []).map((p) => p.replace(/\s/g, "")).sort().join());
    strings.push(`${file}:${(b ?? a).line}: ${a ? show(a.value) : "(none)"} → ${b ? show(b.value) : "(removed)"}${a && b && placeholders[0] !== placeholders[1] ? "  [PLACEHOLDERS CHANGED]" : ""}`);
  }
  return { code, strings };
}

function renderCheck(cwd, before, after, dir) {
  const lines = [`# pr-tidy check`, ""];
  const beforeHits = before.files.reduce((n, f) => n + f.hitCount, 0);
  const afterHits = after.files.reduce((n, f) => n + f.hitCount, 0);
  const beforeLines = before.files.reduce((n, f) => n + f.candidates.length, 0);
  const afterLines = after.files.reduce((n, f) => n + f.candidates.length, 0);
  lines.push(`- Prose lines: ${beforeLines} → ${afterLines}`);
  lines.push(`- Lint hits: ${beforeHits} → ${afterHits}`);

  const edited = editedFiles(cwd, before.snapshot);
  lines.push(`- Files edited since the first run: ${edited.length}`);
  lines.push("");
  const code = [];
  const strings = [];
  const unchecked = [];
  for (const entry of edited) {
    if (entry.before === null || entry.after === null) {
      // A side is null when the file does not exist, or is binary or over the size limit.
      const exists = fs.existsSync(path.join(cwd, entry.file));
      if (entry.before === null) code.push(`+ ${entry.file}: file created`);
      else if (!exists) code.push(`- ${entry.file}: file deleted`);
      else unchecked.push(entry.file);
      continue;
    }
    const result = compareCode(dir, entry);
    if (!result) unchecked.push(entry.file);
    else {
      code.push(...result.code);
      strings.push(...result.strings);
    }
  }
  const section = (title, note, entries, max, fence) => {
    if (!entries.length) return;
    lines.push(`## ${title} (${entries.length})`, "", note, "");
    if (fence) lines.push("```" + fence);
    for (const entry of entries.slice(0, max)) lines.push(fence ? entry : `- ${entry}`);
    if (entries.length > max) lines.push(`${fence ? "" : "- "}… ${entries.length - max} more`);
    if (fence) lines.push("```");
    lines.push("");
  };
  section("Files edited", "Confirm that this list matches what you intended.", edited.map((e) => `\`${e.file}\``), 200);
  section("Code changes", "Code outside strings and comments changed on these lines. Revert each one unless it is a re-wrapped string literal.", code, 80, "diff");
  section("String edits", "Confirm that each string is prose, not an identifier, key or value that code reads.", strings, 120);
  section("Not checked for code changes", "The check does not read code in these files. Review their diff, including fenced code blocks.", unchecked.map((f) => `\`${f}\``), 200);

  const remaining = [];
  for (const f of after.files) for (const c of f.candidates) if (c.hits.length) remaining.push(`${f.file}:${c.line} [${KIND_LABEL[c.kind] ?? c.kind}] ${c.hits.map((h) => `${h.tell}: "${h.match}"`).join("; ")}`);
  if (remaining.length) {
    lines.push(`## Remaining lint hits (${remaining.length})`);
    lines.push("");
    lines.push("Each is either a false positive (state why in the report) or still to fix.");
    lines.push("");
    for (const r of remaining.slice(0, 120)) lines.push(`- ${r}`);
    if (remaining.length > 120) lines.push(`- … ${remaining.length - 120} more`);
    lines.push("");
  }
  lines.push(`Detail: \`${path.join(dir, "candidates.md")}\` (refreshed).`);
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Main

const opts = parseArgs(process.argv.slice(2));
const cwd = repoRoot();
const dir = outDir(cwd, opts.out);
fs.mkdirSync(dir, { recursive: true });
const invPath = path.join(dir, "inventory.json");

if (opts.check) {
  if (!fs.existsSync(invPath)) fail(`no inventory at ${invPath}; run gather.mjs first`);
  const before = JSON.parse(fs.readFileSync(invPath, "utf8"));
  const after = buildInventory(cwd, opts, before);
  fs.writeFileSync(path.join(dir, "candidates.md"), renderCandidates(after));
  fs.writeFileSync(path.join(dir, "inventory.after.json"), JSON.stringify(after, null, 2));
  process.stdout.write(renderCheck(cwd, before, after, dir));
} else {
  const inv = buildInventory(cwd, opts, null);
  inv.snapshot = snapshot(cwd);
  fs.writeFileSync(invPath, JSON.stringify(inv, null, 2));
  fs.writeFileSync(path.join(dir, "candidates.md"), renderCandidates(inv));
  const digest = renderDigest(inv, dir);
  fs.writeFileSync(path.join(dir, "digest.md"), digest);
  process.stdout.write(opts.json ? JSON.stringify(inv, null, 2) : digest);
}
