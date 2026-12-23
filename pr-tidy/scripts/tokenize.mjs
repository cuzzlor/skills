// Splits a source file into code and the spans that are not code: comments, descriptions, strings and markup text.
//
// tokenize(source, ext) returns spans sorted by position, or null when the file type is not supported:
//   { type, start, end, ... }
//     comment  a comment, including its delimiters
//     doc      a Python docstring or an SDL description, including its quotes
//     string   a string literal; `bare` marks template-literal text, whose backticks stay in the code
//     text     JSX or HTML text
//   `lang: "graphql"` marks spans inside an embedded SDL template. `prose` marks the value of a description-like
//   key, and `keyed` any value in a JSON, YAML, PO or .strings file.
//
// Everything outside a span is code. String literals that identify something (import paths, object keys, JSON keys)
// are left out of the result, so they count as code.
//
// These are scanners, not parsers. An unterminated quote ends at the end of its line, so one misread token does not
// change how the rest of the file is read.

const EXPRESSION_KEYWORDS = new Set(["return", "typeof", "case", "do", "else", "in", "of", "instanceof", "new", "void", "delete", "throw", "yield", "await", "default", "extends"]);
const PROSE_KEY = /^(description|summary|title|x-[\w-]*description)$/i;

function sticky(re, src, at) {
  re.lastIndex = at;
  return re.exec(src);
}

function lineEnd(src, at) {
  const n = src.indexOf("\n", at);
  return n === -1 ? src.length : n;
}

function findEnd(src, needle, from) {
  const n = src.indexOf(needle, from);
  return n === -1 ? src.length : n + needle.length;
}

// End of a quoted string that opens at `at`. Returns -1 when it does not close.
function quotedEnd(src, at, { escape = "\\", doubled = false, multiline = false } = {}) {
  const quote = src[at];
  for (let i = at + 1; i < src.length; i++) {
    const c = src[i];
    if (escape && c === escape) i++;
    else if (c === quote) {
      if (doubled && src[i + 1] === quote) i++;
      else return i + 1;
    } else if (c === "\n" && !multiline) return -1;
  }
  return -1;
}

function lineStart(src, at) {
  return src.lastIndexOf("\n", at - 1) + 1;
}

function shifted(spans, by) {
  return spans.map((s) => ({ ...s, start: s.start + by, end: s.end + by }));
}

// ---------------------------------------------------------------------------
// JavaScript, TypeScript and JSX

// Scans from `start`. With `nested`, stops after the `}` that closes an already open `{`, and returns -1 if there is none.
function scanJs(src, start, spans, { jsx, nested = false }) {
  let i = start;
  let depth = 0;
  let last = ""; // the previous code token
  let beforeLast = "";
  const push = (token) => { beforeLast = last; last = token; };
  const expressionPosition = () => last === "" || EXPRESSION_KEYWORDS.has(last) || (/^[^\w$)\]}"'`]$/.test(last) && !(last === "." ));

  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") {
      const end = lineEnd(src, i);
      spans.push({ type: "comment", start: i, end });
      i = end;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = findEnd(src, "*/", i + 2);
      spans.push({ type: "comment", start: i, end });
      i = end;
      continue;
    }
    if (c === "/" && expressionPosition()) {
      const m = sticky(/\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y, src, i);
      if (m) { push('"'); i += m[0].length; continue; }
    }
    if (c === '"' || c === "'") {
      const close = quotedEnd(src, i);
      const end = close === -1 ? lineEnd(src, i) : close;
      const modulePath = last === "from" || last === "import" || (last === "(" && (beforeLast === "require" || beforeLast === "import"));
      const key = last === "case" || ((last === "{" || last === ",") && sticky(/\s*:/y, src, end));
      if (!modulePath && !key) spans.push({ type: "string", start: i, end });
      push('"');
      i = end;
      continue;
    }
    if (c === "`") {
      i = scanTemplate(src, i, spans, { jsx, sdl: last === "gql" || last === "graphql" });
      push('"');
      continue;
    }
    if (c === "<" && jsx && expressionPosition() && /[A-Za-z_$>]/.test(src[i + 1] ?? "")) {
      // A generic arrow function also starts here. It never closes like an element, so the attempt is discarded.
      const found = [];
      const end = scanElement(src, i, found);
      if (end !== -1) {
        for (const s of found) spans.push(s);
        push('"');
        i = end;
        continue;
      }
    }
    if (c === "{") depth++;
    if (c === "}") {
      if (nested && depth === 0) return i + 1;
      depth--;
    }
    const word = sticky(/[\w$\u0080-\uffff]+/y, src, i);
    push(word ? word[0] : c);
    i += word ? word[0].length : 1;
  }
  return nested ? -1 : i;
}

