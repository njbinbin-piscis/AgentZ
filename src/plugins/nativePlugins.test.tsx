// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { cleanup, render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import i18n from "../i18n";
import { nativePluginRegistry, matchFilenamePattern } from "./nativePluginRegistry";
import { buildNativePluginSrcDoc } from "./pluginWebviewSecurity";
import { deriveViewSpecFromDocument, validateViewSpec } from "./viewSpecValidator";
import DeclarativeViewRenderer from "./DeclarativeViewRenderer";
import NativePluginEditorHost from "./NativePluginEditorHost";
import type { InstalledNativePlugin, NativeDocumentMatch } from "./types";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

vi.mock("../workspaces/codez/CodeEditor", () => ({
  default: ({ tab }: { tab: { path: string; content: string } }) => (
    <div data-testid="mock-monaco">{tab.path}::{tab.content.length}</div>
  ),
}));

function samplePlugin(overrides?: Partial<InstalledNativePlugin>): InstalledNativePlugin {
  return {
    id: "agentz.dep-mapper",
    version: "0.1.0",
    enabled: true,
    installPath: "/tmp/dep-mapper",
    source: "azpkg",
    sha256: "abcdef1234567890",
    signatureStatus: "unsigned",
    installedAt: "2026-12-11T00:00:00Z",
    grantedPermissions: ["documents.proposeEdit", "artifacts.propose"],
    manifest: {
      id: "agentz.dep-mapper",
      name: "dep-mapper",
      displayName: "Dependency & Capability Mapper",
      version: "0.1.0",
      manifestVersion: 1,
      worker: { runtime: "native-sidecar", entry: "dist/worker.cjs" },
      contributes: {
        documents: [
          {
            id: "depgraph",
            displayName: "Dependency Map",
            filenamePatterns: ["*.depgraph.json", "*.ontology.json"],
            defaultView: "dep-mapper.canvas",
          },
        ],
        views: [
          {
            id: "dep-mapper.canvas",
            title: "Capability Canvas",
            slot: "editor",
            document: "depgraph",
            mode: "webview",
            entry: "dist/ui/index.html",
            enableScripts: true,
          },
        ],
        jobs: [{ id: "scanWorkspace", title: "Scan Workspace" }],
      },
      permissions: [
        "workspace.listFiles",
        "workspace.readSelected",
        "documents.proposeEdit",
        "jobs.run",
        "artifacts.propose",
      ],
    },
    ...overrides,
  };
}

const SAMPLE_DOC = JSON.stringify(
  {
    title: "Order Capability Model",
    nodes: [
      {
        id: "entity:order",
        label: "Order",
        kind: "entity",
        status: "confirmed",
        sourceLocation: { path: "src/orders.ts", line: 12 },
      },
      {
        id: "api:get_order",
        label: "GET /orders/{id}",
        kind: "api",
        status: "candidate",
        sourceLocation: { path: "src/routes.ts", line: 44 },
      },
    ],
    edges: [{ id: "e1", from: "entity:order", to: "api:get_order", label: "queried_by" }],
  },
  null,
  2,
);

