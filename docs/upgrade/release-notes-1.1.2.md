# AgentZ 1.1.2 release notes

Release date: 2026-12-14. See the 1.1.2 entry in `CHANGELOG.md`.

## Added

- **Provider-grouped multi-model LLM management.** Models sharing the same `(provider, base_url)` are managed together inside a single Provider Card with one shared Base URL and API Key, plus per-model controls (Default, Flash, collapsible options, remove). Backward-compatible with existing `llm_providers` configs; newly enabled models under an existing provider inherit its saved backend secret automatically.
- **`/models` auto-discovery & multi-select.** Added `llm_fetch_models` supporting OpenAI-compatible (`GET <base>/models`), Anthropic-compatible (`GET <base>/v1/models`), and Ollama responses, using inline keys or saved backend secret references. Users can search, batch-toggle, or manually add model IDs directly inside each Provider Card or beside the main model input.
- **Custom Anthropic-compatible API endpoints (`anthropic_custom`).** Added the `anthropic_custom` preset and unlocked custom `base_url` configuration for both `anthropic` and `anthropic_custom` across Settings, provider key persistence, and the remote LLM proxy.

## Upgrade notes

- Existing `llm_providers` entries are automatically grouped by provider and normalized base URL on load with no manual migration required.
