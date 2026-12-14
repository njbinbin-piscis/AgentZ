// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { useState } from "react";
import "../../../i18n";
import LlmProvidersSection, {
  groupLlmProviders,
  makeModelProfileId,
  providerGroupKey,
} from "./LlmProvidersSection";
import type { LlmProviderConfig, LlmSettings } from "../../../services/tauri/settings";

const fetchProviderModelsMock = vi.fn();

vi.mock("../../../services/tauri/settings", () => ({
  fetchProviderModels: (...args: unknown[]) => fetchProviderModelsMock(...args),
}));

function makeSettings(llmProviders: LlmProviderConfig[]): LlmSettings {
  return {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    custom_base_url: "",
    max_tokens: 0,
    context_window: 0,
    max_iterations: 200,
    policy_mode: "balanced",
    enable_streaming: true,
    language: "en",
    vision_enabled: false,
    anthropic_api_key: "",
    openai_api_key: "",
    deepseek_api_key: "",
    qwen_api_key: "",
    minimax_api_key: "",
    zhipu_api_key: "",
    kimi_api_key: "",
    opencode_api_key: "",
    llm_providers: llmProviders,
    mcp_servers: [],
  };
}

function Harness({
  initialProviders,
  onSetDefault = vi.fn(),
}: {
  initialProviders: LlmProviderConfig[];
  onSetDefault?: (provider: string, model: string, baseUrl: string, key?: string) => void;
}) {
  const [form, setForm] = useState<LlmSettings>(() => makeSettings(initialProviders));
  const [flash, setFlash] = useState<string | null>(null);
  return (
    <LlmProvidersSection
      form={form}
      secretPresence={{ "provider:relay-sonnet": true }}
      pendingSecretDeletes={[]}
      flashProviderId={flash}
      providerLabel={(p) => p}
      onChangeProviders={(next) => setForm((prev) => ({ ...prev, llm_providers: next }))}
      onSetDefaultModel={onSetDefault}
      onSetFlashProvider={setFlash}
      onQueueSecretDeletes={() => {}}
      onClearSecretDeletes={() => {}}
      renderModelSampling={() => null}
    />
  );
}

describe("LlmProvidersSection", () => {
  beforeEach(() => {
    fetchProviderModelsMock.mockReset();
  });

  it("groups multiple models sharing provider + normalized base URL into one card", () => {
    const groups = groupLlmProviders([
      {
        id: "relay-1",
        label: "Sonnet",
        provider: "anthropic_custom",
        model: "claude-sonnet-4-5",
        api_key: "",
        base_url: "https://relay.example.com/",
        max_tokens: 0,
      },
      {
        id: "relay-2",
        label: "Opus",
        provider: "anthropic_custom",
        model: "claude-opus-4-1",
        api_key: "",
        base_url: "https://relay.example.com",
        max_tokens: 0,
      },
      {
        id: "oai-1",
        label: "GPT-4o",
        provider: "openai",
        model: "gpt-4o",
        api_key: "",
        base_url: "https://api.openai.com/v1",
        max_tokens: 0,
      },
    ]);

    expect(groups).toHaveLength(2);
    expect(groups[0].key).toBe(providerGroupKey("anthropic_custom", "https://relay.example.com"));
    expect(groups[0].models).toHaveLength(2);
    expect(groups[1].models).toHaveLength(1);
  });

  it("generates deduplicated profile ids for discovered models", () => {
    const existing = new Set(["anthropic_custom-claude-sonnet-4-5"]);
    expect(makeModelProfileId("anthropic_custom", "claude-sonnet-4-5", existing)).toBe(
      "anthropic_custom-claude-sonnet-4-5-2",
    );
  });

  it("fetches /models, filters, and lets the user toggle multiple models under one provider", async () => {
    fetchProviderModelsMock.mockResolvedValueOnce([
      { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
      { id: "claude-opus-4-1", display_name: "Claude Opus 4.1" },
      { id: "claude-haiku-3-5", display_name: "Claude Haiku 3.5" },
    ]);

    const onSetDefault = vi.fn();
    render(
      <Harness
        initialProviders={[
          {
            id: "relay-sonnet",
            label: "Claude Sonnet 4.5",
            provider: "anthropic_custom",
            model: "claude-sonnet-4-5",
            api_key: "",
            base_url: "https://relay.example.com",
            max_tokens: 0,
          },
        ]}
        onSetDefault={onSetDefault}
      />,
    );

    const fetchBtn = screen.getByRole("button", { name: /\/models/i });
    fireEvent.click(fetchBtn);

    await waitFor(() => {
      expect(fetchProviderModelsMock).toHaveBeenCalledWith({
        provider: "anthropic_custom",
        base_url: "https://relay.example.com",
        api_key: "",
        secret_references: ["provider:relay-sonnet", "model:anthropic"],
      });
    });

    const opusCheckbox = await screen.findByLabelText(/claude-opus-4-1/i);
    expect((opusCheckbox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(opusCheckbox);

    await waitFor(() => {
      expect((opusCheckbox as HTMLInputElement).checked).toBe(true);
    });
    expect(screen.getAllByText("Claude Opus 4.1").length).toBeGreaterThanOrEqual(2);
  });
});
