/**
 * Strict validator & document-to-ViewSpec projector for Declarative ViewSpec (v1).
 *
 * Ensures Agent-generated or plugin-emitted ViewSpecs stay within bounded size
 * and typed schemas before the host renders them — zero untrusted script execution.
 */
import type {
  DeclarativeViewSpec,
  SourceLocation,
  ViewSpecBlock,
  ViewSpecGraphEdge,
  ViewSpecGraphNode,
  ViewSpecTreeItem,
} from "./types";

const MAX_BLOCKS = 24;
const MAX_GRAPH_NODES = 400;
const MAX_GRAPH_EDGES = 1200;
const MAX_TABLE_ROWS = 500;

export interface ViewSpecValidationResult {
  ok: true;
  spec: DeclarativeViewSpec;
}

export interface ViewSpecValidationError {
  ok: false;
  error: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function parseSourceLocation(raw: unknown): SourceLocation | undefined {
  if (!isObject(raw)) return undefined;
  const path = asString(raw.path).trim();
  if (!path) return undefined;
  const line = typeof raw.line === "number" && Number.isFinite(raw.line) ? Math.max(1, Math.floor(raw.line)) : undefined;
  const column = typeof raw.column === "number" && Number.isFinite(raw.column) ? Math.max(1, Math.floor(raw.column)) : undefined;
  return { path, line, column };
}

export function validateViewSpec(
  raw: unknown,
): ViewSpecValidationResult | ViewSpecValidationError {
  if (!isObject(raw)) {
    return { ok: false, error: "ViewSpec must be a JSON object" };
  }
  if (raw.version !== 1) {
    return { ok: false, error: `Unsupported ViewSpec version: ${String(raw.version)}` };
  }
  const title = asString(raw.title).trim();
  if (!title) {
    return { ok: false, error: "ViewSpec requires a non-empty `title`" };
  }
  if (!Array.isArray(raw.blocks)) {
    return { ok: false, error: "ViewSpec requires a `blocks` array" };
  }
  if (raw.blocks.length > MAX_BLOCKS) {
    return { ok: false, error: `ViewSpec exceeds max blocks (${MAX_BLOCKS})` };
  }

  const blocks: ViewSpecBlock[] = [];
  for (let i = 0; i < raw.blocks.length; i++) {
    const b = raw.blocks[i];
    if (!isObject(b) || typeof b.kind !== "string") {
      return { ok: false, error: `Block #${i} is invalid` };
    }
    switch (b.kind) {
      case "stats": {
        if (!Array.isArray(b.items)) {
          return { ok: false, error: `stats block #${i} missing items` };
        }
        blocks.push({
          kind: "stats",
          items: b.items.slice(0, 12).filter(isObject).map((it) => ({
            label: asString(it.label),
            value: typeof it.value === "number" ? it.value : asString(it.value),
            tone:
              it.tone === "accent" || it.tone === "success" || it.tone === "warning"
                ? it.tone
                : "neutral",
          })),
        });
        break;
      }
      case "graph": {
        if (!Array.isArray(b.nodes) || !Array.isArray(b.edges)) {
          return { ok: false, error: `graph block #${i} requires nodes and edges arrays` };
        }
        if (b.nodes.length > MAX_GRAPH_NODES) {
          return { ok: false, error: `graph block exceeds ${MAX_GRAPH_NODES} nodes` };
        }
        if (b.edges.length > MAX_GRAPH_EDGES) {
          return { ok: false, error: `graph block exceeds ${MAX_GRAPH_EDGES} edges` };
        }
        const nodes: ViewSpecGraphNode[] = b.nodes.filter(isObject).map((n, idx) => ({
          id: asString(n.id) || `node-${idx}`,
          label: asString(n.label) || asString(n.id) || `Node ${idx + 1}`,
          group: asString(n.group) || undefined,
          subtitle: asString(n.subtitle) || undefined,
          status: asString(n.status) || undefined,
          x: typeof n.x === "number" && Number.isFinite(n.x) ? n.x : undefined,
          y: typeof n.y === "number" && Number.isFinite(n.y) ? n.y : undefined,
          sourceLocation: parseSourceLocation(n.sourceLocation),
          metadata: isObject(n.metadata)
            ? Object.fromEntries(
                Object.entries(n.metadata).filter(
                  ([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean",
                ),
              ) as Record<string, string | number | boolean>
            : undefined,
        }));
        const edges: ViewSpecGraphEdge[] = b.edges.filter(isObject).map((e, idx) => ({
          id: asString(e.id) || `edge-${idx}`,
          from: asString(e.from),
          to: asString(e.to),
          label: asString(e.label) || undefined,
          kind: asString(e.kind) || undefined,
        })).filter((e) => Boolean(e.from && e.to));
        blocks.push({
          kind: "graph",
          id: asString(b.id) || `graph-${i}`,
          title: asString(b.title) || undefined,
          nodes,
          edges,
        });
        break;
      }
      case "table": {
        if (!Array.isArray(b.columns) || !Array.isArray(b.rows)) {
          return { ok: false, error: `table block #${i} requires columns and rows` };
        }
        if (b.rows.length > MAX_TABLE_ROWS) {
          return { ok: false, error: `table block exceeds ${MAX_TABLE_ROWS} rows` };
        }
        blocks.push({
          kind: "table",
          id: asString(b.id) || `table-${i}`,
          title: asString(b.title) || undefined,
          columns: b.columns.map((c) => String(c ?? "")),
          rows: b.rows.filter(isObject).map((r, idx) => ({
            id: asString(r.id) || `row-${idx}`,
            cells: Array.isArray(r.cells) ? r.cells.map((c) => String(c ?? "")) : [],
            sourceLocation: parseSourceLocation(r.sourceLocation),
          })),
        });
        break;
      }
      case "tree": {
        if (!Array.isArray(b.items)) {
          return { ok: false, error: `tree block #${i} requires items` };
        }
        const mapTree = (items: unknown[], depth = 0): ViewSpecTreeItem[] => {
          if (depth > 8) return [];
          return items.filter(isObject).slice(0, 200).map((it, idx) => ({
            id: asString(it.id) || `tree-${depth}-${idx}`,
            label: asString(it.label) || `Item ${idx + 1}`,
            detail: asString(it.detail) || undefined,
            sourceLocation: parseSourceLocation(it.sourceLocation),
            children: Array.isArray(it.children) ? mapTree(it.children, depth + 1) : undefined,
          }));
        };
        blocks.push({
          kind: "tree",
          id: asString(b.id) || `tree-${i}`,
          title: asString(b.title) || undefined,
          items: mapTree(b.items),
        });
        break;
      }
      case "inspector": {
        if (!Array.isArray(b.fields)) {
          return { ok: false, error: `inspector block #${i} requires fields` };
        }
        blocks.push({
          kind: "inspector",
          title: asString(b.title) || undefined,
          fields: b.fields.filter(isObject).slice(0, 64).map((f) => ({
            label: asString(f.label),
            value: String(f.value ?? ""),
            code: Boolean(f.code),
            sourceLocation: parseSourceLocation(f.sourceLocation),
          })),
        });
        break;
      }
      case "actions": {
        if (!Array.isArray(b.items)) {
          return { ok: false, error: `actions block #${i} requires items` };
        }
        blocks.push({
          kind: "actions",
          items: b.items.filter(isObject).slice(0, 16).map((a, idx) => ({
            id: asString(a.id) || `action-${idx}`,
            label: asString(a.label) || "Run",
            jobId: asString(a.jobId) || undefined,
            commandId: asString(a.commandId) || undefined,
            params: isObject(a.params) ? a.params : undefined,
            variant: a.variant === "primary" ? "primary" : "secondary",
          })),
        });
        break;
      }
      default:
        return { ok: false, error: `Unknown ViewSpec block kind: ${b.kind}` };
    }
  }

  return {
    ok: true,
    spec: {
      version: 1,
      title,
      subtitle: asString(raw.subtitle) || undefined,
      blocks,
    },
  };
}

/**
 * Derives a safe host-rendered `DeclarativeViewSpec` from a JSON document that
 * either IS a ViewSpec (`version: 1, blocks: [...]`) or is a graph/ontology
 * document (`nodes: [...], edges: [...]`).
 */
export function deriveViewSpecFromDocument(
  content: string,
  fallbackTitle: string,
): DeclarativeViewSpec | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;

  // 1. Direct ViewSpec document
  if (parsed.version === 1 && Array.isArray(parsed.blocks)) {
    const validated = validateViewSpec(parsed);
    return validated.ok ? validated.spec : null;
  }

  // 2. Graph / Ontology document (`nodes` + `edges`)
  if (Array.isArray(parsed.nodes)) {
    const rawNodes = parsed.nodes.filter(isObject);
    const rawEdges = Array.isArray(parsed.edges) ? parsed.edges.filter(isObject) : [];
    const confirmedCount = rawNodes.filter((n) => n.status === "confirmed").length;
    const candidateCount = rawNodes.filter((n) => n.status === "candidate").length;
    const title = asString(parsed.title) || asString(parsed.name) || fallbackTitle;
    const subtitle = asString(parsed.description) || asString(parsed.domain) || undefined;

    const candidateSpec: DeclarativeViewSpec = {
      version: 1,
      title,
      subtitle,
      blocks: [
        {
          kind: "stats",
          items: [
            { label: "Nodes", value: rawNodes.length, tone: "accent" },
            { label: "Edges", value: rawEdges.length, tone: "neutral" },
            { label: "Confirmed", value: confirmedCount, tone: "success" },
            { label: "Candidates", value: candidateCount, tone: "warning" },
          ],
        },
        {
          kind: "graph",
          id: "document-graph",
          title: "Visual Model",
          nodes: rawNodes.map((n, idx) => ({
            id: asString(n.id) || `n-${idx}`,
            label: asString(n.label) || asString(n.name) || asString(n.id) || `Node ${idx + 1}`,
            group: asString(n.kind) || asString(n.group) || asString(n.layer) || "entity",
            subtitle: asString(n.subtitle) || asString(n.summary) || asString(n.path) || undefined,
            status: asString(n.status) || undefined,
            x: typeof n.x === "number" ? n.x : undefined,
            y: typeof n.y === "number" ? n.y : undefined,
            sourceLocation:
              parseSourceLocation(n.sourceLocation) ??
              (asString(n.path)
                ? {
                    path: asString(n.path),
                    line: typeof n.line === "number" ? n.line : undefined,
                  }
                : undefined),
          })),
          edges: rawEdges
            .map((e, idx) => ({
              id: asString(e.id) || `e-${idx}`,
              from: asString(e.from) || asString(e.source),
              to: asString(e.to) || asString(e.target),
              label: asString(e.label) || asString(e.kind) || undefined,
              kind: asString(e.kind) || undefined,
            }))
            .filter((e) => Boolean(e.from && e.to)),
        },
        {
          kind: "table",
          id: "document-entities",
          title: "Evidence & Mappings",
          columns: ["ID", "Label", "Group", "Status", "Source"],
          rows: rawNodes.map((n, idx) => {
            const loc =
              parseSourceLocation(n.sourceLocation) ??
              (asString(n.path)
                ? {
                    path: asString(n.path),
                    line: typeof n.line === "number" ? n.line : undefined,
                  }
                : undefined);
            return {
              id: asString(n.id) || `r-${idx}`,
              cells: [
                asString(n.id) || `n-${idx}`,
                asString(n.label) || asString(n.name) || "",
                asString(n.kind) || asString(n.group) || "entity",
                asString(n.status) || "confirmed",
                loc ? `${loc.path}${loc.line ? `:${loc.line}` : ""}` : "—",
              ],
              sourceLocation: loc,
            };
          }),
        },
      ],
    };

    const validated = validateViewSpec(candidateSpec);
    return validated.ok ? validated.spec : null;
  }

  return null;
}
