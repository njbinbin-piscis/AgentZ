/**
 * Native host renderer for Declarative ViewSpec (v1).
 *
 * Renders interactive node-edge graphs, tables, trees, stats, inspectors, and
 * action buttons directly in React without executing any untrusted script.
 */
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  DeclarativeViewSpec,
  SourceLocation,
  ViewSpecAction,
  ViewSpecGraphEdge,
  ViewSpecGraphNode,
  ViewSpecTreeItem,
} from "./types";
import "./plugins.css";

interface DeclarativeViewRendererProps {
  spec: DeclarativeViewSpec;
  onOpenLocation?: (loc: SourceLocation) => void;
  onRunAction?: (action: ViewSpecAction) => void;
}

const NODE_W = 176;
const NODE_H = 56;

function layoutGraphNodes(
  nodes: ViewSpecGraphNode[],
): Array<ViewSpecGraphNode & { px: number; py: number }> {
  const cols = Math.max(1, Math.min(4, Math.ceil(Math.sqrt(nodes.length || 1))));
  return nodes.map((n, idx) => {
    const col = idx % cols;
    const row = Math.floor(idx / cols);
    return {
      ...n,
      px: typeof n.x === "number" ? n.x : 32 + col * (NODE_W + 52),
      py: typeof n.y === "number" ? n.y : 32 + row * (NODE_H + 54),
    };
  });
}

