#!/usr/bin/env node
// dual-review — render findings.json into report.html (the artifact page).
//
//   render-report.mjs <cacheDir>                    write report.html, page/index.html and, for a PR,
//                                                   pr-report.html; print the title, description
//                                                   and any page to update
//   render-report.mjs <cacheDir> --save-url <url>   record the published artifact URL

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { count, formatLocation, SEVERITIES } from "./findings.mjs";
import { readState, writeState } from "./state.mjs";

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const cacheDir = argv[0] && !argv[0].startsWith("-") ? path.resolve(argv[0]) : null;
if (!cacheDir) {
  console.error("usage: render-report.mjs <cacheDir> [--save-url <url>]");
  process.exit(2);
}
const meta = JSON.parse(fs.readFileSync(path.join(cacheDir, "meta.json"), "utf8"));

const saveIndex = argv.indexOf("--save-url");
if (saveIndex !== -1) {
  const url = argv[saveIndex + 1];
  if (!url) {
    console.error("--save-url requires a URL");
    process.exit(2);
  }
  writeState(meta.paths.state, { ...readState(meta.paths.state), url });
  console.log(`Recorded artifact URL in ${meta.paths.state}`);
  process.exit(0);
}

const data = JSON.parse(fs.readFileSync(meta.paths.findings, "utf8"));
const template = fs.readFileSync(path.join(SKILL_DIR, "templates", "report.html"), "utf8");

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function inline(text) {
  return esc(text)
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>");
}

// Minimal Markdown for the raw reviews: headings (demoted under the page's own), lists, paragraphs,
// fenced code, inline code/bold/italic. Everything is escaped first.
function markdown(source) {
  const out = [];
  let para = [];
  let list = null;
  let code = null;
  const flushPara = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<ul>${list.map((item) => `<li>${inline(item)}</li>`).join("")}</ul>`);
    list = null;
  };
  for (const raw of source.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("```")) {
      if (code !== null) {
        out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
        code = null;
      } else {
        flushPara();
        flushList();
        code = [];
      }
      continue;
    }
    if (code !== null) {
      code.push(raw);
      continue;
    }
    const heading = raw.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      flushPara();
      flushList();
      const level = Math.min(heading[1].length + 2, 6);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      continue;
    }
    const item = raw.match(/^\s*[-*]\s+(.*)$/);
    if (item) {
      flushPara();
      (list ??= []).push(item[1]);
      continue;
    }
    if (!raw.trim()) {
      flushPara();
      flushList();
      continue;
    }
    flushList();
    para.push(raw.trim());
  }
  flushPara();
  flushList();
  if (code !== null) out.push(`<pre><code>${esc(code.join("\n"))}</code></pre>`);
  return out.join("\n");
}

const repoName = meta.repo ? meta.repo.split("/")[1] : path.basename(meta.repoRoot);
const isPr = meta.mode === "pr";
const title = isPr ? `${repoName} #${meta.prNumber} review` : `${repoName} ${meta.headRef} review`;
const description = data.summary.split(/(?<=\.)\s+/)[0] || `Dual review of ${title}`;
const canLink = Boolean(meta.repo) && meta.mode !== "working-tree";

function blobLink({ file, line, startLine }) {
  if (!canLink || !file) return null;
  const range = startLine ? `L${startLine}-L${line}` : `L${line}`;
  return `https://github.com/${meta.repo}/blob/${meta.headSha}/${file.split("/").map(encodeURIComponent).join("/")}#${range}`;
}

function externalLink(href, html) {
  return `<a href="${esc(href)}" target="_blank" rel="noopener">${html}</a>`;
}

function findingLocations(finding) {
  return finding.file ? [finding, ...finding.otherLocations] : [];
}

function locationHtml(finding) {
  const located = findingLocations(finding);
  if (located.length === 0) {
    return /^(n\/a)?$/i.test(finding.location) ? "" : `<div class="loc">${esc(finding.location)}</div>`;
  }
  const items = located.map((location) => {
    const href = blobLink(location);
    const text = esc(formatLocation(location));
    return `<span>${href ? externalLink(href, text) : text}</span>`;
  });
  return `<div class="loc">${items.join("")}</div>`;
}

