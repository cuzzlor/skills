import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const SCRIPT = path.resolve(import.meta.dirname, "../scripts/gather.mjs");

// A repository with `base` committed on main and `branch` committed on a feature branch.
function repo(t, { base = {}, branch = {}, moves = [] } = {}) {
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
  const script = (...args) => execFileSync("node", [SCRIPT, "--out", out, ...args], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  write(base);
  commit();
  git("checkout", "-qb", "feature");
  for (const [from, to] of moves) git("mv", from, to);
  write(branch);
  commit();
  return {
    dir, git, write,
    gather: (...args) => { script("--base", "main", ...args); return JSON.parse(fs.readFileSync(path.join(out, "inventory.json"), "utf8")); },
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
