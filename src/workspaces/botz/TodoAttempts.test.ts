import { describe, expect, it } from "vitest";
import { attemptIsFailure, attemptLabel } from "./TodoAttempts";

describe("TodoAttempts helpers", () => {
  it("labels a running attempt and flags only infrastructure failures", () => {
    expect(attemptLabel({ outcome: null })).toBe("running");
    expect(attemptLabel({ outcome: "completed" })).toBe("completed");
    expect(attemptIsFailure({ outcome: "crashed" })).toBe(true);
    expect(attemptIsFailure({ outcome: "timed_out" })).toBe(true);
    expect(attemptIsFailure({ outcome: "blocked" })).toBe(false);
    expect(attemptIsFailure({ outcome: null })).toBe(false);
  });
});