function GraphBlock({
  title,
  nodes,
  edges,
  onOpenLocation,
}: {
  title?: string;
  nodes: ViewSpecGraphNode[];
  edges: ViewSpecGraphEdge[];
  onOpenLocation?: (loc: SourceLocation) => void;
}) {
  const { t } = useTranslation();
  const [selectedId, setSelectedId] = useState<string | null>(nodes[0]?.id ?? null);
  const positioned = useMemo(() => layoutGraphNodes(nodes), [nodes]);
  const nodeById = useMemo(
    () => new Map(positioned.map((n) => [n.id, n])),
    [positioned],
  );
  const selected = (selectedId ? nodeById.get(selectedId) : null) ?? positioned[0] ?? null;

  const width = Math.max(
    640,
    ...positioned.map((n) => n.px + NODE_W + 40),
  );
  const height = Math.max(
    280,
    ...positioned.map((n) => n.py + NODE_H + 40),
  );

  return (
    <div className="azp-block">
      {title && <div className="azp-block-title">{title}</div>}
      <div className="azp-graph-shell">
        <div className="azp-graph-canvas-wrap">
          <svg
            className="azp-graph-svg"
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
          >
            <defs>
              <marker
                id="azp-arrow"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" className="azp-edge-arrow" />
              </marker>
            </defs>
            {edges.map((edge) => {
              const from = nodeById.get(edge.from);
              const to = nodeById.get(edge.to);
              if (!from || !to) return null;
              const x1 = from.px + NODE_W / 2;
              const y1 = from.py + NODE_H / 2;
              const x2 = to.px + NODE_W / 2;
              const y2 = to.py + NODE_H / 2;
              const mx = (x1 + x2) / 2;
              const my = (y1 + y2) / 2;
              return (
                <g key={edge.id}>
                  <line
                    x1={x1}
                    y1={y1}
                    x2={x2}
                    y2={y2}
                    className="azp-edge-line"
                    markerEnd="url(#azp-arrow)"
                  />
                  {edge.label && (
                    <text x={mx} y={my - 4} textAnchor="middle" className="azp-edge-label">
                      {edge.label}
                    </text>
                  )}
                </g>
              );
            })}
            {positioned.map((node) => {
              const active = selected?.id === node.id;
              return (
                <g
                  key={node.id}
                  transform={`translate(${node.px}, ${node.py})`}
                  className={`azp-node${active ? " active" : ""}`}
                  onClick={() => setSelectedId(node.id)}
                  style={{ cursor: "pointer" }}
                >
                  <rect
                    width={NODE_W}
                    height={NODE_H}
                    rx={8}
                    className={`azp-node-rect status-${node.status ?? "confirmed"}`}
                  />
                  <text x={12} y={22} className="azp-node-title">
                    {node.label.length > 22 ? `${node.label.slice(0, 21)}…` : node.label}
                  </text>
                  <text x={12} y={40} className="azp-node-sub">
                    {(node.group ? `[${node.group}] ` : "") +
                      (node.subtitle
                        ? node.subtitle.length > 20
                          ? `${node.subtitle.slice(0, 19)}…`
                          : node.subtitle
                        : node.id)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
        {selected && (
          <div className="azp-graph-inspector">
            <div className="azp-inspector-heading">{selected.label}</div>
            <div className="azp-inspector-meta">
              <span>{selected.id}</span>
              {selected.group && <span className="azp-badge">{selected.group}</span>}
              {selected.status && <span className="azp-badge">{selected.status}</span>}
            </div>
            {selected.subtitle && <div className="azp-inspector-sub">{selected.subtitle}</div>}
            {selected.sourceLocation && onOpenLocation && (
              <button
                type="button"
                className="azp-btn azp-btn-primary"
                onClick={() => onOpenLocation(selected.sourceLocation!)}
              >
                {t("nativePlugins.openSource")} ({selected.sourceLocation.path}
                {selected.sourceLocation.line ? `:${selected.sourceLocation.line}` : ""})
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function TreeBranch({
  items,
  depth = 0,
  onOpenLocation,
}: {
  items: ViewSpecTreeItem[];
  depth?: number;
  onOpenLocation?: (loc: SourceLocation) => void;
}) {
  return (
    <ul className="azp-tree-list" style={{ paddingLeft: depth === 0 ? 0 : 16 }}>
      {items.map((item) => (
        <li key={item.id} className="azp-tree-item">
          <div className="azp-tree-row">
            <span className="azp-tree-label">{item.label}</span>
            {item.detail && <span className="azp-tree-detail">{item.detail}</span>}
            {item.sourceLocation && onOpenLocation && (
              <button
                type="button"
                className="azp-link-btn"
                onClick={() => onOpenLocation(item.sourceLocation!)}
              >
                {item.sourceLocation.path}
                {item.sourceLocation.line ? `:${item.sourceLocation.line}` : ""}
              </button>
            )}
          </div>
          {item.children && item.children.length > 0 && (
            <TreeBranch items={item.children} depth={depth + 1} onOpenLocation={onOpenLocation} />
          )}
        </li>
      ))}
    </ul>
  );
}

export default function DeclarativeViewRenderer({
  spec,
  onOpenLocation,
  onRunAction,
}: DeclarativeViewRendererProps) {
  return (
    <div className="azp-declarative-root">
      <div className="azp-declarative-header">
        <div className="azp-declarative-title">{spec.title}</div>
        {spec.subtitle && <div className="azp-declarative-sub">{spec.subtitle}</div>}
      </div>

      {spec.blocks.map((block, idx) => {
        if (block.kind === "stats") {
          return (
            <div key={`stats-${idx}`} className="azp-stats-grid">
              {block.items.map((item, sIdx) => (
                <div key={sIdx} className={`azp-stat-card tone-${item.tone ?? "neutral"}`}>
                  <div className="azp-stat-label">{item.label}</div>
                  <div className="azp-stat-value">{item.value}</div>
                </div>
              ))}
            </div>
          );
        }
        if (block.kind === "actions") {
          return (
            <div key={`actions-${idx}`} className="azp-actions-row">
              {block.items.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  className={`azp-btn ${act.variant === "primary" ? "azp-btn-primary" : "azp-btn-secondary"}`}
                  onClick={() => onRunAction?.(act)}
                >
                  {act.label}
                </button>
              ))}
            </div>
          );
        }
        if (block.kind === "graph") {
          return (
            <GraphBlock
              key={block.id}
              title={block.title}
              nodes={block.nodes}
              edges={block.edges}
              onOpenLocation={onOpenLocation}
            />
          );
        }
        if (block.kind === "table") {
          return (
            <div key={block.id} className="azp-block">
              {block.title && <div className="azp-block-title">{block.title}</div>}
              <div className="azp-table-wrap">
                <table className="azp-table">
                  <thead>
                    <tr>
                      {block.columns.map((col, cIdx) => (
                        <th key={cIdx}>{col}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row) => (
                      <tr
                        key={row.id}
                        className={row.sourceLocation && onOpenLocation ? "clickable" : undefined}
                        onClick={() => {
                          if (row.sourceLocation && onOpenLocation) {
                            onOpenLocation(row.sourceLocation);
                          }
                        }}
                      >
                        {row.cells.map((cell, cIdx) => (
                          <td key={cIdx}>{cell}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          );
        }
        if (block.kind === "tree") {
          return (
            <div key={block.id} className="azp-block">
              {block.title && <div className="azp-block-title">{block.title}</div>}
              <TreeBranch items={block.items} onOpenLocation={onOpenLocation} />
            </div>
          );
        }
        if (block.kind === "inspector") {
          return (
            <div key={`insp-${idx}`} className="azp-block">
              {block.title && <div className="azp-block-title">{block.title}</div>}
              <div className="azp-inspector-list">
                {block.fields.map((field, fIdx) => (
                  <div key={fIdx} className="azp-inspector-field">
                    <span className="azp-inspector-label">{field.label}</span>
                    <span className={field.code ? "azp-inspector-code" : "azp-inspector-val"}>
                      {field.value}
                    </span>
                    {field.sourceLocation && onOpenLocation && (
                      <button
                        type="button"
                        className="azp-link-btn"
                        onClick={() => onOpenLocation(field.sourceLocation!)}
                      >
                        {field.sourceLocation.path}
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        }
        return null;
      })}
    </div>
  );
}
