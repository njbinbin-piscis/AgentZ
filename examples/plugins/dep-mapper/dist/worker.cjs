/**
 * AgentZ Native Plugin Worker (`agentz.dep-mapper`)
 *
 * Speaks NDJSON over stdin/stdout with the Rust host:
 *   host -> worker: { type: "job.run", requestId, jobId, params, grantedPermissions }
 *   worker -> host: { type: "host.call", id, method: "workspace.listFiles" | "workspace.readFile", params }
 *   host -> worker: { type: "host.res", id, ok, result | error }
 *   worker -> host: { type: "job.log", message }
 *   worker -> host: { type: "job.result", result, artifacts }
 */
"use strict";

const readline = require("node:readline");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let callSeq = 0;
const pending = new Map();

function send(frame) {
  process.stdout.write(JSON.stringify(frame) + "\n");
}

function log(message) {
  send({ type: "job.log", message });
}

function callHost(method, params) {
  return new Promise((resolve, reject) => {
    const id = "hc-" + ++callSeq;
    pending.set(id, { resolve, reject });
    send({ type: "host.call", id, method, params: params || {} });
  });
}

function extractSymbols(relPath, content) {
  const lines = content.split(/\r?\n/);
  const found = [];
  const patterns = [
    { kind: "command", re: /#\[tauri::command\]/ },
    { kind: "service", re: /export\s+(?:async\s+)?function\s+([A-Za-z0-9_]+)/ },
    { kind: "service", re: /export\s+(?:default\s+)?class\s+([A-Za-z0-9_]+)/ },
    { kind: "api", re: /\b(?:GET|POST|PUT|DELETE|PATCH)\s+(\/[A-Za-z0-9_{}\/\-.]+)/ },
    { kind: "table", re: /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z0-9_]+)/i },
  ];

  for (let i = 0; i < lines.length && found.length < 4; i++) {
    const line = lines[i];
    if (patterns[0].re.test(line) && i + 1 < lines.length) {
      const fnMatch = lines[i + 1].match(/fn\s+([A-Za-z0-9_]+)/);
      if (fnMatch) {
        found.push({ kind: "api", name: fnMatch[1], line: i + 2 });
        continue;
      }
    }
    for (let p = 1; p < patterns.length; p++) {
      const m = line.match(patterns[p].re);
      if (m && m[1]) {
        found.push({ kind: patterns[p].kind, name: m[1], line: i + 1 });
        break;
      }
    }
  }
  return found;
}

async function runScanWorkspace(params) {
  const subdir = typeof params.subdir === "string" && params.subdir.trim() ? params.subdir.trim() : undefined;
  log("Listing workspace files via host permission proxy...");
  const files = await callHost("workspace.listFiles", { subdir, maxFiles: 250 });

  const candidates = (Array.isArray(files) ? files : [])
    .filter((f) => /\.(ts|tsx|rs|sql|yaml|yml)$/i.test(f.path) && !f.path.includes(".test."))
    .slice(0, 18);

  log(`Scanning ${candidates.length} source file(s) for modules, APIs, and schemas...`);

  const nodes = [];
  const edges = [];
  const evidence = [];

  for (let idx = 0; idx < candidates.length; idx++) {
    const file = candidates[idx];
    let text = "";
    try {
      const readRes = await callHost("workspace.readFile", { path: file.path });
      text = readRes.content || "";
    } catch (e) {
      log(`Skipped ${file.path}: ${e.message}`);
      continue;
    }

    const symbols = extractSymbols(file.path, text);
    const modId = "mod:" + file.path.replace(/[^A-Za-z0-9_-]+/g, "_");
    const shortName = file.path.split("/").pop() || file.path;

    nodes.push({
      id: modId,
      label: shortName,
      kind: file.path.endsWith(".rs") ? "backend" : file.path.endsWith(".sql") ? "database" : "module",
      subtitle: file.path,
      status: "candidate",
      sourceLocation: { path: file.path, line: 1 },
    });

    for (const sym of symbols.slice(0, 2)) {
      const symId = `${sym.kind}:${sym.name}:${sym.line}`;
      nodes.push({
        id: symId,
        label: sym.name,
        kind: sym.kind,
        subtitle: `${file.path}:${sym.line}`,
        status: "candidate",
        sourceLocation: { path: file.path, line: sym.line },
      });
      edges.push({
        id: `e:${modId}->${symId}`,
        from: modId,
        to: symId,
        kind: "defines",
        label: "defines",
      });
      evidence.push({
        id: symId,
        kind: sym.kind,
        symbol: sym.name,
        path: file.path,
        line: sym.line,
      });
    }
  }

  const skillSlug = "workspace-capability-map";
  const topApis = evidence.slice(0, 6).map((e) => `- \`${e.symbol}\` (${e.path}:${e.line})`).join("\n");
  const skillMarkdown = [
    "---",
    `name: ${skillSlug}`,
    "description: Guide the agent through discovered workspace capabilities with verified source references.",
    "version: 0.1.0",
    "tools: []",
    "---",
    "",
    "# Workspace Capability Map (Draft)",
    "",
    "This draft skill was proposed by `agentz.dep-mapper` from scanned workspace evidence.",
    "",
    "## Discovered Entry Points",
    topApis || "- (No entry points matched in the scanned subset)",
    "",
    "## Verification Checklist",
    "1. Confirm business semantics of each mapped symbol in the `.depgraph.json` model.",
    "2. Prefer invoking existing service APIs instead of querying storage directly.",
    "3. Keep credentials out of repository files; reference host-managed connectors.",
    "",
  ].join("\n");

  const artifacts = [
    {
      id: "draft-" + Date.now(),
      kind: "agentz.skillDraft",
      title: "Draft Harness Skill from Workspace Scan",
      summary: `Extracted ${evidence.length} symbol evidence item(s) across ${candidates.length} file(s).`,
      skillSlug,
      skillMarkdown,
    },
  ];

  send({
    type: "job.result",
    result: {
      scannedFiles: candidates.length,
      nodes,
      edges,
      evidence,
    },
    artifacts,
  });
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.type === "host.res") {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    if (msg.ok) entry.resolve(msg.result);
    else entry.reject(new Error(msg.error || "Host capability call failed"));
    return;
  }

  if (msg.type === "job.run") {
    (async () => {
      try {
        if (msg.jobId === "scanWorkspace") {
          await runScanWorkspace(msg.params || {});
        } else {
          send({ type: "job.error", error: `Unknown jobId: ${msg.jobId}` });
        }
      } catch (err) {
        send({ type: "job.error", error: err && err.message ? err.message : String(err) });
      } finally {
        process.exit(0);
      }
    })();
  }
});
