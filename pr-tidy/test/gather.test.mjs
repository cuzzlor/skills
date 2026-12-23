import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/gather.mjs");

// A repository with `base` committed on main and `branch` committed on a feature branch.
function repo(t, { base = {}, branch = {}, moves = [], env = process.env } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-tidy-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "repo");
  const out = path.join(root, "out");
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const write = (files) => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
  };
  const commit = () => {
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "x", "--allow-empty");
  };
  const scriptIn = (sub, ...args) => execFileSync("node", [SCRIPT, "--out", out, ...args], { cwd: path.join(dir, sub), encoding: "utf8", stdio: "pipe", env });
  const script = (...args) => scriptIn("", ...args);
  const inventory = () => JSON.parse(fs.readFileSync(path.join(out, "inventory.json"), "utf8"));
  git("init", "-q", "-b", "main");
  write(base);
  commit();
  git("checkout", "-qb", "feature");
  for (const [from, to] of moves) git("mv", from, to);
  write(branch);
  commit();
  return {
    dir, git, write,
    root, script, inventory,
    gather: (...args) => { script("--base", "main", ...args); return inventory(); },
    gatherIn: (sub, ...args) => { scriptIn(sub, ...args); return inventory(); },
    check: () => script("--check"),
  };
}

const lines = (inventory, file) => (inventory.files.find((f) => f.file === file)?.candidates ?? []).map((c) => `${c.line} ${c.kind}`);
const section = (report, title) => report.split(/^## /m).find((s) => s.startsWith(title)) ?? "";

test("inventory: finds docstrings, JSX text and trailing comments, and ignores code", (t) => {
  const inventory = repo(t, {
    branch: {
      "a.py": 'def f():\n    """One line."""\ndef g():\n    """\n    Body text.\n    """\n    x = 1  # trailing note\n',
      "b.tsx": "export const A = () => (\n  <p>\n    Something here\n  </p>\n)\n",
      "c.ts": 'const g = "src/*"\nconst code = compute(alpha)\n',
      "d.yaml": "openapi: 3\n",
      "openapi.yaml": "info:\n  description: |\n    First line\n    second line\n",
    },
  }).gather();
  assert.deepEqual(lines(inventory, "a.py"), ["2 comment", "5 comment", "7 comment-inline"]);
  assert.deepEqual(lines(inventory, "b.tsx"), ["3 ui-text"]);
  assert.deepEqual(lines(inventory, "c.ts"), []);
  assert.deepEqual(lines(inventory, "openapi.yaml"), ["3 schema-description", "4 schema-description"]);
});

test("inventory: a renamed file contributes only its changed lines", (t) => {
  const body = Array.from({ length: 10 }, (_, i) => `// Existing comment ${i}.\n`).join("");
  const inventory = repo(t, { base: { "old.ts": body }, moves: [["old.ts", "new.ts"]], branch: { "new.ts": `${body}// Added comment.\n` } }).gather();
  assert.deepEqual(lines(inventory, "new.ts"), ["11 comment"]);
});

test("inventory: file names with non-ASCII and glob characters", (t) => {
  const inventory = repo(t, { branch: { "é.md": "Some words\n", "app/[id].ts": "// Some words\n" } }).gather();
  assert.deepEqual(lines(inventory, "é.md"), ["1 doc"]);
  assert.deepEqual(lines(inventory, "app/[id].ts"), ["1 comment"]);
});

test("inventory: code under docs/, licences and requirements files are not documentation", (t) => {
  const inventory = repo(t, {
    branch: { "docs/conf.ts": "const q = 1 // note here\n", "docs/a.md": "Words here\n", LICENSE: "Licence text\n", "requirements.txt": "flask\n" },
  }).gather();
  assert.deepEqual(lines(inventory, "docs/conf.ts"), ["1 comment-inline"]);
  assert.deepEqual(lines(inventory, "docs/a.md"), ["1 doc"]);
  assert.deepEqual(lines(inventory, "LICENSE"), []);
  assert.deepEqual(lines(inventory, "requirements.txt"), []);
});

test("check: reports each kind of code change, including in untracked files", (t) => {
  const r = repo(t, {
    branch: {
      "cmp.ts": 'if (a > limit && b < max) go()\nimport x from "./one"\n',
      "s.graphql": "enum E {\n  A\n  CLOSED\n}\n",
      "locales/en.json": '{\n  "report.empty": "None"\n}\n',
    },
  });
  r.write({ "new.ts": "export const u = 1 // note\n" });
  r.gather();
  r.write({
    "cmp.ts": 'if (a > other && b < max) go()\nimport x from "./two"\n',
    "s.graphql": "enum E {\n  A\n  SHUT\n}\n",
    "locales/en.json": '{\n  "report.none": "None"\n}\n',
    "new.ts": "export const u = 2 // note\n",
  });
  const changes = section(r.check(), "Code changes");
  for (const line of ["+ cmp.ts:1:", "+ cmp.ts:2:", "+ s.graphql:3:", "+ locales/en.json:2:", "+ new.ts:1:"]) assert.ok(changes.includes(line), line);
});

test("check: prose-only edits report no code change", (t) => {
  const r = repo(t, {
    branch: {
      "a.py": 'def f():\n    """Long docstring.\n\n    More words.\n    """\n    return 1  # trailing\n',
      "b.tsx": "const A = () => (\n  <p>\n    Some text\n    {/* note */}\n  </p>\n)\n",
      "c.ts": "/*\n Old words\n over lines\n*/\n// gone\nf()\n",
      "s.graphql": 'type A {\n  """\n  Note: old text (long).\n  """\n  b: Int\n}\n',
    },
  });
  r.gather();
  r.write({
    "a.py": 'def f():\n    """Short."""\n    return 1\n',
    "b.tsx": "const A = () => (\n  <p>New text</p>\n)\n",
    "c.ts": "// New words\nf()\n",
    "s.graphql": 'type A {\n  "New text."\n  b: Int\n}\n',
  });
  const report = r.check();
  assert.equal(section(report, "Code changes"), "");
  assert.match(report, /Files edited since the first run: 4/);
});

test("check: lists string edits and flags a changed placeholder", (t) => {
  const r = repo(t, { branch: { "en.json": '{ "a": "Hi {name}", "b": "Old" }\n', "x.ts": 'f("one", "two")\n' } });
  r.gather();
  r.write({ "en.json": '{ "a": "Hi {user}", "b": "New" }\n', "x.ts": 'f("one", "2")\n' });
  const report = r.check();
  assert.equal(section(report, "Code changes"), "");
  const strings = section(report, "String edits");
  assert.match(strings, /en\.json:1: "Hi \{name\}" → "Hi \{user\}" {2}\[PLACEHOLDERS CHANGED\]/);
  assert.match(strings, /"Old" → "New"\n/);
  assert.match(strings, /x\.ts:1: "two" → "2"/);
});

test("check: changes made before the first run are not reported", (t) => {
  const r = repo(t, { branch: { "a.ts": "f()\n", "b.ts": "g()\n" } });
  r.write({ "a.ts": "changed()\n" });
  fs.rmSync(path.join(r.dir, "b.ts"));
  r.gather();
  assert.match(r.check(), /Files edited since the first run: 0/);
});

test("check: with --committed, lints the edited working tree", (t) => {
  const r = repo(t, { branch: { "a.md": "This is simply robust.\n" } });
  r.gather("--committed");
  r.write({ "a.md": "This works.\n" });
  assert.match(r.check(), /Lint hits: 2 → 0/);
});

test("check: created and deleted files are reported", (t) => {
  const r = repo(t, { branch: { "a.ts": "f()\n" } });
  r.gather();
  fs.rmSync(path.join(r.dir, "a.ts"));
  r.write({ "b.ts": "g()\n" });
  const changes = section(r.check(), "Code changes");
  assert.match(changes, /- a\.ts: file deleted/);
  assert.match(changes, /\+ b\.ts: file created/);
});

const stale = (inventory) => inventory.stale.map((s) => `${s.file}:${s.line} ${s.reason}`);

test("stale: an unchanged comment on changed code", (t) => {
  const base = `// Retries three times.
export function load() {
  const n = 3

  return n
}

// Unrelated.
export function other() {}
`;
  const r = repo(t, { base: { "a.ts": base }, branch: { "a.ts": base.replace("return n", "return n + 1") } });
  assert.deepEqual(stale(r.gather()), ["a.ts:1 describes code changed near line 5"]);
  assert.deepEqual(stale(r.gather("--committed")), ["a.ts:1 describes code changed near line 5"]);
});

test("stale: deleted code, docstrings and multi-line signatures", (t) => {
  const py = 'def load(a):\n    """Checks a, then loads."""\n    check(a)\n\n    return a\n\ndef b():\n    """Other."""\n    return 1\n';
  const ts = "/** Loads it. */\nexport function loadThing(\n  a: number,\n) {\n  one()\n  two()\n}\n";
  const inventory = repo(t, {
    base: { "a.py": py, "b.ts": ts, "README.md": "Call loadThing first.\n" },
    branch: { "a.py": py.replace("    check(a)\n", ""), "b.ts": ts.replace("  two()\n", "") },
  }).gather();
  assert.deepEqual(stale(inventory), ["a.py:2 describes code changed near line 2", "b.ts:1 describes code changed near line 5", "README.md:1 names `loadThing`, which changed"]);
});

test("stale: a comment on one member does not cover its siblings", (t) => {
  const base = "export type Config = {\n  /** The version. */\n  version: string\n  port: number\n  host: string\n}\n";
  const r = repo(t, { base: { "a.ts": base }, branch: { "a.ts": base.replace("host: string", "host: URL") } });
  assert.deepEqual(stale(r.gather()), []);
});

test("stale: comment-only, import-only and new-file changes do not count", (t) => {
  const base = 'import a from "a"\n// Runs it.\nrun()\n// Other.\n';
  const r = repo(t, { base: { "a.ts": `// Header.\n${base}` }, branch: { "a.ts": `// Header.\n${base.replace('"a"', '"b"').replace("Other", "Another")}`, "b.ts": "// New file.\nf()\n" } });
  assert.deepEqual(stale(r.gather()), []);
});

test("stale: docs and comments that name removed symbols, flags and files", (t) => {
  const r = repo(t, {
    base: {
      "a.ts": 'export const oldName = 1\nexport const keptName = 2\nparse("--dry-run")\n',
      "gone-file.ts": "f()\n",
      "use.ts": "// Wraps oldName and keptName.\ng(x.keptName)\n",
      "README.md": "Set `oldName`.\nSet `keptName`.\nPass --dry-run.\nPass --dry-run-all.\nSee gone-file.ts.\nmyoldName\n",
      "decisions/1.md": "We chose oldName.\n",
    },
    branch: { "a.ts": 'export const freshName = 1\nparse("--check")\n' },
    moves: [["gone-file.ts", "new-file.ts"]],
  });
  assert.deepEqual(stale(r.gather()).sort(), [
    "README.md:1 names `oldName`, which is no longer in the code",
    "README.md:3 names `--dry-run`, which is no longer in the code",
    "README.md:5 names `gone-file.ts`, which was deleted or renamed",
    "use.ts:1 names `oldName`, which is no longer in the code",
  ]);
});

test("stale: lines the diff already covers are not repeated, and the pathspec applies", (t) => {
  const base = { "a.ts": "export const oldName = 1\n", "x/a.md": "Uses oldName.\n", "y/b.md": "Uses oldName.\n" };
  const r = repo(t, { base, branch: { "a.ts": "export const freshName = 1\n", "x/a.md": "Still uses oldName.\n" } });
  assert.deepEqual(stale(r.gather()), ["y/b.md:1 names `oldName`, which is no longer in the code"]);
  r.check();
  assert.match(fs.readFileSync(path.join(r.root, "out", "candidates.md"), "utf8"), /# Possibly stale passages[^]*## y\/b\.md/);
  assert.deepEqual(stale(r.gather("--", "a.ts", "x")), []);
});

test("base: a ref that does not resolve is an error, even when origin/HEAD exists", (t) => {
  const r = repo(t);
  r.git("update-ref", "refs/remotes/origin/main", "HEAD");
  r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  assert.throws(() => r.script("--base", "nosuchref"), /could not resolve --base nosuchref/);
});

test("base: gh runs only when origin/HEAD is unset, and --all needs no base", (t) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pr-tidy-bin-"));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const log = path.join(bin, "log");
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho called >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const r = repo(t, { branch: { "a.md": "Some words\n" }, env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  r.git("branch", "-m", "main", "trunk");
  assert.deepEqual(lines(r.gatherIn("", "--all", "--", "*.md"), "a.md"), ["1 doc"]);
  assert.match(r.check(), /Files edited since the first run: 0/);
  assert.equal(fs.existsSync(log), false);
  assert.throws(() => r.script(), /could not determine a base branch/);
  assert.equal(fs.existsSync(log), true);
  fs.rmSync(log);
  r.git("update-ref", "refs/remotes/origin/trunk", "trunk");
  r.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  assert.match(r.script(), /base `origin\/trunk`/);
  assert.equal(fs.existsSync(log), false);
});

test("base: unrelated histories are an error", (t) => {
  const r = repo(t);
  r.git("checkout", "-q", "--orphan", "alone");
  r.git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "unrelated", "--allow-empty");
  assert.throws(() => r.script("--base", "main"), /no common commit/);
});

test("pathspec: resolves from the current directory, and no pathspec means the whole repository", (t) => {
  const r = repo(t, { branch: { "sub/b.md": "Sub words\n", "top.md": "Top words\n", "sub/skip.md": "Skip words\n" } });
  r.write({ "untracked.md": "New words\n" });
  const files = (inventory) => inventory.files.map((f) => f.file).sort();
  assert.deepEqual(files(r.gatherIn("sub", "--all", "--", "b.md")), ["sub/b.md"]);
  assert.match(r.check(), /Prose lines: 1 → 1/);
  assert.deepEqual(files(r.gatherIn("sub", "--all", "--", ":/*.md", ":!skip.md")), ["sub/b.md", "top.md", "untracked.md"]);
  assert.deepEqual(files(r.gatherIn("sub", "--base", "main")), ["sub/b.md", "sub/skip.md", "top.md", "untracked.md"]);
  assert.deepEqual(files(r.gatherIn("sub", "--base", "main", "--", ":!skip.md")), ["sub/b.md", "top.md", "untracked.md"]);
});

// The tells reported for each line of a file.
const tells = (inventory, file) => Object.fromEntries((inventory.files.find((f) => f.file === file)?.candidates ?? []).map((c) => [c.line, c.hits.map((h) => h.tell)]));

test("lint: quoted text, code spans and link targets are not linted", (t) => {
  const inventory = repo(t, {
    branch: {
      "a.md": 'Delete "robust" and `simply`.\n\nSee [the page](https://x.y/robust--thing).\n\nThis is robust.\n',
      "s.graphql": 'type A {\n  "Computed by a worker."\n  a: Int\n  """The `job` value."""\n  b: Int\n}\n',
      "u.tsx": 'export const A = () => <Row className="table server" title="The server failed" />\n',
    },
  }).gather();
  assert.deepEqual(tells(inventory, "a.md"), { 1: [], 3: [], 5: ["self-praise"] });
  assert.deepEqual(tells(inventory, "s.graphql"), { 2: ["leak"], 4: [] });
  assert.deepEqual(inventory.files.find((f) => f.file === "u.tsx").candidates[0].hits.map((h) => h.match), ["server"]);
});

test("lint: literal uses of common words are not reported", (t) => {
  const plain = [
    "The test harness reads the clean text.", "Navigate to the page for the account realm.", "It selects the very same kind of record.",
    "Titles are no longer than 20 characters.", "More and more flags.", "## Pricing", "Run `x`, or npm run scripts -- one.", "The Royal North Shore Hospital Group.", "An allow-listed name.",
  ];
  const mannered = {
    "The key is used to sign the URL.": "narration", "Harness the power of tools.": "ai-vocabulary", "Navigate the complexities.": "ai-vocabulary", "A clean design.": "self-praise", "It used to be slow.": "change-narration",
    "It kind of works.": "hedge", "Logs, traces and more.": "etc", "## Generating reports": "gerund-heading", "One -- two.": "em-dash", "It is very fast.": "filler", "It no longer runs.": "change-narration",
  };
  const inventory = repo(t, { branch: { "plain.md": plain.join("\n"), "mannered.md": Object.keys(mannered).join("\n") } }).gather();
  assert.deepEqual(Object.values(tells(inventory, "plain.md")), plain.map(() => []));
  assert.deepEqual(Object.values(tells(inventory, "mannered.md")), Object.values(mannered).map((tell) => [tell]));
});
