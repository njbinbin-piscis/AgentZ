/// Anthropic Claude API client (Messages API, streaming SSE)
use super::{ContentBlock, LlmChunk, LlmClient, LlmRequest, LlmResponse, MessageContent, ToolCall};
use anyhow::{anyhow, Result};
use async_trait::async_trait;
use futures::StreamExt;
use reqwest::Client;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::mpsc::Sender;

const CLAUDE_API_URL: &str = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION: &str = "2023-06-01";

pub struct ClaudeClient {
    api_key: String,
    http: Client,
    messages_url: String,
    options: super::ClientOptions,
}

impl ClaudeClient {
    #[allow(dead_code)]
    pub fn new(api_key: &str) -> Self {
        Self::with_timeout(api_key, 120)
    }

    pub fn with_timeout(api_key: &str, read_timeout_secs: u32) -> Self {
        let secs = read_timeout_secs.max(30) as u64;
        let http = Client::builder()
            .read_timeout(std::time::Duration::from_secs(secs))
            .build()
            .unwrap_or_default();
        Self {
            api_key: api_key.to_string(),
            http,
            messages_url: CLAUDE_API_URL.to_string(),
            options: super::ClientOptions::default(),
        }
    }

    /// Override the endpoint root (e.g. `https://proxy.example.com` or
    /// `https://proxy.example.com/v1`). Empty / `None` keeps the default.
    pub fn with_base_url(mut self, base_url: Option<&str>) -> Self {
        if let Some(u) = base_url
            .map(|u| u.trim().trim_end_matches('/'))
            .filter(|u| !u.is_empty())
        {
            self.messages_url = if u.ends_with("/messages") {
                u.to_string()
            } else if u.ends_with("/v1") {
                format!("{u}/messages")
            } else {
                format!("{u}/v1/messages")
            };
        }
        self
    }

    pub fn with_options(mut self, options: super::ClientOptions) -> Self {
        self.options = options;
        self
    }

    fn build_body(&self, req: &LlmRequest) -> Value {
        let mut messages: Vec<Value> = Vec::with_capacity(req.messages.len());
        for m in &req.messages {
            let blocks: Vec<Value> = match &m.content {
                MessageContent::Text(t) => {
                    if t.is_empty() {
                        Vec::new()
                    } else {
                        vec![json!({"type": "text", "text": t})]
                    }
                }
                MessageContent::Blocks(blocks) => blocks
                    .iter()
                    .filter_map(|b| match b {
                        ContentBlock::Text { text } => {
                            if text.is_empty() {
                                None
                            } else {
                                Some(json!({"type": "text", "text": text}))
                            }
                        }
                        ContentBlock::Image { source } => Some(json!({
                            "type": "image",
                            "source": {
                                "type": source.source_type,
                                "media_type": source.media_type,
                                "data": source.data
                            }
                        })),
                        ContentBlock::ToolUse { id, name, input } => Some(json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": input
                        })),
                        ContentBlock::ToolResult {
                            tool_use_id,
                            content,
                            is_error,
                        } => Some(json!({
                            "type": "tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content,
                            "is_error": is_error
                        })),
                    })
                    .collect(),
            };
            // Anthropic Messages API rejects empty message content blocks (e.g. an
            // empty assistant turn persisted by an earlier failed/empty iteration).
            if blocks.is_empty() {
                continue;
            }
            // Anthropic requires strictly alternating user/assistant roles; merge
            // consecutive same-role messages (e.g. tool_result + user reminder).
            if let Some(last) = messages.last_mut() {
                if last.get("role").and_then(|r| r.as_str()) == Some(m.role.as_str()) {
                    if let Some(arr) = last.get_mut("content").and_then(|c| c.as_array_mut()) {
                        arr.extend(blocks);
                        continue;
                    }
                }
            }
            messages.push(json!({"role": m.role, "content": blocks}));
        }

        let mut body = json!({
            "model": req.model,
            "max_tokens": req.max_tokens,
            "messages": messages,
            "stream": req.stream,
        });

        if let Some(sys) = &req.system {
            body["system"] = json!(sys);
        }
        if let Some(t) = self.options.temperature {
            body["temperature"] = json!(t);
        }
        if let Some(p) = self.options.top_p {
            body["top_p"] = json!(p);
        }

        if !req.tools.is_empty() {
            let tools: Vec<Value> = req
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.input_schema,
                    })
                })
                .collect();
            body["tools"] = json!(tools);
        }

        body
    }
}

