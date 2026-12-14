import { describe, expect, it, vi, afterEach } from "vitest";
import { satisfies } from "../../extensions/semver";

vi.mock("./vsix", async (importOriginal) => {
  // Re-import real module symbols we don't stub — only mock fetch via global.
  return await importOriginal<typeof import("./vsix")>();
});

import { openVsxMeta, openVsxPickCompatible, selectOpenVsxDownload } from "./vsix";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("openVsxPickCompatible", () => {
  it("prefers a older compatible build when latest engines are too new", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith("/versions")) {
          return {
            ok: true,
            json: async () => ({ versions: { "2.0.0": "", "1.5.0": "", "1.0.0": "" } }),
          };
        }
        if (u.endsWith("/2.0.0")) {
          return {
            ok: true,
            json: async () => ({
              files: { download: "https://example/2.0.0.vsix" },
              engines: { vscode: "^1.200.0" },
            }),
          };
        }
        if (u.endsWith("/1.5.0")) {
          return {
            ok: true,
            json: async () => ({
              files: { download: "https://example/1.5.0.vsix" },
              engines: { vscode: "^1.90.0" },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }),
    );

    const pick = await openVsxPickCompatible("pub", "ext", "1.105.0", "2.0.0", satisfies);
    expect(pick.version).toBe("1.5.0");
    expect(pick.compatible).toBe(true);
    expect(pick.fellBack).toBe(true);
    expect(pick.download).toContain("1.5.0");
  });

  it("returns latest with compatible=false when no version matches", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith("/versions")) {
          return { ok: true, json: async () => ({ versions: { "9.0.0": "" } }) };
        }
        return {
          ok: true,
          json: async () => ({
            files: { download: "https://example/9.0.0.vsix" },
            engines: { vscode: "^1.200.0" },
          }),
        };
      }),
    );

    const pick = await openVsxPickCompatible("pub", "ext", "1.105.0", undefined, satisfies);
    expect(pick.version).toBe("9.0.0");
    expect(pick.compatible).toBe(false);
    expect(pick.fellBack).toBe(false);
  });

  it("selects the host targetPlatform VSIX over universal for rust-analyzer", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith("/versions")) {
          return { ok: true, json: async () => ({ versions: { "0.4.3153": "" } }) };
        }
        return {
          ok: true,
          json: async () => ({
            targetPlatform: "universal",
            files: {
              download: "https://open-vsx.org/api/rust-lang/rust-analyzer/0.4.3153/file/rust-lang.rust-analyzer-0.4.3153.vsix",
            },
            downloads: {
              universal: "https://open-vsx.org/api/rust-lang/rust-analyzer/0.4.3153/file/rust-lang.rust-analyzer-0.4.3153.vsix",
              "linux-x64": "https://open-vsx.org/api/rust-lang/rust-analyzer/linux-x64/0.4.3153/file/rust-lang.rust-analyzer-0.4.3153@linux-x64.vsix",
              "linux-arm64": "https://open-vsx.org/api/rust-lang/rust-analyzer/linux-arm64/0.4.3153/file/rust-lang.rust-analyzer-0.4.3153@linux-arm64.vsix",
            },
            engines: { vscode: "^1.144.0" },
          }),
        };
      }),
    );

    const pick = await openVsxPickCompatible(
      "rust-lang",
      "rust-analyzer",
      "1.105.0",
      "0.4.3153",
      satisfies,
      12,
      "linux-x64",
    );
    expect(pick.download).toContain("@linux-x64.vsix");
    expect(pick.targetPlatform).toBe("linux-x64");
  });

  it("falls back to explicit targetPlatform endpoint when default endpoint returns 404", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith("/linux-arm64/1.0.0")) {
          return {
            ok: true,
            json: async () => ({
              targetPlatform: "linux-arm64",
              files: { download: "https://example/ext-1.0.0@linux-arm64.vsix" },
              engines: { vscode: "^1.90.0" },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      }),
    );

    const meta = await openVsxMeta("pub", "platform-only", "1.0.0", "linux-arm64");
    expect(meta.download).toBe("https://example/ext-1.0.0@linux-arm64.vsix");
    expect(meta.targetPlatform).toBe("linux-arm64");
  });

  it("falls back to universal when extension has no platform-specific build", () => {
    const picked = selectOpenVsxDownload(
      {
        targetPlatform: "universal",
        files: { download: "https://example/theme-1.0.0.vsix" },
        downloads: { universal: "https://example/theme-1.0.0.vsix" },
      },
      "linux-x64",
    );
    expect(picked.download).toBe("https://example/theme-1.0.0.vsix");
    expect(picked.targetPlatform).toBe("universal");
  });
});
