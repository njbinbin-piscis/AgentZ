/**
 * End-to-end (renderer-side) coverage for the extension contribution pipeline:
 * soft-compat host version, languages/grammars, custom editors, link routing.
 * Does not download real Open VSX packages (network); uses a synthetic package.json shape.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { languageRegistry, toMonacoLanguageConfig } from "./languageRegistry";
import { customEditorRegistry } from "./customEditorRegistry";
import { mapTextMateScopesToMonacoToken } from "./textmate";
import { ideApi } from "../services/tauri/ide";
import { opensWithSystem } from "../services/linkRouter";
import { satisfies } from "./semver";
import { HOST_VSCODE_VERSION } from "./common/protocol";
import type { InstalledExtension } from "../services/tauri/vsix";

const sampleExt = (overrides: Partial<InstalledExtension> = {}): InstalledExtension => ({
  id: "example.toml-lang",
  name: "toml-lang",
  publisher: "example",
  version: "1.2.3",
  display_name: "TOML Language",
  description: "Languages + grammar + custom editor for .toml",
  main: "out/extension.js",
  extension_path: "C:\\exts\\toml-lang",
  activation_events: ["onLanguage:toml", "onCustomEditor:toml.preview"],
  enabled: true,
  contributes: {
    languages: [
      {
        id: "toml",
        aliases: ["TOML"],
        extensions: [".toml"],
        filenames: ["Cargo.toml"],
        configuration: "./language-configuration.json",
      },
    ],
    grammars: [
      {
        language: "toml",
        scopeName: "source.toml",
        path: "./syntaxes/toml.tmLanguage.json",
      },
    ],
    customEditors: [
      {
        viewType: "toml.preview",
        displayName: "TOML Preview",
        priority: "default",
        selector: [{ filenamePattern: "*.toml" }],
      },
    ],
    iconThemes: [
      {
        id: "toml-icons",
        label: "TOML Icons",
        path: "./icons/theme.json",
      },
    ],
  },
  ...overrides,
});

describe("extension ecosystem e2e (synthetic contributes)", () => {
  beforeEach(() => {
    languageRegistry.ingest([]);
    customEditorRegistry.ingest([]);
  });

  it("hosts a modern engines.vscode range under soft-compat", () => {
    expect(satisfies(HOST_VSCODE_VERSION, "^1.96.0")).toBe(true);
    expect(satisfies(HOST_VSCODE_VERSION, "^1.105.0")).toBe(true);
  });

  it("ingests languages, grammars, icons and custom editors together", () => {
    const ext = sampleExt();
    languageRegistry.ingest([ext]);
    customEditorRegistry.ingest([ext]);

    expect(languageRegistry.languageIdForFile("src/config.toml")).toBe("toml");
    expect(languageRegistry.languageIdForFile("Cargo.toml")).toBe("toml");
    expect(languageRegistry.allGrammars()[0]?.scopeName).toBe("source.toml");
    expect(languageRegistry.allIconThemes()[0]?.id).toBe("toml-icons");

    const editor = customEditorRegistry.match("docs/app.toml");
    expect(editor?.viewType).toBe("toml.preview");
    expect(opensWithSystem("docs/app.toml", { pdfPreview: true })).toBe(false);
  });

  it("ignores disabled extensions across registries", () => {
    const ext = sampleExt({ enabled: false });
    languageRegistry.ingest([ext]);
    customEditorRegistry.ingest([ext]);
    expect(languageRegistry.languageIdForFile("x.toml")).toBeNull();
    expect(customEditorRegistry.match("x.toml")).toBeUndefined();
    expect(opensWithSystem("report.xlsx", { pdfPreview: true })).toBe(true);
  });

  it("maps TextMate scopes onto Monaco theme token names", () => {
    expect(mapTextMateScopesToMonacoToken(["source.toml", "comment.line.number-sign.toml"])).toBe("comment");
    expect(mapTextMateScopesToMonacoToken(["source.ts", "comment.block.documentation.ts"])).toBe("comment.doc");
    expect(mapTextMateScopesToMonacoToken(["source.ts", "string.quoted.double.ts"])).toBe("string");
    expect(mapTextMateScopesToMonacoToken(["source.ts", "keyword.control.flow.ts"])).toBe("keyword");
    expect(mapTextMateScopesToMonacoToken(["source.ts", "constant.numeric.decimal.ts"])).toBe("number");
    expect(mapTextMateScopesToMonacoToken(["source.ts", "entity.name.type.class.ts"])).toBe("type.identifier");
    expect(mapTextMateScopesToMonacoToken(["text.html", "entity.name.tag.html"])).toBe("tag");
    expect(mapTextMateScopesToMonacoToken(["text.html", "entity.other.attribute-name.html"])).toBe("attribute.name");
    expect(mapTextMateScopesToMonacoToken(["source.ts"])).toBe("");
  });

  it("converts VS Code language-configuration regex strings to RegExp for Monaco", () => {
    const conf = toMonacoLanguageConfig({
      comments: { lineComment: "#" },
      wordPattern: "[a-zA-Z_][a-zA-Z0-9_]*",
      indentationRules: {
        increaseIndentPattern: "^\\s*\\{$",
        decreaseIndentPattern: "^\\s*\\}$",
      },
      folding: {
        markers: { start: "^\\s*#region", end: "^\\s*#endregion" },
      },
      onEnterRules: [{ beforeText: "^\\s*//", action: { indent: "none" } }],
    });
    expect(conf.wordPattern).toBeInstanceOf(RegExp);
    const ind = conf.indentationRules as { increaseIndentPattern: unknown; decreaseIndentPattern: unknown };
    expect(ind.increaseIndentPattern).toBeInstanceOf(RegExp);
    expect(ind.decreaseIndentPattern).toBeInstanceOf(RegExp);
    const fold = conf.folding as { markers: { start: unknown; end: unknown } };
    expect(fold.markers.start).toBeInstanceOf(RegExp);
    expect(fold.markers.end).toBeInstanceOf(RegExp);
    const enter = conf.onEnterRules as Array<{ beforeText: unknown }>;
    expect(enter[0]?.beforeText).toBeInstanceOf(RegExp);
  });

  it("resolves icon theme paths relative to the theme JSON directory and bumps snapshots", async () => {
    const v0 = languageRegistry.getSnapshot();
    const ext = sampleExt({
      extension_path: "C:\\exts\\mat-icons",
      contributes: {
        iconThemes: [
          {
            id: "mat-icons",
            label: "Material Icons",
            path: "./dist/material-icons.json",
          },
        ],
      },
    });
    languageRegistry.ingest([ext]);
    expect(languageRegistry.getSnapshot()).toBeGreaterThan(v0);

    const spy = vi.spyOn(ideApi, "readFile").mockResolvedValueOnce({
      path: "C:\\exts\\mat-icons\\dist\\material-icons.json",
      encoding: "utf-8",
      content: JSON.stringify({
        iconDefinitions: {
          ts: { iconPath: "./../icons/typescript.svg" },
        },
        fileExtensions: { ts: "ts" },
      }),
      language: "json",
      is_binary: false,
      size: 100,
    });
    const v1 = languageRegistry.getSnapshot();
    await languageRegistry.setActiveIconTheme("mat-icons");
    expect(languageRegistry.getSnapshot()).toBeGreaterThan(v1);
    expect(languageRegistry.iconPathForFile("src/app.ts")).toBe("C:\\exts\\mat-icons\\icons\\typescript.svg");
    spy.mockRestore();
  });

  it("increments customEditorRegistry snapshot on ingest", () => {
    const s0 = customEditorRegistry.getSnapshot();
    customEditorRegistry.ingest([sampleExt()]);
    expect(customEditorRegistry.getSnapshot()).toBeGreaterThan(s0);
  });
});
