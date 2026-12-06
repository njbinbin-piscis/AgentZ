import { describe, expect, it } from "vitest";
import { mentionAt, shouldRecallHistory } from "./BotzComposer";

describe("BotZ composer helpers", () => {
  it("finds an @ mention only at the caret", () => {
    expect(mentionAt("hi @co", 6)).toEqual({ start: 3, query: "co" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("mail a@b", 8)).toBeNull();
    expect(mentionAt("hi @co there", 12)).toBeNull();
  });

  it("recalls history only from the edges of the text, like CodeZ and WorkZ", () => {
    expect(shouldRecallHistory("ArrowUp", 0, 0, 5)).toBe(true);
    expect(shouldRecallHistory("ArrowUp", 2, 2, 5)).toBe(false);
    expect(shouldRecallHistory("ArrowDown", 5, 5, 5)).toBe(true);
    expect(shouldRecallHistory("ArrowDown", 0, 5, 5)).toBe(false);
  });
});