# AgentZ 1.1.4 release notes

Release date: 2026-12-14. See the 1.1.4 entry in `CHANGELOG.md`.

## Fixed

- **Anthropic & OpenAI SSE stream reliability.** Raw-byte `\n`-framed SSE parsing handles CRLF/LF delimiters, UTF-8 multi-byte boundaries, compact `data:{...}` frames, EOF flushing, inline SSE error events, undrained tool calls, and premature empty streams (automatically retried as transient upstream errors). Anthropic request assembly also strips empty messages and merges consecutive same-role turns.
- **Empty-reply recovery in `AgentLoop`.** When a model ends an iteration silently with no visible text and no tool calls, `AgentLoop` automatically retries up to twice before emitting a clear notice, and never writes empty `assistant: ""` turns into session history.
- **WorkZ & BotZ iteration parity.** `Auto` (`max_tokens: 0`) now defaults to `8192` instead of `1024` in both main chat (`resolve_llm_runtime`) and BotZ member Koi turns (`run_piscis_turn_cancellable`). BotZ member turns also preserve `ClientOptions` (`temperature`/`top_p`/`thinking`), skip persisting empty tool-only DB rows, emit `empty_reply` in `agent_final`, and surface `notice` / `error` / `empty_reply` banners in `RoomView` and `BotHomePage` alongside WorkZ's fixed empty-reply toast.