// What "Copy as prompt" puts on the clipboard: enough for a coding agent that has only the checkout.
function fixPrompt(finding) {
  const located = findingLocations(finding).map(formatLocation);
  const where = located.length ? located.join(", ") : finding.location;
  return [
    `A code review of ${meta.repo ?? repoName} ${isPr ? `PR #${meta.prNumber} (${meta.headRef})` : meta.headRef} at ${short(meta.headSha)} raised this ${finding.severity} finding. Check it against the current code. If it holds, fix it; if not, say why.`,
    "",
    `Finding: ${finding.title}`,
    ...(where && !/^n\/a$/i.test(where) ? [`Location: ${where}`] : []),
    `Impact: ${finding.impact}`,
    `Recommendation: ${finding.recommendation}`,
  ].join("\n");
}

const SOURCE_LABELS = {
  confirmed: "confirmed by both",
  disputed: "disputed",
  "claude-only": "Claude only",
  "gpt-only": "GPT only",
};

// Severities that the synthesis changed, such as "GPT major → minor. <reason>".
function severityChangeHtml(finding) {
  const changed = [...finding.raisedAs.matchAll(/(Claude|GPT)\W+(blocker|major|minor|nit)/gi)].filter(
    ([, , raised]) => raised.toLowerCase() !== finding.severity,
  );
  if (changed.length === 0) return "";
  const raised = changed.map(([, who, severity]) => `${who} ${severity.toLowerCase()}`).join(", ");
  return `<dt>Severity</dt><dd>${esc(raised)} → ${esc(finding.severity)}${finding.severityReason ? `. ${inline(finding.severityReason)}` : ""}</dd>`;
}

function detailHtml(finding) {
  const rows = [
    finding.impact ? `<dt>Impact</dt><dd>${inline(finding.impact)}</dd>` : "",
    finding.recommendation ? `<dt>Fix</dt><dd>${inline(finding.recommendation)}</dd>` : "",
    severityChangeHtml(finding),
  ].join("");
  return `${rows ? `<dl class="detail">${rows}</dl>` : ""}
<button type="button" class="copy" data-prompt="${esc(fixPrompt(finding))}">Copy as prompt</button>`;
}

function findingHtml(finding, collapsed) {
  const label = SOURCE_LABELS[finding.source];
  const status = data.previousSha && finding.status ? `<span class="status">${finding.status === "new" ? "New" : "Still open"}</span>` : "";
  const source = `${status}${label ? `<span class="src src-${esc(finding.source)}">${label}</span>` : ""}`;
  const cls = `finding sev-${esc(finding.severity)}`;
  if (collapsed) {
    const [first, ...rest] = findingLocations(finding);
    const where = first ? `<span class="where">${esc(formatLocation(first))}${rest.length ? ` +${rest.length}` : ""}</span>` : "";
    return `<li><details class="${cls}"><summary><span class="sum"><b>${inline(finding.title)}</b>${where}</span></summary>
<div class="details-body"><span class="tags">${source}</span>
${locationHtml(finding)}
${detailHtml(finding)}</div></details></li>`;
  }
  return `<li><article class="${cls}">
<header><h3>${inline(finding.title)}</h3><span class="tags">${source}</span></header>
${locationHtml(finding)}
${detailHtml(finding)}
</article></li>`;
}

function findingList(items, collapsed = false) {
  return `<ol class="findings">${items.map((f) => findingHtml(f, collapsed)).join("\n")}</ol>`;
}

