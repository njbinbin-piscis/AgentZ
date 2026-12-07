// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import FileTree from "./FileTree";
import {
  arePathsInSameDirectory,
  canDropInto,
  computeRangeSelection,
  flattenVisiblePaths,
  getParentDirNormalized,
  isSameOrDescendantPath,
  pruneDescendantPaths,
} from "./fileTreeUtils";
import type { FileNode } from "./types";

const mockFileAction = vi.fn().mockResolvedValue(undefined);
vi.mock("../../services/tauri/ide", () => ({
  ideApi: {
    fileAction: (...args: unknown[]) => mockFileAction(...args),
  },
}));
vi.mock("../../services/tauri/confirm", () => ({
  confirmDialog: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../extensions/extensionService", () => ({
  extensionService: {
    notifyFilesCreated: vi.fn(),
    notifyFilesRenamed: vi.fn(),
    notifyFilesDeleted: vi.fn(),
  },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

const sampleNodes: FileNode[] = [
  {
    name: "src",
    path: "src",
    is_dir: true,
    size: 0,
    modified: null,
    children: [
      { name: "a.ts", path: "src/a.ts", is_dir: false, size: 10, modified: null, children: null },
      { name: "b.ts", path: "src/b.ts", is_dir: false, size: 10, modified: null, children: null },
      {
        name: "sub",
        path: "src/sub",
        is_dir: true,
        size: 0,
        modified: null,
        children: [
          { name: "c.ts", path: "src/sub/c.ts", is_dir: false, size: 10, modified: null, children: null },
        ],
      },
    ],
  },
  {
    name: "lib",
    path: "lib",
    is_dir: true,
    size: 0,
    modified: null,
    children: [
      { name: "d.ts", path: "lib/d.ts", is_dir: false, size: 10, modified: null, children: null },
    ],
  },
  { name: "README.md", path: "README.md", is_dir: false, size: 10, modified: null, children: null },
];

describe("fileTreeUtils", () => {
  it("detects whether selected paths share the same parent directory", () => {
    expect(arePathsInSameDirectory(["src/a.ts", "src/b.ts", "src/sub"])).toBe(true);
    expect(arePathsInSameDirectory(["src\\a.ts", "src\\sub"])).toBe(true);
    expect(arePathsInSameDirectory(["src", "lib", "README.md"])).toBe(true);
    expect(arePathsInSameDirectory(["src/a.ts", "lib/d.ts"])).toBe(false);
    expect(arePathsInSameDirectory(["src/a.ts", "README.md"])).toBe(false);
    expect(arePathsInSameDirectory(["src/a.ts", "src/sub/c.ts"])).toBe(false);
  });

  it("validates drop targets for move and Ctrl+copy", () => {
    // Move to another folder: allowed
    expect(canDropInto(["src/a.ts", "src/b.ts"], "lib", false)).toBe(true);
    // Move to root: allowed
    expect(canDropInto(["src/a.ts"], "", false)).toBe(true);
    // Move to same parent folder: disallowed
    expect(canDropInto(["src/a.ts"], "src", false)).toBe(false);
    // Copy to same parent folder: allowed (duplicates with copy suffix)
    expect(canDropInto(["src/a.ts"], "src", true)).toBe(true);
    // Move or copy folder into itself or descendant: disallowed
    expect(canDropInto(["src"], "src", false)).toBe(false);
    expect(canDropInto(["src"], "src", true)).toBe(false);
    expect(canDropInto(["src"], "src/sub", false)).toBe(false);
    expect(canDropInto(["src"], "src/sub", true)).toBe(false);
    // Multi-select from different directories: always disallowed
    expect(canDropInto(["src/a.ts", "lib/d.ts"], "", false)).toBe(false);
    expect(canDropInto(["src/a.ts", "lib/d.ts"], "", true)).toBe(false);
  });

  it("prunes descendant paths and computes visible range selection", () => {
    expect(pruneDescendantPaths(["src/sub/c.ts", "src", "lib/d.ts"])).toEqual([
      "src",
      "lib/d.ts",
    ]);
    expect(getParentDirNormalized("src\\sub\\c.ts")).toBe("src/sub");
    expect(isSameOrDescendantPath("src", "src\\sub")).toBe(true);

    const visible = flattenVisiblePaths(sampleNodes, new Set(["src"]));
    expect(visible).toEqual(["src", "src/a.ts", "src/b.ts", "src/sub", "lib", "README.md"]);
    expect(computeRangeSelection(visible, "src/a.ts", "lib")).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/sub",
      "lib",
    ]);
  });
});

describe("FileTree interactions", () => {
  afterEach(() => {
    cleanup();
    mockFileAction.mockClear();
  });

  it("clears selection on empty-space click and creates new file at project root when nothing is selected", async () => {
    const onClearSelection = vi.fn();
    const onRefresh = vi.fn();
    const { container, getByLabelText } = render(
      <FileTree
        nodes={sampleNodes}
        activePath={null}
        selectedPaths={new Set()}
        gitModified={new Set()}
        gitAdded={new Set()}
        projectDir="/repo"
        onFileClick={vi.fn()}
        onRefresh={onRefresh}
        onSelect={vi.fn()}
        onClearSelection={onClearSelection}
        onContextMenu={vi.fn()}
        expandedPaths={new Set(["src"])}
        onExpandedPathsChange={vi.fn()}
      />,
    );

    const rootEl = container.querySelector(".file-tree-root") as HTMLElement;
    fireEvent.click(rootEl);
    expect(onClearSelection).toHaveBeenCalledTimes(1);

    // Click "New File" button with no selection -> creates directly at project root
    fireEvent.click(getByLabelText("ide.newFile"));
    const input = container.querySelector(".file-tree-name-input") as HTMLInputElement;
    expect(input).toBeTruthy();
    fireEvent.change(input, { target: { value: "root-file.ts" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(mockFileAction).toHaveBeenCalledWith("/repo/root-file.ts", "create_file");
  });

  it("opens root context menu when right-clicking empty space", () => {
    const onClearSelection = vi.fn();
    const onContextMenu = vi.fn();
    const { container } = render(
      <FileTree
        nodes={sampleNodes}
        activePath="src/a.ts"
        selectedPaths={new Set(["src/a.ts"])}
        gitModified={new Set()}
        gitAdded={new Set()}
        projectDir="/repo"
        onFileClick={vi.fn()}
        onRefresh={vi.fn()}
        onSelect={vi.fn()}
        onClearSelection={onClearSelection}
        onContextMenu={onContextMenu}
        expandedPaths={new Set(["src"])}
        onExpandedPathsChange={vi.fn()}
      />,
    );

    const rootEl = container.querySelector(".file-tree-root") as HTMLElement;
    fireEvent.contextMenu(rootEl, { clientX: 50, clientY: 200 });
    expect(onClearSelection).toHaveBeenCalledTimes(1);
    expect(onContextMenu).toHaveBeenCalledWith({
      x: 50,
      y: 200,
      targetPath: "",
      isDir: true,
      isRoot: true,
    });
  });

  it("supports drag-and-drop move, Ctrl+drag copy, and disables drag when multi-select spans directories", () => {
    const onTransferPaths = vi.fn();
    const { container, rerender } = render(
      <FileTree
        nodes={sampleNodes}
        activePath="src/a.ts"
        selectedPaths={new Set(["src/a.ts", "src/b.ts"])}
        cutPaths={new Set(["README.md"])}
        gitModified={new Set()}
        gitAdded={new Set()}
        projectDir="/repo"
        onFileClick={vi.fn()}
        onRefresh={vi.fn()}
        onSelect={vi.fn()}
        onClearSelection={vi.fn()}
        onContextMenu={vi.fn()}
        onTransferPaths={onTransferPaths}
        expandedPaths={new Set(["src", "lib"])}
        onExpandedPathsChange={vi.fn()}
      />,
    );

    const aEl = container.querySelector('[data-tree-path="src/a.ts"]') as HTMLElement;
    const libEl = container.querySelector('[data-tree-path="lib"]') as HTMLElement;
    const readmeEl = container.querySelector('[data-tree-path="README.md"]') as HTMLElement;
    expect(readmeEl.classList.contains("cut")).toBe(true);
    expect(aEl.dataset.dragDisabled).toBeUndefined();

    // Mock elementFromPoint to return `lib` folder during drag
    const origElementFromPoint = document.elementFromPoint;
    document.elementFromPoint = vi.fn().mockReturnValue(libEl);
    try {
      // 1. Plain drag moves both selected items from `src` to `lib`
      fireEvent.pointerDown(aEl, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 50, ctrlKey: false });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 50, ctrlKey: false });
      expect(onTransferPaths).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"], "lib", "move");

      onTransferPaths.mockClear();

      // 2. Ctrl+drag copies both selected items into `lib`
      fireEvent.pointerDown(aEl, { button: 0, clientX: 10, clientY: 10, ctrlKey: true });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 50, ctrlKey: true });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 50, ctrlKey: true });
      expect(onTransferPaths).toHaveBeenCalledWith(["src/a.ts", "src/b.ts"], "lib", "copy");

      onTransferPaths.mockClear();

      // 3. Multi-select across different directories disables drag
      rerender(
        <FileTree
          nodes={sampleNodes}
          activePath="src/a.ts"
          selectedPaths={new Set(["src/a.ts", "lib/d.ts"])}
          gitModified={new Set()}
          gitAdded={new Set()}
          projectDir="/repo"
          onFileClick={vi.fn()}
          onRefresh={vi.fn()}
          onSelect={vi.fn()}
          onClearSelection={vi.fn()}
          onContextMenu={vi.fn()}
          onTransferPaths={onTransferPaths}
          expandedPaths={new Set(["src", "lib"])}
          onExpandedPathsChange={vi.fn()}
        />,
      );

      const aElMixed = container.querySelector('[data-tree-path="src/a.ts"]') as HTMLElement;
      expect(aElMixed.dataset.dragDisabled).toBe("true");
      fireEvent.pointerDown(aElMixed, { button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 50, ctrlKey: false });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 50, ctrlKey: false });
      expect(onTransferPaths).not.toHaveBeenCalled();
    } finally {
      document.elementFromPoint = origElementFromPoint;
    }
  });
});
