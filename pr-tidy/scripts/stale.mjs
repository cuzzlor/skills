// Finds prose the diff did not touch but may have made untrue: comments attached to changed code, and docs or
// comments that name a symbol or file the change altered or removed.

import path from "node:path";
import { codeTokens } from "./tokenize.mjs";

const IMPORT_LINE = /^\s*(import|from|package|using|use|require|#include|export .* from)\b/;
// The comment on one of these describes the whole, so only a change to the declaration line itself counts.
const CONTAINER = /^\s*(?:(?:export|default|public|private|abstract|final|sealed|static|extend)\s+)*(?:class|interface|namespace|module|type|input|enum|union|trait|impl|struct|service|message)\b/;
const DECLARATION = /^\s*(?:(?:export|default|public|private|protected|internal|static|async|abstract|final|pub|override|readonly)\s+)*(?:function\*?|class|interface|type|enum|const|let|var|def|func|fn|struct|trait|input|scalar|union|val|param|output|resource)\s+(?:\([^)]*\)\s*)?["']?([A-Za-z_$][\w$]*)/;
const CONSTANT = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{3,})\s*[:=]/;
const NAMED_STRING = /^["'`](--[a-z][\w-]+|[A-Z][A-Z0-9]*_[A-Z0-9_]+)["'`]$/;

// A property, field or key. A comment above one describes that member, not the members after it.
const MEMBER = /^\s*(?:readonly\s+)?["']?[\w$-]+["']?\??\s*(?:\([^)]*\))?:(?!:)/;
const LOCAL_VARIABLE = /^\s+(?:const|let|var|val)\b/;

const indentOf = (line) => /^\s*/.exec(line)[0].length;

// A name distinctive enough to search for in prose: camelCase, PascalCase with two humps, snake_case or a flag.
export function distinctive(name) {
  return name.length >= 5 && (/[a-z0-9][A-Z]/.test(name) || /[A-Za-z0-9]_[A-Za-z0-9]/.test(name) || name.startsWith("--"));
}

// Identifiers and flag-like strings in the code of a file.
export function codeNames(source, spans, ext) {
  const names = new Set();
  for (const { token } of codeTokens(source, spans, ext)) if (/^[A-Za-z_$]/.test(token) && distinctive(token)) names.add(token);
  for (const s of spans) {
    const m = s.type === "string" && NAMED_STRING.exec(source.slice(s.start, s.end));
    if (m && distinctive(m[1])) names.add(m[1]);
  }
  return names;
}

// Line numbers with code on them.
function codeLines(source, spans, ext) {
  return new Set(codeTokens(source, spans, ext).map((t) => t.line));
}

// Runs of lines that hold only comments or descriptions, as [firstLine, lastLine, isDocstring].
function commentBlocks(source, spans, ext, withCode) {
  const blocks = [];
  let line = 1;
  let at = 0;
  const lineOf = (offset) => { for (; at < offset; at++) if (source[at] === "\n") line++; return line; };
  for (const s of spans) {
    if (s.type !== "comment" && s.type !== "doc") continue;
    const first = lineOf(s.start);
    const last = lineOf(s.end);
    if (withCode.has(first)) continue; // a trailing comment shares its line with the code, so the diff includes it
    const docstring = s.type === "doc" && ext === ".py";
    const previous = blocks.at(-1);
    if (previous && !docstring && !previous[2] && first <= previous[1] + 1) previous[1] = last;
    else blocks.push([first, last, docstring]);
  }
  return blocks;
}

// The first and last lines of the code a comment block describes, judged by indentation.
function describedLines(lines, [first, last, docstring], commentLines) {
  const indent = indentOf(lines[first - 1]);
  if (docstring) {
    let start = first - 1;
    while (start > 1 && !/^\s*(async\s+def|def|class)\b/.test(lines[start - 1])) start--;
    let end = last;
    for (let n = last + 1; n <= lines.length; n++) {
      if (!lines[n - 1].trim()) continue;
      if (indentOf(lines[n - 1]) < indent) break;
      end = n;
    }
    return CONTAINER.test(lines[start - 1]) ? [start, start] : [start, end];
  }
  const docComment = /^\s*(\/\*\*|\/\/\/|")/.test(lines[first - 1]);
  let start = 0;
  let end = 0;
  let gap = false;
  let single = docComment; // the comment describes one statement or member, not a paragraph of code
  for (let n = last + 1; n <= lines.length; n++) {
    const text = lines[n - 1];
    if (!text.trim()) { gap = true; if (!start) return null; continue; }
    const depth = indentOf(text);
    if (depth < indent) break;
    if (depth === indent && start && !/^\s*[)\]}]/.test(text) && (gap || commentLines.has(n) || (single && !/^\s*(@|#\[)/.test(lines[end - 1])))) break;
    gap = false;
    if (!start) {
      start = n;
      if (CONTAINER.test(text)) return [n, n];
      if (MEMBER.test(text)) single = true;
    }
    end = n;
  }
  return start ? [start, end] : null;
}

// Unchanged comments whose code changed. `added` holds changed line numbers in the new file. `removedAfter` holds the
// line numbers after which the diff deleted code.
export function staleComments({ source, spans, ext, added, removedAfter }) {
  const lines = source.split("\n");
  const withCode = codeLines(source, spans, ext);
  const changed = [...added].filter((n) => withCode.has(n) && !IMPORT_LINE.test(lines[n - 1]));
  if (!changed.length && !removedAfter.size) return [];
  const blocks = commentBlocks(source, spans, ext, withCode);
  const commentLines = new Set(blocks.map(([first]) => first));
  const out = [];
  for (const block of blocks) {
    const [first, last] = block;
    let inScope = false;
    for (let n = first; n <= last; n++) if (added.has(n)) inScope = true;
    if (inScope) continue; // the inventory lists it already
    const range = describedLines(lines, block, commentLines);
    if (!range) continue;
    const hit = changed.find((n) => n >= range[0] && n <= range[1])
      ?? [...removedAfter].find((n) => n >= range[0] - 1 && n < range[1]);
    if (hit === undefined) continue;
    const text = lines.slice(first - 1, last).map((l) => l.trim()).join(" ");
    if (!/\p{L}{2,}/u.test(text)) continue;
    out.push({ line: first, endLine: last, text, reason: `describes code changed near line ${Math.max(1, hit)}` });
  }
  return out;
}

// Names declared on the changed lines, or by the nearest declaration that encloses them.
export function changedDeclarations({ source, spans, ext, added, removedAfter }) {
  const lines = source.split("\n");
  const withCode = codeLines(source, spans, ext);
  const names = new Set();
  const declared = (text) => (LOCAL_VARIABLE.test(text) ? null : DECLARATION.exec(text) ?? CONSTANT.exec(text))?.[1];
  for (const n of [...[...added].filter((n) => withCode.has(n)), ...removedAfter]) {
    if (n < 1 || n > lines.length) continue;
    let depth = Infinity;
    for (let at = n; at >= 1; at--) {
      const text = lines[at - 1];
      if (!text.trim() || !withCode.has(at)) continue;
      if (indentOf(text) >= depth) continue;
      // The closing line of a multi-line signature has the declaration's indent, so keep looking at that indent.
      depth = indentOf(text) + (/^\s*[)\]}]/.test(text) ? 1 : 0);
      const name = declared(text);
      if (name && distinctive(name)) names.add(name);
      if (name && at !== n || depth === 0) break;
    }
  }
  return names;
}

// One pattern for a set of names, matching whole names only. A flag or file name can contain `-`, so `-` does not end it.
export function namePattern(names) {
  const one = (name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return /^[\w$]+$/.test(name) ? `(?<![\\w$])${escaped}(?![\\w$])` : `(?<![\\w$-])${escaped}(?![\\w$-])`;
  };
  return new RegExp([...names].sort((a, b) => b.length - a.length).map(one).join("|"), "g");
}

// Records of past decisions name old symbols on purpose.
export function isHistory(file) {
  return /(^|\/)(decisions?|adrs?|rfcs?|changelogs?|releases?|archive)\//i.test(file) || /^(changelog|history|releases?)\b/i.test(path.basename(file));
}