// ---------------------------------------------------------------------------
// SSE event types from Anthropic
// ---------------------------------------------------------------------------

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct SseEvent {
    #[serde(rename = "type")]
    event_type: String,
    #[serde(default)]
    delta: Option<Delta>,
    #[serde(default)]
    index: Option<usize>,
    #[serde(default)]
    content_block: Option<ContentBlockStart>,
    #[serde(default)]
    message: Option<MessageStart>,
    #[serde(default)]
    usage: Option<Usage>,
    #[serde(default)]
    error: Option<SseErrorPayload>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct SseErrorPayload {
    #[serde(rename = "type", default)]
    error_type: Option<String>,
    #[serde(default)]
    message: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct Delta {
    #[serde(rename = "type")]
    delta_type: Option<String>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    thinking: Option<String>,
    #[serde(default)]
    partial_json: Option<String>,
    #[serde(default)]
    stop_reason: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct ContentBlockStart {
    #[serde(rename = "type")]
    block_type: String,
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct MessageStart {
    #[serde(default)]
    usage: Option<Usage>,
}

#[allow(dead_code)]
#[derive(Debug, Deserialize)]
struct Usage {
    #[serde(default)]
    input_tokens: u32,
    #[serde(default)]
    output_tokens: u32,
}

#[derive(Default)]
struct ClaudeSseState {
    tool_bufs: std::collections::HashMap<usize, (String, String, String)>,
    input_tokens: u32,
    output_tokens: u32,
    any_output_sent: bool,
    saw_thinking: bool,
    saw_message_stop: bool,
    stop_reason: Option<String>,
}

impl ClaudeSseState {
    fn format_undrained_tool_bufs(&self) -> String {
        let mut keys: Vec<usize> = self.tool_bufs.keys().copied().collect();
        keys.sort_unstable();
        let desc: Vec<String> = keys
            .into_iter()
            .filter_map(|k| self.tool_bufs.get(&k))
            .map(|(id, name, args)| format!("{name}(id={id}, args_len={})", args.len()))
            .collect();
        format!(
            "protocol_error: stream ended with {} undrained tool call(s) still buffered [{}] — connection likely closed mid tool-call",
            desc.len(),
            desc.join(", ")
        )
    }

    async fn drain_tool_block(&mut self, idx: usize, tx: &Sender<LlmChunk>) -> Result<()> {
        if let Some((id, name, json_buf)) = self.tool_bufs.remove(&idx) {
            match super::json_repair::parse_tool_arguments(&json_buf) {
                Ok(input) => {
                    self.any_output_sent = true;
                    let _ = tx.send(LlmChunk::ToolUse { id, name, input }).await;
                }
                Err(e) => {
                    let msg = format!(
                        "tool_args_invalid: failed to parse arguments for tool \"{name}\" (id={id}, args_len={}): {e}",
                        json_buf.len()
                    );
                    let _ = tx.send(LlmChunk::Error(msg.clone())).await;
                    return Err(anyhow!(msg));
                }
            }
        }
        Ok(())
    }

    async fn process_line(&mut self, line: &str, tx: &Sender<LlmChunk>) -> Result<()> {
        let trimmed = line.trim();
        let Some(data) = trimmed.strip_prefix("data:").map(str::trim_start) else {
            return Ok(());
        };
        if data.is_empty() || data == "[DONE]" {
            return Ok(());
        }
        let Ok(event) = serde_json::from_str::<SseEvent>(data) else {
            return Ok(());
        };

        match event.event_type.as_str() {
            "message_start" => {
                if let Some(msg) = event.message {
                    if let Some(u) = msg.usage {
                        self.input_tokens = u.input_tokens;
                        if u.output_tokens > 0 {
                            self.output_tokens = u.output_tokens;
                        }
                    }
                }
            }
            "content_block_start" => {
                if let (Some(idx), Some(cb)) = (event.index, event.content_block) {
                    if cb.block_type == "tool_use" {
                        self.tool_bufs.insert(
                            idx,
                            (
                                cb.id.unwrap_or_default(),
                                cb.name.unwrap_or_default(),
                                String::new(),
                            ),
                        );
                    } else if cb.block_type == "thinking" || cb.block_type == "redacted_thinking" {
                        self.saw_thinking = true;
                    }
                }
            }
            "content_block_delta" => {
                if let Some(delta) = event.delta {
                    match delta.delta_type.as_deref() {
                        Some("text_delta") => {
                            if let Some(text) = delta.text {
                                if !text.is_empty() {
                                    self.any_output_sent = true;
                                    let _ = tx.send(LlmChunk::TextDelta(text)).await;
                                }
                            }
                        }
                        Some("thinking_delta") => {
                            if delta.thinking.as_deref().is_some_and(|s| !s.is_empty()) {
                                self.saw_thinking = true;
                            }
                        }
                        Some("input_json_delta") => {
                            if let (Some(idx), Some(partial)) = (event.index, delta.partial_json) {
                                if let Some(buf) = self.tool_bufs.get_mut(&idx) {
                                    buf.2.push_str(&partial);
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "content_block_stop" => {
                if let Some(idx) = event.index {
                    self.drain_tool_block(idx, tx).await?;
                }
            }
            "message_delta" => {
                if let Some(delta) = event.delta {
                    if let Some(sr) = delta.stop_reason {
                        self.stop_reason = Some(sr);
                    }
                }
                if let Some(u) = event.usage {
                    if u.output_tokens > 0 {
                        self.output_tokens = u.output_tokens;
                    }
                }
            }
            "message_stop" => {
                self.saw_message_stop = true;
                // Drain any tool calls whose content_block_stop was omitted by a proxy.
                let mut pending: Vec<usize> = self.tool_bufs.keys().copied().collect();
                pending.sort_unstable();
                for idx in pending {
                    self.drain_tool_block(idx, tx).await?;
                }
                let _ = tx
                    .send(LlmChunk::Done {
                        input_tokens: self.input_tokens,
                        output_tokens: self.output_tokens,
                    })
                    .await;
            }
            "error" => {
                let (err_type, err_msg) = match event.error {
                    Some(e) => (
                        e.error_type.unwrap_or_else(|| "api_error".to_string()),
                        e.message.unwrap_or_else(|| data.to_string()),
                    ),
                    None => ("api_error".to_string(), data.to_string()),
                };
                let msg = format!("Claude stream error ({err_type}): {err_msg}");
                tracing::warn!("{}", msg);
                let _ = tx.send(LlmChunk::Error(msg.clone())).await;
                return Err(anyhow!(msg));
            }
            _ => {}
        }
        Ok(())
    }

    async fn finish(&mut self, tx: &Sender<LlmChunk>) -> Result<()> {
        if !self.tool_bufs.is_empty() {
            let msg = self.format_undrained_tool_bufs();
            tracing::warn!("{}", msg);
            let _ = tx.send(LlmChunk::Error(msg.clone())).await;
            return Err(anyhow!(msg));
        }

        if !self.any_output_sent && !self.saw_message_stop {
            let msg = "protocol_error: stream ended with no text, no tool calls, and no message_stop sentinel — connection likely closed before the response started".to_string();
            tracing::warn!("{}", msg);
            let _ = tx.send(LlmChunk::Error(msg.clone())).await;
            return Err(anyhow!(msg));
        }

        if !self.saw_message_stop && self.any_output_sent {
            let _ = tx
                .send(LlmChunk::Done {
                    input_tokens: self.input_tokens,
                    output_tokens: self.output_tokens,
                })
                .await;
        }
        Ok(())
    }
}

#[async_trait]
impl LlmClient for ClaudeClient {
    async fn stream(&self, req: LlmRequest, tx: Sender<LlmChunk>) -> Result<()> {
        let mut req_with_stream = req.clone();
        req_with_stream.stream = true;

        let body = self.build_body(&req_with_stream);

        let response = self
            .http
            .post(&self.messages_url)
            .header("x-api-key", &self.api_key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            return Err(anyhow!("Claude API error {}: {}", status, text));
        }

        let mut stream = response.bytes_stream();
        let mut byte_buf: Vec<u8> = Vec::new();
        let mut state = ClaudeSseState::default();

        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(c) => c,
                Err(e) => {
                    return Err(anyhow!("error decoding response body: {}", e));
                }
            };
            byte_buf.extend_from_slice(&chunk);

            // Split on raw `b'\n'` so multi-byte UTF-8 sequences split across
            // TCP packets are never corrupted and both LF and CRLF SSE framing work.
            while let Some(pos) = byte_buf.iter().position(|&b| b == b'\n') {
                let raw_line: Vec<u8> = byte_buf.drain(..=pos).collect();
                let line = String::from_utf8_lossy(&raw_line);
                state.process_line(&line, &tx).await?;
            }
        }

        if !byte_buf.is_empty() {
            let line = String::from_utf8_lossy(&byte_buf);
            state.process_line(&line, &tx).await?;
        }

        state.finish(&tx).await
    }

    async fn complete(&self, req: LlmRequest) -> Result<LlmResponse> {
        let mut req_no_stream = req.clone();
        req_no_stream.stream = false;
        let body = self.build_body(&req_no_stream);

        let response = self
            .http
            .post(&self.messages_url)
            .header("x-api-key", &self.api_key)
            .header("anthropic-version", ANTHROPIC_VERSION)
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await?;

        if !response.status().is_success() {
            let status = response.status();
            let text = response.text().await.unwrap_or_default();
            return Err(anyhow!("Claude API error {}: {}", status, text));
        }

        let body = response.bytes().await?;
        let val: Value = serde_json::from_slice(&body).map_err(|e| {
            let preview: String = String::from_utf8_lossy(&body).chars().take(200).collect();
            anyhow!(
                "Claude response JSON decode error: {} (body preview: {})",
                e,
                preview
            )
        })?;
        let mut text = String::new();
        let mut tool_calls = Vec::new();

        if let Some(content) = val["content"].as_array() {
            for block in content {
                match block["type"].as_str() {
                    Some("text") => {
                        if let Some(t) = block["text"].as_str() {
                            text.push_str(t);
                        }
                    }
                    Some("tool_use") => {
                        tool_calls.push(ToolCall {
                            id: block["id"].as_str().unwrap_or("").to_string(),
                            name: block["name"].as_str().unwrap_or("").to_string(),
                            input: block["input"].clone(),
                        });
                    }
                    _ => {}
                }
            }
        }

        Ok(LlmResponse {
            content: text,
            tool_calls,
            input_tokens: val["usage"]["input_tokens"].as_u64().unwrap_or(0) as u32,
            output_tokens: val["usage"]["output_tokens"].as_u64().unwrap_or(0) as u32,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{ClaudeClient, ClaudeSseState, CLAUDE_API_URL};
    use crate::llm::{LlmChunk, LlmMessage, LlmRequest, MessageContent};
    use serde_json::json;

    #[test]
    fn with_base_url_supports_anthropic_compatible_endpoints() {
        assert_eq!(
            ClaudeClient::with_timeout("k", 60)
                .with_base_url(None)
                .messages_url,
            CLAUDE_API_URL
        );
        assert_eq!(
            ClaudeClient::with_timeout("k", 60)
                .with_base_url(Some("https://relay.example.com/"))
                .messages_url,
            "https://relay.example.com/v1/messages"
        );
        assert_eq!(
            ClaudeClient::with_timeout("k", 60)
                .with_base_url(Some("https://relay.example.com/v1"))
                .messages_url,
            "https://relay.example.com/v1/messages"
        );
        assert_eq!(
            ClaudeClient::with_timeout("k", 60)
                .with_base_url(Some("https://relay.example.com/custom/v1/messages"))
                .messages_url,
            "https://relay.example.com/custom/v1/messages"
        );
    }

    #[test]
    fn build_body_strips_empty_messages_and_merges_consecutive_same_roles() {
        let client = ClaudeClient::with_timeout("k", 60);
        let req = LlmRequest {
            model: "claude-sonnet-4-5".into(),
            messages: vec![
                LlmMessage {
                    role: "user".into(),
                    content: MessageContent::text("first"),
                },
                LlmMessage {
                    role: "assistant".into(),
                    content: MessageContent::text(""),
                },
                LlmMessage {
                    role: "user".into(),
                    content: MessageContent::text("second"),
                },
            ],
            system: None,
            tools: vec![],
            max_tokens: 4096,
            stream: true,
            vision_override: None,
        };
        let body = client.build_body(&req);
        let msgs = body["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 1);
        assert_eq!(msgs[0]["role"], "user");
        assert_eq!(
            msgs[0]["content"],
            json!([
                {"type": "text", "text": "first"},
                {"type": "text", "text": "second"}
            ])
        );
    }

    #[tokio::test]
    async fn sse_parser_handles_crlf_compact_data_and_tool_calls() {
        let (tx, mut rx) = tokio::sync::mpsc::channel(16);
        let mut state = ClaudeSseState::default();
        let payload = concat!(
            "event: message_start\r\n",
            "data:{\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":12}}}\r\n\r\n",
            "event: content_block_start\r\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\r\n\r\n",
            "event: content_block_delta\r\n",
            "data:{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"你好\"}}\r\n\r\n",
            "event: content_block_start\r\n",
            "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_1\",\"name\":\"code_run\"}}\r\n\r\n",
            "event: content_block_delta\r\n",
            "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"cmd\\\":\\\"ls\\\"}\"}}\r\n\r\n",
            "event: content_block_stop\r\n",
            "data: {\"type\":\"content_block_stop\",\"index\":1}\r\n\r\n",
            "event: message_delta\r\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":9}}\r\n\r\n",
            "event: message_stop\r\n",
            "data: {\"type\":\"message_stop\"}\r\n\r\n",
        );
        for line in payload.split('\n') {
            state.process_line(line, &tx).await.unwrap();
        }
        state.finish(&tx).await.unwrap();
        drop(tx);

        let mut chunks = Vec::new();
        while let Some(c) = rx.recv().await {
            chunks.push(c);
        }
        assert!(matches!(&chunks[0], LlmChunk::TextDelta(t) if t == "你好"));
        assert!(matches!(&chunks[1], LlmChunk::ToolUse { id, name, input } if id == "tu_1" && name == "code_run" && input["cmd"] == "ls"));
        assert!(matches!(&chunks[2], LlmChunk::Done { input_tokens: 12, output_tokens: 9 }));
    }

    #[tokio::test]
    async fn sse_parser_errors_on_error_event_undrained_tool_and_premature_empty_eof() {
        let (tx, _rx) = tokio::sync::mpsc::channel(8);
        let mut state = ClaudeSseState::default();
        let err = state
            .process_line(
                "data: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}",
                &tx,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("overloaded_error"));

        let mut state2 = ClaudeSseState::default();
        let err2 = state2.finish(&tx).await.unwrap_err();
        assert!(err2.to_string().contains("stream ended with no text"));

        let mut state3 = ClaudeSseState::default();
        state3
            .process_line(
                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_2\",\"name\":\"shell\"}}",
                &tx,
            )
            .await
            .unwrap();
        let err3 = state3.finish(&tx).await.unwrap_err();
        assert!(err3.to_string().contains("undrained tool call"));
    }
}
