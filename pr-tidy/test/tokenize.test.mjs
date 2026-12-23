import assert from "node:assert/strict";
import { test } from "node:test";
import { codeTokens, tokenize } from "../scripts/tokenize.mjs";

const spans = (src, ext, options) => tokenize(src, ext, options).map((s) => [s.type, src.slice(s.start, s.end)]);
const code = (src, ext) => codeTokens(src, tokenize(src, ext), ext).map((t) => t.token).join(" ");

test("JS: comment markers inside strings, templates and regexes are not comments", () => {
  assert.deepEqual(spans('a("src/*"); b(`//x`); c = /\\/*[/*]/; d() // real', ".ts"), [
    ["string", '"src/*"'], ["string", "//x"], ["comment", "// real"],
  ]);
});

test("JS: import paths and object keys are code", () => {
  assert.deepEqual(spans('import x from "./a"; require("b"); import("c"); f({ "k-1": "v" })', ".ts"), [["string", '"v"']]);
});

test("JS: template expressions are code", () => {
  assert.notEqual(code("`a ${x} b`", ".ts"), code("`a ${y} b`", ".ts"));
  assert.equal(code("`a ${x} b`", ".ts"), code("`changed ${x}`", ".ts"));
});

test("JSX: text, attributes, comments and expressions", () => {
  const src = '<p title="T">\n  Hello {name}, it\'s here\n  {/* note */}\n  {ok && <b>Yes</b>}\n</p>';
  assert.deepEqual(spans(`x = ${src}`, ".tsx"), [
    ["string", '"T"'], ["text", "Hello"], ["text", ", it's here"], ["comment", "{/* note */}"], ["text", "Yes"],
  ]);
});

test("JSX: generics and comparisons stay code", () => {
  assert.deepEqual(spans("const f = <T,>(a: T) => a > 1 && a < b; let g: <T>(x: T) => void; // c", ".tsx"), [["comment", "// c"]]);
});

test("embedded SDL is split into descriptions and code", () => {
  const src = 'const s = gql`\n  """Total."""\n  type A { b: Int @deprecated(reason: "Use c") }\n`';
  assert.deepEqual(spans(src, ".ts"), [["doc", '"""Total."""'], ["string", '"Use c"']]);
  assert.notEqual(code(src, ".ts"), code(src.replace("b:", "z:"), ".ts"));
});

test("SDL: descriptions are docs, default values are strings, enum values are code", () => {
  const src = 'enum E {\n  "One."\n  A\n}\ntype Q { f("Arg." x: String = "d"): Int }';
  assert.deepEqual(spans(src, ".graphql"), [["doc", '"One."'], ["doc", '"Arg."'], ["string", '"d"']]);
  assert.notEqual(code(src, ".graphql"), code(src.replace("A\n", "B\n"), ".graphql"));
});

test("Python: docstrings and strings", () => {
  const src = 'def f():\n    """\n    Doc.\n    """\n    x = """text"""  # note\n    g(\n        """arg"""\n    )\n';
  assert.deepEqual(spans(src, ".py"), [
    ["doc", '"""\n    Doc.\n    """'], ["string", '"""text"""'], ["comment", "# note"], ["string", '"""arg"""'],
  ]);
});

test("Python: indentation is code", () => {
  assert.notEqual(code("if a:\n    b()\n    c()\n", ".py"), code("if a:\n    b()\nc()\n", ".py"));
});

test("YAML: description values are prose, other plain scalars are code", () => {
  const src = "a:\n  description: >-\n    Two\n    lines\n  image: node:22 # pin\n  title: It's # c\n  url: http://x#y\n";
  assert.deepEqual(spans(src, ".yaml"), [["string", "    Two\n    lines"], ["comment", "# pin"], ["string", "It's"], ["comment", "# c"]]);
  assert.notEqual(code(src, ".yaml"), code(src.replace("node:22", "node:24"), ".yaml"));
});

test("JSON: keys are code", () => {
  assert.deepEqual(spans('{ "a.b": "Text", "c": ["x"] }', ".json"), [["string", '"Text"'], ["string", '"x"']]);
});

test("PO: only translations are strings", () => {
  assert.deepEqual(spans('#: a.c\nmsgid "key"\nmsgstr "Text"\n"more"\n', ".po"), [["string", '"Text"'], ["string", '"more"']]);
});

test("Shell: parameter expansion and heredocs", () => {
  const src = "#!/bin/sh\necho ${#a} $# # count\ncat <<'EOF'\n# it's text\nEOF\necho b # end\n";
  assert.deepEqual(spans(src, ".sh"), [["comment", "# count"], ["string", "# it's text"], ["comment", "# end"]]);
});

test("C-like: characters, lifetimes, raw strings and nested comments", () => {
  assert.deepEqual(spans("let a: &'a str = r#\"x // \"y\"#; let c = '\"'; /* a /* b */ c */ d()", ".rs"), [
    ["string", 'r#"x // "y"#'], ["comment", "/* a /* b */ c */"],
  ]);
  assert.deepEqual(spans('x := `a // "b`; y := \'"\' // c', ".go"), [["string", '`a // "b`'], ["comment", "// c"]]);
});

test("CSS: URLs are not comments", () => {
  assert.deepEqual(spans("a { b: url(http://x.y/z) } // c", ".scss"), [["comment", "// c"]]);
  assert.deepEqual(spans("a { b: url(//x.y/z) } /* c */", ".css"), [["comment", "/* c */"]]);
});

test("SQL: quoted comment markers", () => {
  assert.deepEqual(spans("select 'it''s -- x', \"a--b\" -- c", ".sql"), [["string", "'it''s -- x'"], ["comment", "-- c"]]);
});

test("Vue and Svelte: script, template text and expressions", () => {
  assert.deepEqual(spans('<script>\nconst a = 1 // c\n</script>\n<p :id="x" title="T">Hi {{ a }} there</p>', ".vue"), [
    ["comment", "// c"], ["string", '"T"'], ["text", "Hi"], ["text", "there"],
  ]);
  assert.deepEqual(spans("{#if a > b}<p>Yes</p>{:else}No{/if}<b>End</b>", ".svelte"), [["text", "Yes"], ["text", "No"], ["text", "End"]]);
});

test("unsupported types return null, and unterminated input does not throw", () => {
  assert.equal(tokenize("# hi", ".md"), null);
  for (const ext of [".ts", ".tsx", ".py", ".graphql", ".yaml", ".json", ".sh", ".vue", ".go", ".sql", ".po"]) {
    for (const src of ["", '"', "'", "`${", "/*", '"""a', "<p>", "<p a=", "{", "<!--", "a: |", "a: '", "cat <<EOF\nx"]) {
      assert.ok(Array.isArray(codeTokens(src, tokenize(src, ext), ext)), `${ext} ${src}`);
    }
  }
});
