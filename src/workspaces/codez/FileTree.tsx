import {
  useState, useCallback, useRef, useEffect, useMemo, createContext, useContext,
  type Ref, type MutableRefObject,
} from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ideApi } from "../../services/tauri/ide";
import { confirmDialog } from "../../services/tauri/confirm";
import { extensionService } from "../../extensions/extensionService";
import type { FileNode } from "./types";
import FileIcon from "./FileIcon";
import {
  arePathsInSameDirectory,
  canDropInto,
  normalizeTreePath,
} from "./fileTreeUtils";

/** Context for expand-all / collapse-all and per-node expanded state. */
const ExpandedPathsCtx = createContext<{
  expandedPaths: Set<string>;
  togglePath: (path: string) => void;
}>({
  expandedPaths: new Set(),
  togglePath: () => {},
});

/** Collect all directory paths in the tree. */
export function collectAllDirPaths(nodes: FileNode[]): string[] {
  const out: string[] = [];
  const walk = (list: FileNode[]) => {
    for (const n of list) {
      if (n.is_dir) {
        out.push(n.path);
        if (n.children) walk(n.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/** Default expanded dirs: first two levels + ancestors of focus path. */
export function defaultExplorerExpanded(
  nodes: FileNode[],
  focusPath: string | null,
): Set<string> {
  const set = new Set<string>();
  const walk = (list: FileNode[], depth: number) => {
    for (const n of list) {
      if (n.is_dir) {
        if (depth < 2) set.add(n.path);
        if (n.children) walk(n.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  if (focusPath) {
    const sep = focusPath.includes("\\") ? "\\" : "/";
    const parts = focusPath.split(sep);
    let acc = "";
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}${sep}${parts[i]}` : parts[i];
      if (acc) set.add(acc);
    }
  }
  return set;
}

/** Right-click context menu position + the path that was right-clicked. */
export interface FileTreeContextMenu {
  x: number;
  y: number;
  /** Path of the node that was right-clicked (`""` when `isRoot` is true). */
  targetPath: string;
  isDir: boolean;
  /** True when right-clicking empty space outside any tree node (project root). */
  isRoot?: boolean;
}

export interface FileTreeClipboard {
  mode: "cut" | "copy";
  paths: string[];
}

interface ActiveDragState {
  paths: string[];
  primaryName: string;
  x: number;
  y: number;
  copyMode: boolean;
  /** Target directory (`""` = project root, `null` = outside tree or invalid). */
  dropTargetDir: string | null;
  dropValid: boolean;
}

interface PendingDragState {
  startX: number;
  startY: number;
  paths: string[];
  primaryName: string;
  ctrlAtStart: boolean;
}

const DRAG_THRESHOLD_PX = 5;
const HOVER_EXPAND_DELAY_MS = 600;

interface FileTreeProps {
  nodes: FileNode[];
  activePath: string | null;
  /** Set of all currently selected paths (Ctrl/Cmd/Shift multi-select). */
  selectedPaths: Set<string>;
  /** Paths currently on the clipboard with mode="cut" (dimmed in tree). */
  cutPaths?: ReadonlySet<string>;
  gitModified: Set<string>;
  gitAdded: Set<string>;
  projectDir: string | null;
  onFileClick: (node: FileNode) => void;
  onRefresh: () => void;
  /** Whether hidden/ignored entries (dot dirs, .gitignore'd, build dirs) are listed. */
  showHidden?: boolean;
  onToggleShowHidden?: () => void;
  onSelect: (path: string, opts: { multi: boolean; range?: boolean }) => void;
  onClearSelection?: () => void;
  onContextMenu: (menu: FileTreeContextMenu) => void;
  /** Handle moving or copying dragged paths into `targetDir` (`""` = project root). */
  onTransferPaths?: (
    sources: string[],
    targetDir: string,
    mode: "move" | "copy",
  ) => Promise<void> | void;
  /** Optional ref to the scrollable tree root (for context-menu actions). */
  containerRef?: Ref<HTMLDivElement>;
  /** Persisted set of expanded directory paths. */
  expandedPaths: Set<string>;
  onExpandedPathsChange: (paths: Set<string>) => void;
  depth?: number;
}

/** Inline creation state: which parent dir, creating file vs dir */
interface CreatingState {
  /** Parent directory relative to project root (empty string = project root). */
  parentPath: string;
  isDir: boolean;
}

/** Join project root with a tree-relative path for Tauri `ide_file_action` / read / write. */
export function joinProjectPath(projectDir: string, relativePath: string): string {
  const root = projectDir.replace(/[/\\]+$/, "");
  // An already-absolute path (`D:/…`, `D:\…`, `/…`, `\\host\…`) must never
  // be re-joined onto the root — that produced `D:\root/D:/root/file`.
  const normalized = relativePath.replace(/\\/g, "/");
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("/")) {
    return relativePath;
  }
  const rel = relativePath.replace(/^[/\\]+/, "");
  if (!rel) return root;
  const sep = root.includes("\\") ? "\\" : "/";
  const relWithSep = sep === "\\" ? rel.replace(/\//g, "\\") : rel.replace(/\\/g, "/");
  return `${root}${sep}${relWithSep}`;
}

function basenameFromPath(path: string): string {
  const sep = path.includes("\\") ? "\\" : "/";
  const i = path.lastIndexOf(sep);
  return i >= 0 ? path.slice(i + 1) : path;
}

/** Parent directory for inline create from a context-menu target. */
export function parentPathForCreate(targetPath: string, isDir: boolean): string {
  if (!targetPath) return "";
  if (isDir) return targetPath;
  const sep = targetPath.includes("\\") ? "\\" : "/";
  const lastSep = targetPath.lastIndexOf(sep);
  return lastSep > 0 ? targetPath.substring(0, lastSep) : "";
}

/** Inline rename state: the node currently being renamed. */
interface RenamingState {
  path: string;
  name: string;
  isDir: boolean;
}

// ─── Inline name input (used for both create + rename) ──────────────────

function InlineInput({
  depth,
  isDir,
  initialValue,
  onCommit,
  onCancel,
}: {
  depth: number;
  isDir: boolean;
  initialValue?: string;
  onCommit: (name: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialValue ?? "");

  useEffect(() => {
    requestAnimationFrame(() => {
      ref.current?.focus();
      if (initialValue) {
        // Select the filename (without extension) for rename UX parity with VS Code
        const dot = initialValue.lastIndexOf(".");
        ref.current?.setSelectionRange(0, dot > 0 ? dot : initialValue.length);
      }
    });
  }, [initialValue]);

  const commit = () => {
    const trimmed = value.trim();
    if (trimmed && trimmed !== initialValue) onCommit(trimmed);
    else onCancel();
  };

  return (
    <div
      className={`file-tree-item file-tree-inline-input ${isDir ? "dir" : "file"}`}
      style={{ paddingLeft: 8 + depth * 12 }}
      onClick={(e) => e.stopPropagation()}
    >
      <span className="icon">
        <FileIcon isDir={isDir} />
      </span>
      <input
        ref={ref}
        className="file-tree-name-input"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(); }
          else if (e.key === "Escape") { e.preventDefault(); onCancel(); }
        }}
        onBlur={commit}
        spellCheck={false}
        autoComplete="off"
      />
    </div>
  );
}

// ─── Tree node ──────────────────────────────────────────────────────────

function TreeNode({
  node,
  activePath,
  selectedPaths,
  cutPaths,
  gitModified,
  gitAdded,
  onFileClick,
  onSelect,
  onContextMenu,
  depth,
  creating,
  renaming,
  onCommitCreate,
  onCancelCreate,
  onStartRename,
  onCommitRename,
  onCancelRename,
  canDragSelection,
  draggingPaths,
  dropTargetDirNorm,
  didDragRef,
  onNodePointerDown,
}: {
  node: FileNode;
  activePath: string | null;
  selectedPaths: Set<string>;
  cutPaths?: ReadonlySet<string>;
  gitModified: Set<string>;
  gitAdded: Set<string>;
  onFileClick: (node: FileNode) => void;
  onSelect: (path: string, opts: { multi: boolean; range?: boolean }) => void;
  onContextMenu: (menu: FileTreeContextMenu) => void;
  depth: number;
  creating: CreatingState | null;
  renaming: RenamingState | null;
  onCommitCreate: (name: string) => void;
  onCancelCreate: () => void;
  onStartRename: (path: string) => void;
  onCommitRename: (name: string) => void;
  onCancelRename: () => void;
  canDragSelection: boolean;
  draggingPaths: ReadonlySet<string> | null;
  dropTargetDirNorm: string | null;
  didDragRef: MutableRefObject<boolean>;
  onNodePointerDown: (node: FileNode, e: React.PointerEvent) => void;
}) {
  const isCreateTarget = creating != null && creating.parentPath === node.path;
  const isRenaming = renaming?.path === node.path;
  const { expandedPaths, togglePath } = useContext(ExpandedPathsCtx);
  const expanded = node.is_dir && expandedPaths.has(node.path);

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (didDragRef.current) {
        didDragRef.current = false;
        return;
      }
      const multi = e.ctrlKey || e.metaKey;
      const range = e.shiftKey;
      onSelect(node.path, { multi, range });
      if (!multi && !range) {
        if (node.is_dir) {
          togglePath(node.path);
        } else {
          onFileClick(node);
        }
      }
    },
    [didDragRef, node, onFileClick, onSelect, togglePath],
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      // If the right-clicked node isn't in the current selection,
      // make it the sole selection (VS Code behavior).
      if (!selectedPaths.has(node.path)) {
        onSelect(node.path, { multi: false });
      }
      onContextMenu({ x: e.clientX, y: e.clientY, targetPath: node.path, isDir: node.is_dir });
    },
    [node.is_dir, node.path, selectedPaths, onSelect, onContextMenu],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (isRenaming) return;
      onNodePointerDown(node, e);
    },
    [isRenaming, node, onNodePointerDown],
  );

  const isActive = node.path === activePath;
  const isSelected = selectedPaths.has(node.path);
  const isCut = cutPaths?.has(node.path) ?? false;
  const isModified = gitModified.has(node.path);
  const isAdded = gitAdded.has(node.path);
  const isDraggingSource = draggingPaths?.has(node.path) ?? false;
  const isDropTarget =
    node.is_dir &&
    dropTargetDirNorm !== null &&
    dropTargetDirNorm !== "" &&
    normalizeTreePath(node.path) === dropTargetDirNorm;
  const dragDisabled = isSelected && selectedPaths.size > 1 && !canDragSelection;

  const classNames = [
    "file-tree-item",
    node.is_dir ? "dir" : "file",
    isActive ? "active" : "",
    isSelected && !isActive ? "selected" : "",
    isCut ? "cut" : "",
    isDraggingSource ? "dragging" : "",
    isDropTarget ? "drop-target" : "",
    isModified ? "git-modified" : "",
    isAdded ? "git-added" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div>
      <div
        className={classNames}
        style={{ paddingLeft: 8 + depth * 12 }}
        data-tree-path={node.path}
        data-tree-is-dir={node.is_dir ? "true" : "false"}
        data-drag-disabled={dragDisabled ? "true" : undefined}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        onPointerDown={handlePointerDown}
        title={node.path}
      >
        <span className="icon">
          <FileIcon name={node.name} isDir={node.is_dir} expanded={expanded} />
        </span>
        {isRenaming ? (
          <input
            className="file-tree-name-input"
            defaultValue={node.name}
            autoFocus
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const v = (e.target as HTMLInputElement).value.trim();
                if (v && v !== node.name) onCommitRename(v);
                else onCancelRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                onCancelRename();
              }
            }}
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v && v !== node.name) onCommitRename(v);
              else onCancelRename();
            }}
            spellCheck={false}
            autoComplete="off"
          />
        ) : (
          <span className="name">{node.name}</span>
        )}
      </div>
      {node.is_dir && expanded && (
        <div>
          {isCreateTarget && (
            <InlineInput
              depth={depth + 1}
              isDir={creating!.isDir}
              onCommit={onCommitCreate}
              onCancel={onCancelCreate}
            />
          )}
          {node.children?.map((child) => (
            <TreeNode
              key={child.path}
              node={child}
              activePath={activePath}
              selectedPaths={selectedPaths}
              cutPaths={cutPaths}
              gitModified={gitModified}
              gitAdded={gitAdded}
              onFileClick={onFileClick}
              onSelect={onSelect}
              onContextMenu={onContextMenu}
              depth={depth + 1}
              creating={creating}
              renaming={renaming}
              onCommitCreate={onCommitCreate}
              onCancelCreate={onCancelCreate}
              onStartRename={onStartRename}
              onCommitRename={onCommitRename}
              onCancelRename={onCancelRename}
              canDragSelection={canDragSelection}
              draggingPaths={draggingPaths}
              dropTargetDirNorm={dropTargetDirNorm}
              didDragRef={didDragRef}
              onNodePointerDown={onNodePointerDown}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// ─── FileTree root ──────────────────────────────────────────────────────

export default function FileTree({
  nodes,
  activePath,
  selectedPaths,
  cutPaths,
  gitModified,
  gitAdded,
  projectDir,
  onFileClick,
  onRefresh,
  showHidden = false,
  onToggleShowHidden,
  onSelect,
  onClearSelection,
  onContextMenu,
  onTransferPaths,
  containerRef,
  expandedPaths,
  onExpandedPathsChange,
}: FileTreeProps) {
  const { t } = useTranslation();
  const [creating, setCreating] = useState<CreatingState | null>(null);
  const [renaming, setRenaming] = useState<RenamingState | null>(null);
  const [activeDrag, setActiveDrag] = useState<ActiveDragState | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const didDragRef = useRef(false);
  const pendingDragRef = useRef<PendingDragState | null>(null);
  const activeDragRef = useRef<ActiveDragState | null>(null);
  activeDragRef.current = activeDrag;
  const expandedPathsRef = useRef(expandedPaths);
  expandedPathsRef.current = expandedPaths;
  const onExpandedPathsChangeRef = useRef(onExpandedPathsChange);
  onExpandedPathsChangeRef.current = onExpandedPathsChange;
  const onTransferPathsRef = useRef(onTransferPaths);
  onTransferPathsRef.current = onTransferPaths;
  const hoverExpandRef = useRef<{ path: string; timer: ReturnType<typeof setTimeout> } | null>(null);

  const canDragSelection = useMemo(
    () => arePathsInSameDirectory([...selectedPaths]),
    [selectedPaths],
  );

  const draggingPaths = useMemo(
    () => (activeDrag ? new Set(activeDrag.paths) : null),
    [activeDrag],
  );

  const togglePath = useCallback(
    (path: string) => {
      const next = new Set(expandedPaths);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      onExpandedPathsChange(next);
    },
    [expandedPaths, onExpandedPathsChange],
  );

  const expandAll = useCallback(() => {
    onExpandedPathsChange(new Set(collectAllDirPaths(nodes)));
  }, [nodes, onExpandedPathsChange]);

  const collapseAll = useCallback(() => {
    onExpandedPathsChange(new Set());
  }, [onExpandedPathsChange]);

  const expandCtxValue = useMemo(
    () => ({ expandedPaths, togglePath }),
    [expandedPaths, togglePath],
  );

  const findNode = useCallback((list: FileNode[], path: string): FileNode | null => {
    for (const n of list) {
      if (n.path === path) return n;
      if (n.children) {
        const found = findNode(n.children, path);
        if (found) return found;
      }
    }
    return null;
  }, []);

  /** Parent dir for create / paste: explorer selection if any, otherwise project root (`""`). */
  const resolveParentPath = useCallback((): string | null => {
    if (!projectDir) return null;
    if (selectedPaths.size === 0) return "";
    const focusPath =
      activePath && selectedPaths.has(activePath) ? activePath : [...selectedPaths][0];
    if (!focusPath) return "";
    const selected = findNode(nodes, focusPath);
    if (!selected) return "";
    if (selected.is_dir) return selected.path;
    return parentPathForCreate(selected.path, false);
  }, [activePath, findNode, nodes, projectDir, selectedPaths]);

  const startCreate = useCallback(
    (isDir: boolean, parentPathOverride?: string) => {
      if (!projectDir) {
        window.alert(t("ide.noProjectDirHint") || "Open a project folder first.");
        return;
      }
      const parentPath =
        parentPathOverride !== undefined ? parentPathOverride : resolveParentPath();
      if (parentPath === null) return;
      setCreating({ parentPath, isDir });
      if (parentPath) {
        const next = new Set(expandedPaths);
        next.add(parentPath);
        onExpandedPathsChange(next);
      }
    },
    [expandedPaths, onExpandedPathsChange, projectDir, resolveParentPath, t],
  );

  const commitCreate = useCallback(
    async (name: string) => {
      if (!creating || !projectDir) return;
      const sep = "/";
      const rel = creating.parentPath ? `${creating.parentPath}${sep}${name}` : name;
      try {
        const createdPath = joinProjectPath(projectDir, rel);
        await ideApi.fileAction(
          createdPath,
          creating.isDir ? "create_dir" : "create_file",
        );
        extensionService.notifyFilesCreated([createdPath]);
        setCreating(null);
        onRefresh();
      } catch (e) {
        console.error("FileTree create failed:", e);
        window.alert(String(e));
      }
    },
    [creating, onRefresh, projectDir],
  );

  const cancelCreate = useCallback(() => setCreating(null), []);

  // ── Rename ─────────────────────────────────────────────────────────
  const startRename = useCallback(
    (path: string) => {
      const node = findNode(nodes, path);
      if (!node) return;
      setRenaming({ path: node.path, name: node.name, isDir: !!node.is_dir });
    },
    [findNode, nodes],
  );

  const commitRename = useCallback(
    async (newName: string) => {
      if (!renaming || !projectDir) return;
      const sep = renaming.path.includes("\\") ? "\\" : "/";
      const lastSep = renaming.path.lastIndexOf(sep);
      const parent = lastSep > 0 ? renaming.path.substring(0, lastSep) : "";
      const newRel = parent ? `${parent}${sep}${newName}` : newName;
      try {
        const oldAbs = joinProjectPath(projectDir, renaming.path);
        const newAbs = joinProjectPath(projectDir, newRel);
        await ideApi.fileAction(oldAbs, "rename", newAbs);
        extensionService.notifyFilesRenamed([{ oldPath: oldAbs, newPath: newAbs }]);
        setRenaming(null);
        onRefresh();
      } catch (e) {
        console.error("FileTree rename failed:", e);
        window.alert(String(e));
      }
    },
    [renaming, onRefresh, projectDir],
  );

  const cancelRename = useCallback(() => setRenaming(null), []);

  // ── Pointer-based drag & drop (works across Tauri WebView2 / WKWebView / WebKitGTK) ──
  const clearHoverExpand = useCallback(() => {
    if (hoverExpandRef.current) {
      clearTimeout(hoverExpandRef.current.timer);
      hoverExpandRef.current = null;
    }
  }, []);

  const hitTestDropTarget = useCallback((clientX: number, clientY: number): {
    targetDir: string | null;
    hoveredDirNodePath: string | null;
  } => {
    const rootEl = rootRef.current;
    if (!rootEl || typeof document.elementFromPoint !== "function") {
      return { targetDir: null, hoveredDirNodePath: null };
    }
    const el = document.elementFromPoint(clientX, clientY) as HTMLElement | null;
    if (!el || !rootEl.contains(el)) {
      return { targetDir: null, hoveredDirNodePath: null };
    }
    const itemEl = el.closest<HTMLElement>(".file-tree-item[data-tree-path]");
    if (itemEl) {
      const p = itemEl.dataset.treePath ?? "";
      const isDir = itemEl.dataset.treeIsDir === "true";
      if (isDir) {
        return { targetDir: p, hoveredDirNodePath: p };
      }
      return { targetDir: parentPathForCreate(p, false), hoveredDirNodePath: null };
    }
    return { targetDir: "", hoveredDirNodePath: null };
  }, []);

  const onNodePointerDown = useCallback(
    (node: FileNode, e: React.PointerEvent) => {
      if (e.button !== 0 || !projectDir) return;
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      // Determine drag batch: if dragging a selected node in a multi-selection,
      // drag the whole selection — unless selection spans different directories,
      // in which case drag-and-drop is disabled.
      let dragPaths: string[];
      if (selectedPaths.has(node.path) && selectedPaths.size > 1) {
        const sel = [...selectedPaths];
        if (!arePathsInSameDirectory(sel)) {
          return;
        }
        dragPaths = sel;
      } else {
        dragPaths = [node.path];
      }
      pendingDragRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        paths: dragPaths,
        primaryName: node.name,
        ctrlAtStart: e.ctrlKey,
      };
    },
    [projectDir, selectedPaths],
  );

  useEffect(() => {
    const scheduleAutoExpand = (hoveredDir: string | null, dragPaths: string[]) => {
      if (
        !hoveredDir ||
        expandedPathsRef.current.has(hoveredDir) ||
        dragPaths.includes(hoveredDir)
      ) {
        clearHoverExpand();
        return;
      }
      if (hoverExpandRef.current?.path === hoveredDir) return;
      clearHoverExpand();
      const timer = setTimeout(() => {
        const next = new Set(expandedPathsRef.current);
        next.add(hoveredDir);
        onExpandedPathsChangeRef.current(next);
        hoverExpandRef.current = null;
      }, HOVER_EXPAND_DELAY_MS);
      hoverExpandRef.current = { path: hoveredDir, timer };
    };

    const onPointerMove = (e: PointerEvent) => {
      const pending = pendingDragRef.current;
      const current = activeDragRef.current;
      if (!pending && !current) return;

      let paths: string[];
      let primaryName: string;
      let copyMode: boolean;

      if (!current && pending) {
        const dist = Math.hypot(e.clientX - pending.startX, e.clientY - pending.startY);
        if (dist < DRAG_THRESHOLD_PX) return;
        didDragRef.current = true;
        paths = pending.paths;
        primaryName = pending.primaryName;
        copyMode = e.ctrlKey || pending.ctrlAtStart;
        pendingDragRef.current = null;
      } else if (current) {
        paths = current.paths;
        primaryName = current.primaryName;
        copyMode = e.ctrlKey;
      } else {
        return;
      }

      const { targetDir, hoveredDirNodePath } = hitTestDropTarget(e.clientX, e.clientY);
      const dropValid =
        targetDir !== null && canDropInto(paths, targetDir, copyMode);
      scheduleAutoExpand(dropValid ? hoveredDirNodePath : null, paths);

      setActiveDrag({
        paths,
        primaryName,
        x: e.clientX,
        y: e.clientY,
        copyMode,
        dropTargetDir: targetDir,
        dropValid,
      });
    };

    const finishDrag = (commit: boolean, ctrlAtUp?: boolean) => {
      clearHoverExpand();
      pendingDragRef.current = null;
      const current = activeDragRef.current;
      setActiveDrag(null);
      if (current) {
        // Keep `didDragRef` true for the synchronous trailing click event, then clear.
        setTimeout(() => {
          didDragRef.current = false;
        }, 0);
      }
      if (!commit || !current) return;
      const copyMode = ctrlAtUp !== undefined ? ctrlAtUp : current.copyMode;
      if (
        current.dropTargetDir !== null &&
        canDropInto(current.paths, current.dropTargetDir, copyMode)
      ) {
        const target = current.dropTargetDir;
        if (target) {
          const next = new Set(expandedPathsRef.current);
          next.add(target);
          onExpandedPathsChangeRef.current(next);
        }
        void onTransferPathsRef.current?.(
          current.paths,
          target,
          copyMode ? "copy" : "move",
        );
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!pendingDragRef.current && !activeDragRef.current) return;
      finishDrag(true, e.ctrlKey);
    };

    const onKeyChange = (e: KeyboardEvent) => {
      const current = activeDragRef.current;
      if (!current) return;
      if (e.key === "Escape") {
        e.preventDefault();
        finishDrag(false);
        return;
      }
      if (e.key === "Control" || e.ctrlKey !== current.copyMode) {
        const copyMode = e.ctrlKey;
        const dropValid =
          current.dropTargetDir !== null &&
          canDropInto(current.paths, current.dropTargetDir, copyMode);
        setActiveDrag({ ...current, copyMode, dropValid });
      }
    };

    const onBlur = () => finishDrag(false);

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onBlur);
    window.addEventListener("keydown", onKeyChange);
    window.addEventListener("keyup", onKeyChange);
    window.addEventListener("blur", onBlur);
    return () => {
      clearHoverExpand();
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onBlur);
      window.removeEventListener("keydown", onKeyChange);
      window.removeEventListener("keyup", onKeyChange);
      window.removeEventListener("blur", onBlur);
    };
  }, [clearHoverExpand, hitTestDropTarget]);

  // ── Keyboard shortcuts (Delete / F2 / Ctrl+N / Ctrl+Shift+N) ────────
  const selectedNodeInfo = useMemo(() => {
    const info: Array<{ path: string; isDir: boolean }> = [];
    const walk = (list: FileNode[]) => {
      for (const n of list) {
        if (selectedPaths.has(n.path)) info.push({ path: n.path, isDir: !!n.is_dir });
        if (n.children) walk(n.children);
      }
    };
    walk(nodes);
    return info;
  }, [nodes, selectedPaths]);

  const deleteSelected = useCallback(async () => {
    if (selectedNodeInfo.length === 0 || !projectDir) return;
    const count = selectedNodeInfo.length;
    const hasDir = selectedNodeInfo.some((n) => n.isDir);
    const msgKey = count === 1
      ? (hasDir ? "ide.confirmDeleteFolder" : "ide.confirmDeleteFile")
      : "ide.confirmDeleteMany";
    const name = count === 1 ? basenameFromPath(selectedNodeInfo[0].path) : undefined;
    const msg =
      t(msgKey, { count, name: name ?? "" }) ||
      (count === 1
        ? `Delete ${hasDir ? "folder" : "file"} "${name}"?`
        : `Delete ${count} items?`);
    if (!(await confirmDialog(msg))) return;
    // Delete in reverse-path order so children come before parents (avoids
    // the "parent already gone" failure when both are in the selection).
    const ordered = [...selectedNodeInfo].sort((a, b) => b.path.localeCompare(a.path));
    const failures: string[] = [];
    const deletedPaths: string[] = [];
    for (const item of ordered) {
      const absPath = joinProjectPath(projectDir, item.path);
      try {
        await ideApi.fileAction(absPath, "delete");
        deletedPaths.push(absPath);
      } catch (e) {
        console.error("FileTree delete failed:", absPath, e);
        failures.push(`${item.path}: ${e}`);
      }
    }
    if (deletedPaths.length > 0) {
      extensionService.notifyFilesDeleted(deletedPaths);
    }
    if (failures.length > 0) {
      window.alert(failures.join("\n"));
    }
    onRefresh();
  }, [selectedNodeInfo, onRefresh, projectDir, t]);

  const renameActive = useCallback(() => {
    if (!activePath) return;
    startRename(activePath);
  }, [activePath, startRename]);

  // Expose imperative-style methods on the root DOM node so the IDE can call
  // them from its own keydown handler and context menu.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    (el as unknown as { deleteSelected?: () => void }).deleteSelected = deleteSelected;
    (el as unknown as { renameActive?: () => void }).renameActive = renameActive;
    (el as unknown as { startCreate?: (isDir: boolean, parentPathOverride?: string) => void }).startCreate =
      startCreate;
    (el as unknown as { resolveParentPath?: () => string | null }).resolveParentPath =
      resolveParentPath;
  }, [deleteSelected, renameActive, resolveParentPath, startCreate]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el || !containerRef) return;
    if (typeof containerRef === "function") {
      containerRef(el);
    } else if ("current" in containerRef) {
      (containerRef as MutableRefObject<HTMLDivElement | null>).current = el;
    }
  }, [containerRef, nodes.length, creating, renaming]);

  const handleRootClick = useCallback(
    (e: React.MouseEvent) => {
      if (didDragRef.current) {
        didDragRef.current = false;
        return;
      }
      if (!(e.target as HTMLElement).closest(".file-tree-item")) {
        onClearSelection?.();
      }
    },
    [onClearSelection],
  );

  const handleRootContextMenu = useCallback(
    (e: React.MouseEvent) => {
      if ((e.target as HTMLElement).closest(".file-tree-item")) return;
      e.preventDefault();
      e.stopPropagation();
      onClearSelection?.();
      onContextMenu({
        x: e.clientX,
        y: e.clientY,
        targetPath: "",
        isDir: true,
        isRoot: true,
      });
    },
    [onClearSelection, onContextMenu],
  );

  const isRootCreate = creating && creating.parentPath === "";
  const dropTargetDirNorm =
    activeDrag && activeDrag.dropValid && activeDrag.dropTargetDir !== null
      ? normalizeTreePath(activeDrag.dropTargetDir)
      : null;
  const isRootDropTarget = dropTargetDirNorm === "";

  const dragGhost =
    activeDrag && typeof document !== "undefined" && document.body
      ? createPortal(
          <div
            className={`file-tree-drag-ghost${activeDrag.dropValid ? "" : " invalid"}`}
            style={{ left: activeDrag.x + 14, top: activeDrag.y + 14 }}
          >
            <span className="file-tree-drag-label">
              {activeDrag.paths.length > 1
                ? t("ide.dragItemsCount", { count: activeDrag.paths.length })
                : activeDrag.primaryName}
            </span>
            <span className={`file-tree-drag-badge ${activeDrag.copyMode ? "copy" : "move"}`}>
              {activeDrag.copyMode
                ? `+ ${t("ide.dragCopyBadge")}`
                : t("ide.dragMoveBadge")}
            </span>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <div className="ide-sidebar-header">
        <span>{t("ide.explorer") || "Explorer"}</span>
        <div className="ide-sidebar-header-actions">
          <button
            type="button"
            onClick={expandAll}
            disabled={!projectDir}
            title={t("ide.expandAll") || "Expand All"}
            aria-label={t("ide.expandAll") || "Expand All"}
          >
            ⬇
          </button>
          <button
            type="button"
            onClick={collapseAll}
            disabled={!projectDir}
            title={t("ide.collapseAll") || "Collapse All"}
            aria-label={t("ide.collapseAll") || "Collapse All"}
          >
            ⬆
          </button>
          <button
            type="button"
            onClick={() => startCreate(false)}
            disabled={!projectDir}
            title={t("ide.newFile") || "New File"}
            aria-label={t("ide.newFile") || "New File"}
          >
            📄+
          </button>
          <button
            type="button"
            onClick={() => startCreate(true)}
            disabled={!projectDir}
            title={t("ide.newFolder") || "New Folder"}
            aria-label={t("ide.newFolder") || "New Folder"}
          >
            📁+
          </button>
          {onToggleShowHidden && (
            <button
              type="button"
              className={showHidden ? "active" : undefined}
              aria-pressed={showHidden}
              onClick={onToggleShowHidden}
              disabled={!projectDir}
              title={t("ide.showHidden") || "Show hidden files"}
              aria-label={t("ide.showHidden") || "Show hidden files"}
            >
              {showHidden ? "👁" : "🙈"}
            </button>
          )}
          <button
            type="button"
            onClick={onRefresh}
            title={t("ide.refresh") || "Refresh"}
            aria-label={t("ide.refresh") || "Refresh"}
          >
            ↻
          </button>
        </div>
      </div>
      <div
        className={`file-tree-root${isRootDropTarget ? " drop-target-root" : ""}`}
        ref={rootRef}
        tabIndex={0}
        onClick={handleRootClick}
        onContextMenu={handleRootContextMenu}
      >
        <ExpandedPathsCtx.Provider value={expandCtxValue}>
          {isRootCreate && (
            <InlineInput
              depth={0}
              isDir={creating!.isDir}
              onCommit={commitCreate}
              onCancel={cancelCreate}
            />
          )}
          {nodes.length === 0 && !creating ? (
            <div className="file-tree-empty">
              {t("ide.noFiles") || "No files found"}
            </div>
          ) : (
            nodes.map((node) => (
              <TreeNode
                key={node.path}
                node={node}
                activePath={activePath}
                selectedPaths={selectedPaths}
                cutPaths={cutPaths}
                gitModified={gitModified}
                gitAdded={gitAdded}
                onFileClick={onFileClick}
                onSelect={onSelect}
                onContextMenu={onContextMenu}
                depth={0}
                creating={creating}
                renaming={renaming}
                onCommitCreate={commitCreate}
                onCancelCreate={cancelCreate}
                onStartRename={startRename}
                onCommitRename={commitRename}
                onCancelRename={cancelRename}
                canDragSelection={canDragSelection}
                draggingPaths={draggingPaths}
                dropTargetDirNorm={dropTargetDirNorm}
                didDragRef={didDragRef}
                onNodePointerDown={onNodePointerDown}
              />
            ))
          )}
        </ExpandedPathsCtx.Provider>
      </div>
      {dragGhost}
    </>
  );
}
