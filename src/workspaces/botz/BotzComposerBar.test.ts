import { describe, expect, it } from "vitest";
import type { AgentInfo } from "../../services/tauri/agents";
import { agentForMember } from "./BotzComposerBar";

const agent = (id: string, koi: string | null): AgentInfo => ({
  id,
  name: id,
  role: "",
  icon: "",
  color: "",
  description: "",
  skills: [],
  tools: [],
  mcp_servers: [],
  connectors: [],
  llm_provider_id: null,
  koi_id: koi,
});

describe("agentForMember", () => {
  it("prefers the koi id, then the handle", () => {
    const list = [agent("coder", "k1"), agent("writer", null)];
    expect(agentForMember(list, "k1", "x")?.id).toBe("coder");
    expect(agentForMember(list, "k9", "writer")?.id).toBe("writer");
    expect(agentForMember(list, "k9", "nobody")).toBeUndefined();
  });
});