describe("AgentZ Native Plugin Framework", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    invokeMock.mockReset();
    nativePluginRegistry.setPlugins([]);
  });

  it("matches document filename patterns only for enabled plugins", () => {
    expect(matchFilenamePattern("models/orders.depgraph.json", "*.depgraph.json")).toBe(true);
    expect(matchFilenamePattern("models/orders.json", "*.depgraph.json")).toBe(false);

    nativePluginRegistry.setPlugins([samplePlugin({ enabled: false })]);
    expect(nativePluginRegistry.matchDocument("orders.depgraph.json")).toBeNull();

    nativePluginRegistry.setPlugins([samplePlugin({ enabled: true })]);
    const matched = nativePluginRegistry.matchDocument("models/orders.ontology.json");
    expect(matched?.plugin.id).toBe("agentz.dep-mapper");
    expect(matched?.view?.id).toBe("dep-mapper.canvas");
  });

  it("builds strict CSP srcDoc with acquireAgentZPluginApi and without acquireVsCodeApi", () => {
    const html = "<html><body><script>console.log(1)</script></body></html>";
    const doc = buildNativePluginSrcDoc(html, true, undefined, "ABCDEFGHIJKLMNOPQRSTUVWX");
    expect(doc).toContain("Content-Security-Policy");
    expect(doc).toContain("connect-src 'none'");
    expect(doc).toContain("acquireAgentZPluginApi");
    expect(doc).not.toContain("acquireVsCodeApi");
    expect(doc).toContain('nonce="ABCDEFGHIJKLMNOPQRSTUVWX"');
  });

  it("validates and derives Declarative ViewSpec safely", () => {
    expect(validateViewSpec({ version: 2, title: "Bad", blocks: [] }).ok).toBe(false);
    const derived = deriveViewSpecFromDocument(SAMPLE_DOC, "orders.depgraph.json");
    expect(derived).not.toBeNull();
    expect(derived?.title).toBe("Order Capability Model");
    expect(derived?.blocks.some((b) => b.kind === "graph")).toBe(true);
    expect(derived?.blocks.some((b) => b.kind === "table")).toBe(true);
  });

  it("renders DeclarativeViewRenderer and jumps to source locations", () => {
    const spec = deriveViewSpecFromDocument(SAMPLE_DOC, "orders.depgraph.json")!;
    const onOpenLocation = vi.fn();

    render(
      <I18nextProvider i18n={i18n}>
        <DeclarativeViewRenderer spec={spec} onOpenLocation={onOpenLocation} />
      </I18nextProvider>,
    );

    expect(screen.getByText("Order Capability Model")).toBeTruthy();
    const openBtn = screen.getByRole("button", { name: /src\/orders\.ts:12/i });
    fireEvent.click(openBtn);
    expect(onOpenLocation).toHaveBeenCalledWith({ path: "src/orders.ts", line: 12, column: undefined });
  });

  it("supports Visual Canvas <-> Declarative <-> Source switching and permission/artifact gates", async () => {
    const plugin = samplePlugin({ grantedPermissions: [] }); // default-deny initially
    const match: NativeDocumentMatch = {
      plugin,
      document: plugin.manifest.contributes!.documents![0],
      view: plugin.manifest.contributes!.views![0],
    };

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "native_plugin_read_ui_entry") {
        return Promise.resolve({
          html: "<div>Plugin Canvas</div>",
          resourceToken: "11111111-1111-4111-8111-111111111111",
          rootDir: "/tmp/dep-mapper",
          enableScripts: true,
        });
      }
      if (cmd === "native_plugin_set_permissions") {
        return Promise.resolve({ ...plugin, grantedPermissions: ["documents.proposeEdit"] });
      }
      if (cmd === "native_plugin_list") {
        return Promise.resolve([{ ...plugin, grantedPermissions: ["documents.proposeEdit"] }]);
      }
      return Promise.resolve({});
    });

    const onChange = vi.fn();
    const onOpenLocation = vi.fn();

    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <NativePluginEditorHost
          tab={{
            path: "sample/orders.depgraph.json",
            name: "orders.depgraph.json",
            language: "json",
            content: SAMPLE_DOC,
            isDirty: false,
            isReadOnly: false,
          }}
          projectDir="/workspace"
          match={match}
          onChange={onChange}
          onOpenLocation={onOpenLocation}
        />
      </I18nextProvider>,
    );

    // Wait for sandboxed iframe to mount
    await waitFor(() => {
      expect(container.querySelector("iframe.agentz-webview-frame")).toBeTruthy();
    });
    const iframe = container.querySelector("iframe.agentz-webview-frame") as HTMLIFrameElement;

    // 1. Visual edit without permission is blocked and triggers Permission Prompt Banner
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            __agentzNativePlugin: true,
            kind: "rpc.req",
            id: "req-1",
            method: "documents.proposeEdit",
            params: { content: "{}", baseRevision: 1 },
          },
        }),
      );
    });

    expect(onChange).not.toHaveBeenCalled();
    expect(await screen.findByText(/documents\.proposeEdit/)).toBeTruthy();

    // 2. Switch to Declarative View and then Source (Monaco)
    fireEvent.click(screen.getByRole("button", { name: /^(Declarative View|声明式视图)$/i }));
    expect(screen.getByText("Order Capability Model")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^(Source|源码)$/i }));
    expect(screen.getByTestId("mock-monaco")).toBeTruthy();
  });

  it("enforces revision check, undo/redo, and artifact review modal before apply", async () => {
    const plugin = samplePlugin({
      grantedPermissions: ["documents.proposeEdit", "artifacts.propose"],
    });
    const match: NativeDocumentMatch = {
      plugin,
      document: plugin.manifest.contributes!.documents![0],
      view: plugin.manifest.contributes!.views![0],
    };

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "native_plugin_read_ui_entry") {
        return Promise.resolve({
          html: "<div>Plugin Canvas</div>",
          resourceToken: "22222222-2222-4222-8222-222222222222",
          rootDir: "/tmp/dep-mapper",
          enableScripts: true,
        });
      }
      if (cmd === "native_plugin_apply_artifact") {
        return Promise.resolve({
          kind: "agentz.skillDraft",
          appliedPaths: ["/cfg/skills/draft/order-skill/SKILL.md"],
          message: "Saved draft skill `order-skill`",
        });
      }
      return Promise.resolve({});
    });

    const onChange = vi.fn();
    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <NativePluginEditorHost
          tab={{
            path: "sample/orders.depgraph.json",
            name: "orders.depgraph.json",
            language: "json",
            content: SAMPLE_DOC,
            isDirty: false,
            isReadOnly: false,
          }}
          projectDir="/workspace"
          match={match}
          onChange={onChange}
        />
      </I18nextProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector("iframe.agentz-webview-frame")).toBeTruthy();
    });
    const iframe = container.querySelector("iframe.agentz-webview-frame") as HTMLIFrameElement;

    // 1. Stale revision (99 != 1) must be rejected
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            __agentzNativePlugin: true,
            kind: "rpc.req",
            id: "req-stale",
            method: "documents.proposeEdit",
            params: { content: "{\"stale\":true}", baseRevision: 99 },
          },
        }),
      );
    });
    expect(onChange).not.toHaveBeenCalled();

    // 2. Valid revision (1) applies edit and enables Undo
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            __agentzNativePlugin: true,
            kind: "rpc.req",
            id: "req-ok",
            method: "documents.proposeEdit",
            params: { content: "{\"updated\":true}", baseRevision: 1 },
          },
        }),
      );
    });
    expect(onChange).toHaveBeenCalledWith("{\"updated\":true}");

    // Undo restores previous document content
    fireEvent.click(screen.getByRole("button", { name: /^(Undo|撤销)$/i }));
    expect(onChange).toHaveBeenLastCalledWith(SAMPLE_DOC);

    // 3. Proposing a skill draft opens review modal; disk write only runs after Approve & Apply
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data: {
            __agentzNativePlugin: true,
            kind: "rpc.req",
            id: "req-art",
            method: "artifacts.propose",
            params: {
              artifact: {
                id: "sk-1",
                kind: "agentz.skillDraft",
                title: "Order Status Skill",
                skillSlug: "order-skill",
                skillMarkdown: "---\nname: order-skill\n---\nCheck order status via API.",
              },
            },
          },
        }),
      );
    });

    expect(await screen.findByText("Order Status Skill")).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalledWith("native_plugin_apply_artifact", expect.anything());

    fireEvent.click(screen.getByRole("button", { name: /^(Approve & Apply|批准并应用)$/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "native_plugin_apply_artifact",
        expect.objectContaining({ pluginId: "agentz.dep-mapper" }),
      );
    });
  });
});