// ---- header
const short = (sha) => (sha ? sha.slice(0, 7) : "—");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const mono = (text) => `<span class="mono">${esc(text)}</span>`;
let gptUsage = null;
try {
  gptUsage = JSON.parse(fs.readFileSync(meta.paths.gptUsage, "utf8"));
} catch {}
const gptSkipped = data.reviewers.gpt.skipped;
const kicker = isPr
  ? externalLink(meta.prUrl, `${esc(repoName)} #${meta.prNumber}`)
  : `${esc(repoName)} · ${meta.mode === "working-tree" ? "working tree" : "branch"}`;
const heading = isPr ? esc(meta.prTitle || `Pull request #${meta.prNumber}`) : esc(meta.headRef);
const metaItems = [
  `${mono(meta.headRef)} → ${mono(meta.baseRef)}`,
  `${mono(short(meta.headSha))}${meta.mode === "working-tree" ? " + uncommitted" : ""}`,
  plural(meta.changedFiles.length, "file"),
  ...(isPr && meta.priorCommentCount ? [plural(meta.priorCommentCount, "prior comment")] : []),
  esc(new Date(data.generatedAt).toLocaleString("en-AU", { dateStyle: "medium", timeStyle: "short" })),
];

// The first sentence leads; the rest follows as body text.
const [lead, ...restOfSummary] = (data.summary || "No summary was produced.").split(/(?<=[.!?])\s+(?=[A-Z`])/);

// ---- counts
// A finding still open from the previous run stays in view although it is not posted again.
const isVisible = (f) => f.bucket !== "already-raised" || f.status === "still-open";
const visible = data.findings.filter(isVisible);
const alreadyRaised = data.findings.filter((f) => !isVisible(f));
const groups = [...SEVERITIES, "unclassified"]
  .map((severity) => ({ severity, items: visible.filter((f) => f.severity === severity) }))
  .filter(({ items }) => items.length > 0);
const src = count(visible, "source", Object.keys(SOURCE_LABELS));
const agreement = [
  ...Object.entries(SOURCE_LABELS).map(([source, label]) => [src[source], label]),
  [alreadyRaised.length, "already raised"],
]
  .filter(([n]) => n > 0)
  .map(([n, label]) => `${n} ${label}`)
  .join(" · ");
const countsHtml = data.findings.length
  ? `<div class="counts">${groups
      .map(({ severity, items }) => `<a class="sev-${severity}" href="#${severity}"><b>${items.length}</b> ${severity}</a>`)
      .join("")}<span class="agreement">${agreement}</span></div>`
  : "";

const stillOpen = visible.filter((f) => f.status === "still-open").length;
const sinceHtml = data.previousSha
  ? `<p class="since">Since ${mono(short(data.previousSha))}: ${visible.length - stillOpen} new · ${stillOpen} still open · ${data.closed.length} closed</p>`
  : "";

// ---- sections
const sections = groups
  .map(
    ({ severity, items }) =>
      `<h2 id="${severity}">${severity[0].toUpperCase()}${severity.slice(1)} <span class="count">${items.length}</span></h2>\n${findingList(items, severity === "nit")}`,
  )
  .join("\n");

const emptyState =
  visible.length === 0
    ? `<div class="empty">No findings cleared the bar${alreadyRaised.length ? ` beyond ${alreadyRaised.length} already raised on the PR` : ""}.</div>`
    : "";

const alreadyRaisedHtml = alreadyRaised.length
  ? `<details><summary>Already raised on the PR <span class="count">${alreadyRaised.length}</span></summary><div class="details-body">${findingList(alreadyRaised)}</div></details>`
  : "";

function listDetails(label, items) {
  if (items.length === 0) return "";
  return `<details><summary>${esc(label)} <span class="count">${items.length}</span></summary><div class="details-body"><div class="md"><ul>${items.map((item) => `<li>${inline(item)}</li>`).join("")}</ul></div></div></details>`;
}

function reviewerDetails(label, reviewer, file) {
  if (!reviewer.present) {
    return `<details><summary>${esc(label)} <span class="count">skipped</span></summary><div class="details-body"><p class="md">${esc(reviewer.skipped?.reason ?? "The review did not run.")}</p></div></details>`;
  }
  const raw = fs.readFileSync(file, "utf8");
  const total = reviewer.structured ? plural(reviewer.findings.length, "finding") : "raw";
  return `<details><summary>${esc(label)} <span class="count">${total}</span></summary><div class="details-body"><div class="md">${markdown(raw)}</div></div></details>`;
}

const rawReviews = [
  reviewerDetails("Claude review", data.reviewers.claude, meta.paths.claude),
  reviewerDetails(`GPT review · ${meta.gptModel}`, data.reviewers.gpt, meta.paths.gpt),
].join("\n");

const filesHtml = `<details><summary>Changed files <span class="count">${meta.changedFiles.length}</span></summary><div class="details-body"><ul class="files">${meta.changedFiles
  .map((f) => `<li>${esc(f)}</li>`)
  .join("")}</ul></div></details>`;

const usage = gptUsage
  ? ` (${Math.round(gptUsage.input / 1000)}k tokens in, ${(gptUsage.output / 1000).toFixed(1)}k out, ${Math.round(gptUsage.elapsedSeconds)}s)`
  : "";
const reviewers = `Claude${meta.claudeModel ? ` (${esc(meta.claudeModel)})` : ""} and ${mono(meta.gptModel)} via ${esc(meta.gptBackend ?? "opencode")}${gptSkipped ? " (skipped)" : esc(usage)}`;
const rerun = `/dual-review${isPr ? ` ${meta.prNumber}` : meta.mode === "working-tree" ? " --working-tree" : ` ${meta.headRef}`} --force`;

// The PR version leaves out the raw reviews and the dropped findings: PR readers get only the
// consolidated result.
const renderContent = ({ forPr }) => `
<header>
  <p class="kicker">${kicker}</p>
  <h1>${heading}</h1>
  <ul class="meta">${metaItems.map((item) => `<li>${item}</li>`).join("")}</ul>
  ${gptSkipped ? `<div class="notice">GPT review skipped — ${esc(gptSkipped.reason ?? "unknown reason")}. This synthesis is Claude-only.</div>` : ""}
</header>
<p class="lead">${inline(lead)}</p>
${restOfSummary.length ? `<p class="summary">${inline(restOfSummary.join(" "))}</p>` : ""}
${countsHtml}
${sinceHtml}
${sections}
${emptyState}
<h2>Context</h2>
${alreadyRaisedHtml}
${listDetails(`Closed since ${short(data.previousSha)}`, data.closed)}
${forPr ? "" : `${listDetails("Dropped by the synthesis", data.dropped)}\n${rawReviews}`}
${filesHtml}
<footer class="foot">Reviewed by ${reviewers}.<br>Run <code>${esc(rerun)}</code> to refresh both reviews.</footer>
`;

// Replacer functions, because review text can contain replacement patterns such as $&.
const renderHtml = (options) =>
  template.replace("{{TITLE}}", () => esc(title)).replace("{{CONTENT}}", () => renderContent(options));
const html = renderHtml({ forPr: false });
fs.writeFileSync(meta.paths.report, html);

// The same page as a complete document, for a publishing tool that does not add the skeleton.
function completeDocument(source, extraHead = "") {
  const headEnd = source.indexOf("</style>") + "</style>".length;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${source.slice(0, headEnd).replace("</title>", () => `</title>${extraHead}`)}
</head>
<body>${source.slice(headEnd)}</body>
</html>
`;
}

const page = path.join(meta.cacheDir, "page", "index.html");
const search = "Code review report. Lists findings by severity with their location, impact and fix, a merge verdict, and the full text of both model reviews.";
fs.mkdirSync(path.dirname(page), { recursive: true });
fs.writeFileSync(page, completeDocument(html, `\n<meta name="claude:search" content="${search}">`));
if (isPr) fs.writeFileSync(path.join(meta.cacheDir, "pr-report.html"), completeDocument(renderHtml({ forPr: true })));
console.log(JSON.stringify({ report: meta.paths.report, page, title, description, url: readState(meta.paths.state).url }, null, 2));
