import type { FileNode } from "./types";

/** Normalize tree-relative path separators to `/` and strip leading/trailing slashes. */
export function normalizeTreePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

/** Return the normalized parent directory (`""` for items directly at project root). */
export function getParentDirNormalized(path: string): string {
  const norm = normalizeTreePath(path);
  const lastSlash = norm.lastIndexOf("/");
  return lastSlash >= 0 ? norm.slice(0, lastSlash) : "";
}

/** Return the basename of a tree-relative path (works with both `/` and `\`). */
export function basenameFromTreePath(path: string): string {
  const norm = normalizeTreePath(path);
  const lastSlash = norm.lastIndexOf("/");
  return lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;
}

/** Join a tree-relative directory (`""` for root) and entry name using forward slashes. */
export function joinRelativePath(parentDir: string, name: string): string {
  const parent = normalizeTreePath(parentDir);
  const child = name.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
  return parent ? `${parent}/${child}` : child;
}

/**
 * True when all paths live in the exact same parent directory (or there are <= 1 paths).
 * Used to disable drag-and-drop when a multi-selection spans multiple directories.
 */
export function arePathsInSameDirectory(paths: readonly string[]): boolean {
  if (paths.length <= 1) return true;
  const firstParent = getParentDirNormalized(paths[0]);
  for (let i = 1; i < paths.length; i++) {
    if (getParentDirNormalized(paths[i]) !== firstParent) return false;
  }
  return true;
}

/** True when `candidate` equals `ancestor` or lies beneath `ancestor`. */
export function isSameOrDescendantPath(ancestor: string, candidate: string): boolean {
  const anc = normalizeTreePath(ancestor);
  const cand = normalizeTreePath(candidate);
  if (!anc) return true;
  return cand === anc || cand.startsWith(`${anc}/`);
}

/**
 * Remove any paths whose ancestor directory is also present in the list so bulk
 * move/copy/delete operations do not double-process nested entries.
 */
export function pruneDescendantPaths(paths: readonly string[]): string[] {
  const sorted = [...paths].sort(
    (a, b) => normalizeTreePath(a).length - normalizeTreePath(b).length,
  );
  const kept: string[] = [];
  for (const p of sorted) {
    if (!kept.some((anc) => isSameOrDescendantPath(anc, p))) {
      kept.push(p);
    }
  }
  return kept;
}

/**
 * Validate whether `sources` can be dropped into `targetDir` (`""` = project root).
 *
 * - Requires all sources to be in the same parent directory.
 * - Forbids dropping any source into itself or any of its subdirectories.
 * - For moves (`!isCopy`), forbids dropping into the sources' current parent directory.
 *   For copies (`isCopy`), dropping into the same directory is allowed (backend auto-renames).
 */
export function canDropInto(
  sources: readonly string[],
  targetDir: string,
  isCopy: boolean,
): boolean {
  if (sources.length === 0) return false;
  if (!arePathsInSameDirectory(sources)) return false;
  const normTarget = normalizeTreePath(targetDir);
  for (const src of sources) {
    if (isSameOrDescendantPath(src, normTarget)) return false;
  }
  if (!isCopy) {
    const srcParent = getParentDirNormalized(sources[0]);
    if (srcParent === normTarget) return false;
  }
  return true;
}

/** Flatten currently visible tree node paths in render order (respecting expanded dirs). */
export function flattenVisiblePaths(
  nodes: readonly FileNode[],
  expandedPaths: ReadonlySet<string>,
): string[] {
  const out: string[] = [];
  const walk = (list: readonly FileNode[]) => {
    for (const n of list) {
      out.push(n.path);
      if (n.is_dir && expandedPaths.has(n.path) && n.children) {
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/** Compute inclusive range selection between `anchor` and `target` in visible tree order. */
export function computeRangeSelection(
  visiblePaths: readonly string[],
  anchor: string | null,
  target: string,
): string[] {
  if (!anchor) return [target];
  const a = visiblePaths.indexOf(anchor);
  const b = visiblePaths.indexOf(target);
  if (a < 0 || b < 0) return [target];
  const [start, end] = a <= b ? [a, b] : [b, a];
  return visiblePaths.slice(start, end + 1);
}