function scanTemplate(src, start, spans, { jsx, sdl }) {
  let i = start + 1;
  let chunk = i;
  let isSdl = sdl || /^\s*#graphql/.test(src.slice(i, i + 40));
  const flush = (end) => {
    if (end <= chunk) return;
    if (isSdl) spans.push(...shifted(scanGraphql(src.slice(chunk, end)), chunk).map((s) => ({ ...s, lang: "graphql" })));
    else spans.push({ type: "string", bare: true, start: chunk, end });
  };
  while (i < src.length) {
    if (src[i] === "\\") i += 2;
    else if (src[i] === "`") { flush(i); return i + 1; }
    else if (src[i] === "$" && src[i + 1] === "{") {
      flush(i);
      const end = scanJs(src, i + 2, spans, { jsx, nested: true });
      if (end === -1) return src.length;
      i = chunk = end;
    } else i++;
  }
  flush(src.length);
  return src.length;
}

// Scans one JSX element that opens at `start`. Returns its end, or -1 when this is not a well-formed element.
function scanElement(src, start, spans) {
  let i = start + 1;
  const name = sticky(/[A-Za-z_$][\w$.:-]*/y, src, i)?.[0] ?? "";
  i += name.length;
  const typeArgs = name && sticky(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/y, src, i);
  if (typeArgs) i += typeArgs[0].length;

  for (;;) {
    i += sticky(/\s*/y, src, i)[0].length;
    if (i >= src.length) return -1;
    if (src.startsWith("/>", i)) return i + 2;
    if (src[i] === ">") { i++; break; }
    if (src.startsWith("/*", i) || src.startsWith("//", i)) {
      const end = src[i + 1] === "*" ? findEnd(src, "*/", i + 2) : lineEnd(src, i);
      spans.push({ type: "comment", start: i, end });
      i = end;
      continue;
    }
    if (src[i] === "{") {
      i = scanJs(src, i + 1, spans, { jsx: true, nested: true });
      if (i === -1) return -1;
      continue;
    }
    const attribute = sticky(/[A-Za-z_$][\w$:.-]*\s*/y, src, i);
    if (!attribute) return -1;
    i += attribute[0].length;
    if (src[i] !== "=") continue;
    i++;
    i += sticky(/\s*/y, src, i)[0].length;
    if (src[i] === '"' || src[i] === "'") {
      const end = quotedEnd(src, i, { escape: null, multiline: true });
      if (end === -1) return -1;
      spans.push({ type: "string", start: i, end });
      i = end;
    } else if (src[i] === "{") {
      i = scanJs(src, i + 1, spans, { jsx: true, nested: true });
      if (i === -1) return -1;
    } else return -1;
  }

  while (i < src.length) {
    if (src.startsWith("</", i)) {
      const close = sticky(/<\/\s*([\w$.:-]*)\s*>/y, src, i);
      return close && close[1] === name ? i + close[0].length : -1;
    }
    if (src[i] === "<") {
      i = scanElement(src, i, spans);
      if (i === -1) return -1;
    } else if (src[i] === "{") {
      const inner = [];
      const end = scanJs(src, i + 1, inner, { jsx: true, nested: true });
      if (end === -1) return -1;
      // `{/* note */}` is a comment as a whole, so removing it is not a code change.
      let rest = "";
      let at = i + 1;
      for (const s of inner) { rest += src.slice(at, s.start) + (s.type === "comment" ? "" : "x"); at = s.end; }
      rest += src.slice(at, end - 1);
      if (inner.length && !rest.trim()) spans.push({ type: "comment", start: i, end });
      else for (const s of inner) spans.push(s);
      i = end;
    } else {
      const m = sticky(/[^<{]+/y, src, i)[0];
      pushText(src, i, i + m.length, spans);
      i += m.length;
    }
  }
  return -1;
}

function pushText(src, start, end, spans) {
  const raw = src.slice(start, end);
  if (!raw.trim()) return;
  spans.push({ type: "text", start: start + raw.length - raw.trimStart().length, end: end - (raw.length - raw.trimEnd().length) });
}

// ---------------------------------------------------------------------------
// Other languages

function scanCLike(src, ext) {
  const spans = [];
  const nestedComments = [".rs", ".swift", ".kt", ".kts", ".scala"].includes(ext);
  const tripleQuotes = [".java", ".kt", ".kts", ".scala", ".cs", ".swift"].includes(ext);
  const singleQuoteStrings = [".php", ".css", ".scss", ".less", ".bicep", ".proto"].includes(ext);
  const css = [".css", ".scss", ".less"].includes(ext);
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    let type = null;
    let end = i + 1;
    if (c === "/" && src[i + 1] === "*") {
      type = "comment";
      end = findEnd(src, "*/", i + 2);
      if (nestedComments) {
        let depth = 1;
        const marks = /\/\*|\*\//g;
        marks.lastIndex = i + 2;
        for (let m = marks.exec(src); m; m = marks.exec(src)) {
          depth += m[0] === "/*" ? 1 : -1;
          if (depth === 0) { end = m.index + 2; break; }
        }
      }
    } else if (c === "/" && src[i + 1] === "/" && ext !== ".css" && !(css && src[i - 1] === ":")) {
      type = "comment";
      end = lineEnd(src, i);
    } else if (ext === ".php" && c === "#" && src[i + 1] !== "[") {
      type = "comment";
      end = lineEnd(src, i);
    } else if (ext === ".rs" && c === "r" && !/\w/.test(src[i - 1] ?? "") && /^r#*"/.test(src.slice(i, i + 12))) {
      type = "string";
      const hashes = /^r(#*)"/.exec(src.slice(i, i + 12))[1];
      end = findEnd(src, `"${hashes}`, i + 2 + hashes.length);
    } else if ([".cc", ".cpp", ".hpp", ".h"].includes(ext) && c === "R" && sticky(/R"([^()\s\\]{0,16})\(/y, src, i)) {
      type = "string";
      const open = sticky(/R"([^()\s\\]{0,16})\(/y, src, i);
      end = findEnd(src, `)${open[1]}"`, i + open[0].length);
    } else if (ext === ".cs" && c === '"' && /@\$?$/.test(src.slice(Math.max(0, i - 2), i))) {
      type = "string";
      end = quotedEnd(src, i, { escape: null, doubled: true, multiline: true });
    } else if (tripleQuotes && src.startsWith('"""', i)) {
      type = "string";
      end = findEnd(src, '"""', i + 3);
    } else if (ext === ".bicep" && src.startsWith("'''", i)) {
      type = "string";
      end = findEnd(src, "'''", i + 3);
    } else if (ext === ".go" && c === "`") {
      type = "string";
      end = findEnd(src, "`", i + 1);
    } else if (c === '"' || (c === "'" && singleQuoteStrings)) {
      type = "string";
      end = quotedEnd(src, i, { multiline: ext === ".php" || ext === ".rs" });
    } else if (c === "'") {
      // A character literal. Rust lifetimes do not match and stay code.
      end = i + (sticky(/'(?:\\[^\n]?[^'\n]*|[^\\'\n]{1,2})'/y, src, i)?.[0].length ?? 1);
    }
    if (end === -1) end = lineEnd(src, i);
    if (type) spans.push({ type, start: i, end });
    i = end;
  }
  return spans;
}

// Shell, Ruby, PowerShell, Terraform, TOML, INI: `#` comments.
function scanHash(src, ext) {
  const spans = [];
  const shell = [".sh", ".bash", ".zsh"].includes(ext);
  const terraform = [".tf", ".hcl"].includes(ext);
  const data = [".toml", ".ini", ".cfg"].includes(ext);
  const heredocs = shell || terraform || ext === ".rb";
  let pendingHeredoc = null;
  let i = src.startsWith("#!") ? lineEnd(src, 0) : 0;
  while (i < src.length) {
    const c = src[i];
    const previous = src[i - 1] ?? "\n";
    if (c === "\n" && pendingHeredoc) {
      const close = new RegExp(`^[ \\t]*${pendingHeredoc}[ \\t]*$`, "m");
      const m = close.exec(src.slice(i + 1));
      pendingHeredoc = null;
      if (m) {
        if (m.index) spans.push({ type: "string", bare: true, start: i + 1, end: i + m.index });
        i += 1 + m.index + m[0].length;
        continue;
      }
    }
    let type = null;
    let end = i + 1;
    if (c === "\\" && shell) end = i + 2;
    else if (ext === ".ps1" && src.startsWith("<#", i)) { type = "comment"; end = findEnd(src, "#>", i + 2); }
    else if (ext === ".rb" && previous === "\n" && src.startsWith("=begin", i)) {
      type = "comment";
      const close = src.indexOf("\n=end", i);
      end = close === -1 ? src.length : lineEnd(src, close + 1);
    } else if (c === "#" && /\s/.test(previous) || (terraform && src.startsWith("//", i))) { type = "comment"; end = lineEnd(src, i); }
    else if (terraform && src.startsWith("/*", i)) { type = "comment"; end = findEnd(src, "*/", i + 2); }
    else if (data && (src.startsWith('"""', i) || src.startsWith("'''", i))) { type = "string"; end = findEnd(src, src.slice(i, i + 3), i + 3); }
    else if (heredocs && src.startsWith("<<", i) && previous !== "<") {
      const m = sticky(/<<[-~]?(["']?)([A-Za-z_]\w*)\1/y, src, i);
      if (m) { pendingHeredoc = m[2]; end = i + m[0].length; }
    } else if (c === '"' || (c === "'" && !terraform)) {
      if (!data || /[\s=[{,(]/.test(previous)) {
        type = "string";
        const escape = ext === ".ps1" ? (c === '"' ? "`" : null) : shell && c === "'" ? null : "\\";
        end = quotedEnd(src, i, { escape, doubled: ext === ".ps1", multiline: !data });
        if (end === -1) { type = null; end = i + 1; }
      }
    }
    if (type) spans.push({ type, start: i, end });
    i = end;
  }
  return spans;
}

function scanPython(src) {
  const spans = [];
  let i = src.startsWith("#!") ? lineEnd(src, 0) : 0;
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "#") {
      const end = lineEnd(src, i);
      spans.push({ type: "comment", start: i, end });
      i = end;
      continue;
    }
    const open = /\w/.test(src[i - 1] ?? "") ? null : sticky(/[rbuf]{0,2}("""|'''|"|')/iy, src, i);
    if (open || c === '"' || c === "'") {
      const quote = open ? open[1] : c;
      const body = open ? i + open[0].length : i + 1;
      let end = -1;
      if (quote.length === 3) {
        for (let j = body; j < src.length; j++) {
          if (src[j] === "\\") j++;
          else if (src.startsWith(quote, j)) { end = j + 3; break; }
        }
        if (end === -1) end = src.length;
      } else {
        end = quotedEnd(src, body - 1);
        if (end === -1) end = lineEnd(src, i);
      }
      const continued = /\\\r?\n$/.test(src.slice(Math.max(0, lineStart(src, i) - 3), lineStart(src, i)));
      const statement = depth === 0 && !continued && !src.slice(lineStart(src, i), i).trim() && /^\s*(#.*)?$/.test(src.slice(end, lineEnd(src, end)));
      spans.push({ type: statement ? "doc" : "string", start: i, end });
      i = end;
      continue;
    }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    i++;
  }
  return spans;
}

function scanSql(src) {
  const spans = [];
  let i = 0;
  while (i < src.length) {
    let type = null;
    let end = i + 1;
    if (src.startsWith("--", i)) { type = "comment"; end = lineEnd(src, i); }
    else if (src.startsWith("/*", i)) { type = "comment"; end = findEnd(src, "*/", i + 2); }
    else if (src[i] === "'" || src[i] === '"') {
      if (src[i] === "'") type = "string";
      end = quotedEnd(src, i, { escape: null, doubled: true, multiline: true });
      if (end === -1) end = lineEnd(src, i);
    }
    if (type) spans.push({ type, start: i, end });
    i = end;
  }
  return spans;
}

function scanGraphql(src) {
  const spans = [];
  let i = 0;
  let last = "";
  let brackets = 0;
  while (i < src.length) {
    const c = src[i];
    if (c === "#") {
      const end = lineEnd(src, i);
      spans.push({ type: "comment", start: i, end });
      i = end;
      continue;
    }
    if (c === '"') {
      let end;
      if (src.startsWith('"""', i)) {
        end = i + 3;
        while (end < src.length && !src.startsWith('"""', end)) end += src.startsWith('\\"""', end) ? 4 : 1;
        end = Math.min(src.length, end + 3);
      } else {
        end = quotedEnd(src, i);
        if (end === -1) end = lineEnd(src, i);
      }
      // A string after `:` or `=`, or in a list, is a value. Any other string describes the definition that follows.
      const value = last === ":" || last === "=" || brackets > 0;
      const reason = value && /\breason\s*:\s*$/.test(src.slice(Math.max(0, i - 40), i));
      spans.push({ type: value ? "string" : "doc", start: i, end, ...(reason ? { prose: true } : {}) });
      last = '"';
      i = end;
      continue;
    }
    if (c === "[") brackets++;
    if (c === "]") brackets = Math.max(0, brackets - 1);
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return spans;
}

function scanJson(src) {
  const spans = [];
  let key = "";
  let i = 0;
  while (i < src.length) {
    let end = i + 1;
    if (src.startsWith("//", i)) { end = lineEnd(src, i); spans.push({ type: "comment", start: i, end }); }
    else if (src.startsWith("/*", i)) { end = findEnd(src, "*/", i + 2); spans.push({ type: "comment", start: i, end }); }
    else if (src[i] === '"') {
      end = quotedEnd(src, i);
      if (end === -1) end = lineEnd(src, i);
      if (sticky(/\s*:/y, src, end)) key = src.slice(i + 1, end - 1);
      else spans.push({ type: "string", start: i, end, keyed: true, prose: PROSE_KEY.test(key) });
    }
    i = end;
  }
  return spans;
}

// YAML. Plain scalars are strings only under a description-like key, or under any key when `allValues` is set.
function scanYaml(src, allValues) {
  const spans = [];
  let i = 0;
  while (i < src.length) {
    if (i === 0 || src[i - 1] === "\n") {
      const m = sticky(/([ \t]*(?:-[ \t]+)*)("[^"\n]*"|'[^'\n]*'|[\w$./-]+)[ \t]*:(?=[ \t\r\n]|$)[ \t]*/y, src, i);
      if (m) {
        const indent = m[1].length;
        const prose = PROSE_KEY.test(m[2].replace(/^["']|["']$/g, ""));
        const at = i + m[0].length;
        const eol = lineEnd(src, at);
        const first = src[at];
        const flags = { keyed: true, prose };
        if ((prose || allValues) && at < eol) {
          // The end of the block of lines indented deeper than the key.
          let blockEnd = eol;
          for (let next = eol + 1; next < src.length; ) {
            const stop = lineEnd(src, next);
            const line = src.slice(next, stop);
            if (line.trim()) {
              if (/^[ \t]*/.exec(line)[0].length <= indent) break;
              blockEnd = stop;
            }
            next = stop + 1;
          }
          if (first === "|" || first === ">") {
            if (blockEnd > eol) spans.push({ type: "string", start: eol + 1, end: blockEnd, ...flags });
            i = blockEnd;
            continue;
          }
          if (first === '"' || first === "'") {
            const end = quotedEnd(src, at, { escape: first === '"' ? "\\" : null, doubled: first === "'", multiline: true });
            if (end !== -1) {
              spans.push({ type: "string", start: at, end, ...flags });
              i = end;
              continue;
            }
          } else if (!/[[{&*!#\r]/.test(first)) {
            const comment = / #/.exec(src.slice(at, eol));
            const end = comment ? at + comment.index : blockEnd;
            spans.push({ type: "string", start: at, end, ...flags });
            i = end;
            continue;
          }
        }
        i = at;
        continue;
      }
    }
    const c = src[i];
    const boundary = i === 0 || /[\s[{,(]/.test(src[i - 1]);
    let end = i + 1;
    if (c === "#" && boundary) { end = lineEnd(src, i); spans.push({ type: "comment", start: i, end }); }
    else if ((c === '"' || c === "'") && boundary) {
      const close = quotedEnd(src, i, { escape: c === '"' ? "\\" : null, doubled: c === "'" });
      if (close !== -1) { end = close; spans.push({ type: "string", start: i, end }); }
    }
    i = end;
  }
  return spans;
}

function scanPo(src) {
  const spans = [];
  let translated = false;
  let at = 0;
  for (const line of src.split("\n")) {
    const keyword = /^\s*(msg\w+)/.exec(line)?.[1];
    if (keyword) translated = keyword === "msgstr";
    const quote = line.indexOf('"');
    if (translated && quote !== -1 && !line.startsWith("#")) spans.push({ type: "string", keyed: true, start: at + quote, end: at + line.trimEnd().length });
    at += line.length + 1;
  }
  return spans;
}

// Apple .strings: "key" = "value";
function scanStrings(src) {
  return scanCLike(src, ".strings")
    .filter((s) => s.type !== "string" || !sticky(/\s*=/y, src, s.end))
    .map((s) => (s.type === "string" ? { ...s, keyed: true } : s));
}

const CODE_ATTRIBUTE = /^(?:[:@#]|v-|on|bind|class|id$|href$|src$|name$|type$|for$|style$)/i;

// HTML, Vue, Svelte, Astro and XML resource files.
function scanMarkup(src, ext) {
  const spans = [];
  const xml = [".resx", ".xlf", ".xliff"].includes(ext);
  const braces = ext === ".svelte" || ext === ".astro";
  let i = 0;
  const frontMatter = ext === ".astro" && /^---\r?\n[\s\S]*?\n---/.exec(src);
  if (frontMatter) {
    spans.push(...shifted(tokenize(frontMatter[0].slice(3, -3), ".ts"), 3));
    i = frontMatter[0].length;
  }
  // Skips an expression in braces. Falls back to one character when it does not close.
  const expression = (at) => {
    const found = [];
    const from = at + 1 + (/[/#:@]/.test(src[at + 1] ?? "") ? 1 : 0);
    const end = scanJs(src, from, found, { jsx: ext === ".astro", nested: true });
    if (end === -1) return at + 1;
    spans.push(...found);
    return end;
  };

  while (i < src.length) {
    if (src.startsWith("<!--", i)) {
      const end = findEnd(src, "-->", i + 4);
      spans.push({ type: "comment", start: i, end });
      i = end;
      continue;
    }
    if (src[i] === "<" && /[A-Za-z/!?]/.test(src[i + 1] ?? "")) {
      const name = sticky(/<\/?([\w:.-]*)/y, src, i);
      const closing = src[i + 1] === "/";
      i += name[0].length;
      while (i < src.length && src[i] !== ">") {
        if (braces && src[i] === "{") { i = expression(i); continue; }
        const attribute = sticky(/([^\s=>"'{}/]+)\s*=\s*(["'])/y, src, i);
        if (attribute) {
          const at = i + attribute[0].length - 1;
          const end = quotedEnd(src, at, { escape: null, multiline: true });
          if (end === -1) { i = at + 1; continue; }
          if (!xml && !CODE_ATTRIBUTE.test(attribute[1])) spans.push({ type: "string", start: at, end });
          i = end;
          continue;
        }
        i++;
      }
      i++;
      const element = name[1].toLowerCase();
      if (!closing && src[i - 2] !== "/" && !xml && (element === "script" || element === "style")) {
        const close = src.toLowerCase().indexOf(`</${element}`, i);
        const end = close === -1 ? src.length : close;
        spans.push(...shifted(tokenize(src.slice(i, end), element === "script" ? ".ts" : ".scss"), i));
        i = end;
      }
      continue;
    }
    if (!xml && src.startsWith("{{", i)) { i = findEnd(src, "}}", i); continue; }
    if (braces && src[i] === "{") { i = expression(i); continue; }
    const start = i;
    i++;
    while (i < src.length && src[i] !== "<" && !(braces && src[i] === "{") && (xml || !src.startsWith("{{", i))) i++;
    pushText(src, start, i, spans);
  }
  return spans;
}

// ---------------------------------------------------------------------------

const JS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const C_LIKE = new Set([".java", ".kt", ".kts", ".scala", ".cs", ".fs", ".swift", ".go", ".rs", ".m", ".mm", ".c", ".h", ".cc", ".cpp", ".hpp", ".php", ".css", ".scss", ".less", ".proto", ".prisma", ".bicep"]);
const HASH = new Set([".rb", ".sh", ".bash", ".zsh", ".ps1", ".tf", ".hcl", ".toml", ".ini", ".cfg"]);
const MARKUP = new Set([".html", ".vue", ".svelte", ".astro", ".resx", ".xlf", ".xliff"]);

export function tokenize(src, ext, { allValues = false } = {}) {
  let spans;
  if (JS.has(ext)) {
    spans = [];
    scanJs(src, src.startsWith("#!") ? lineEnd(src, 0) : 0, spans, { jsx: ![".ts", ".mts", ".cts"].includes(ext) });
  } else if (C_LIKE.has(ext)) spans = scanCLike(src, ext);
  else if (HASH.has(ext)) spans = scanHash(src, ext);
  else if (MARKUP.has(ext)) spans = scanMarkup(src, ext);
  else if (ext === ".py") spans = scanPython(src);
  else if (ext === ".sql") spans = scanSql(src);
  else if ([".graphql", ".gql", ".graphqls"].includes(ext)) spans = scanGraphql(src);
  else if ([".json", ".arb"].includes(ext)) spans = scanJson(src);
  else if ([".yaml", ".yml"].includes(ext)) spans = scanYaml(src, allValues);
  else if ([".po", ".pot"].includes(ext)) spans = scanPo(src);
  else if (ext === ".strings") spans = scanStrings(src);
  else return null;
  return spans.sort((a, b) => a.start - b.start);
}

// The code of a file as a list of { token, line }, without comments, descriptions and markup text. Each string literal
// is one `""` token whatever it contains. Two versions with equal lists differ only in prose and string contents.
export function codeTokens(src, spans, ext) {
  const out = [];
  const indented = ext === ".py" || ext === ".yaml" || ext === ".yml";
  let line = 1;
  let i = 0;
  let next = 0;
  let lineHasCode = false;
  const newlines = (from, to) => { for (let j = from; j < to; j++) if (src[j] === "\n") { line++; lineHasCode = false; } };
  const add = (token, at) => {
    if (indented && !lineHasCode) out.push({ token: `indent:${at - lineStart(src, at)}`, line });
    lineHasCode = true;
    out.push({ token, line });
  };
  while (i < src.length) {
    const span = spans[next];
    if (span && i >= span.start) {
      if (span.type === "string" && !span.bare) add('""', span.start);
      newlines(i, span.end);
      i = Math.max(i, span.end);
      next++;
      continue;
    }
    if (/\s/.test(src[i])) { newlines(i, i + 1); i++; continue; }
    const limit = span ? span.start : src.length;
    let end = i + 1;
    if (/[\w$]/.test(src[i])) while (end < limit && /[\w$]/.test(src[end])) end++;
    add(src.slice(i, end), i);
    i = end;
  }
  return out;
}
