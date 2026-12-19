//! The same server, in this process: `mosaic call` and the commands built on it (`board`, `todo`,
//! `calendar`, …) run a tool exactly as an MCP client would, over an in-memory pipe. One code path,
//! so a tool validates, refuses and answers the same from a terminal as from an agent.

use super::*;
use serde_json::{Value, json};
use tokio::io::{
    AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines, ReadHalf, WriteHalf,
};

/// A tool that answered with an error (`is_error`), or a call the server refused (unknown tool,
/// arguments that don't fit its schema).
#[derive(Debug)]
pub struct ToolFailure {
    /// The stable code tools answer with (`not_found`, `conflict`, `invalid`, …).
    pub code: String,
    pub message: String,
    /// The tool's whole error, for `--json`.
    pub body: Value,
}

impl std::fmt::Display for ToolFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ToolFailure {}

impl ToolFailure {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            code: code.into(),
            body: json!({ "code": code, "message": message }),
            message,
        }
    }

    fn refused(message: impl Into<String>) -> Self {
        Self::new("invalid", message)
    }

    /// The command line's exit code: 2 for something that isn't there, 3 for a stale revision or
    /// hash, 1 otherwise (as for the core's own errors).
    pub fn exit_code(&self) -> i32 {
        match self.code.as_str() {
            "not_found" => 2,
            "conflict" => 3,
            _ => 1,
        }
    }

    /// From a tool's error text: the core error as JSON, or plain words.
    fn from_tool(text: &str) -> Self {
        match serde_json::from_str::<Value>(text) {
            Ok(body) if body.get("code").is_some() => Self {
                code: body["code"].as_str().unwrap_or("error").to_string(),
                message: body["message"].as_str().unwrap_or(text).to_string(),
                body,
            },
            // rmcp's own words when the arguments don't fit the tool's schema.
            _ if text.starts_with("failed to deserialize parameters") => Self::new(
                "invalid",
                text.replacen(
                    "failed to deserialize parameters",
                    "the arguments don't fit",
                    1,
                ),
            ),
            _ => Self::new("error", text),
        }
    }
}

/// A connection to a server running in this process.
pub struct Local {
    to_server: WriteHalf<DuplexStream>,
    from_server: Lines<BufReader<ReadHalf<DuplexStream>>>,
    next_id: u64,
}

impl Local {
    /// Serves `ws` (already opened as the command line opens it) and completes the handshake.
    pub async fn start(
        ws: Workspace,
        root: PathBuf,
        may_change: Option<Vec<String>>,
    ) -> anyhow::Result<Self> {
        let server = MosaicMcp::new(Some(ws), VaultMode::Pinned, Some(root), may_change).unnamed();
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let (server_reads, server_writes) = tokio::io::split(theirs);
        tokio::spawn(async move {
            let transport = rmcp::transport::async_rw::AsyncRwTransport::new_server(
                server_reads,
                server_writes,
            )
            .with_max_line_length(MAX_MESSAGE_BYTES);
            if let Ok(service) = server.serve(transport).await {
                let _ = service.waiting().await;
            }
        });
        let (reads, to_server) = tokio::io::split(ours);
        let mut local = Self {
            to_server,
            from_server: BufReader::new(reads).lines(),
            next_id: 0,
        };
        local
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": { "name": "mosaic-cli", "version": env!("CARGO_PKG_VERSION") },
                }),
            )
            .await?
            .map_err(|e| anyhow::anyhow!("the tool server didn't start: {e}"))?;
        local
            .send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
            .await?;
        Ok(local)
    }

    /// Calls one tool. The answer is the tool's JSON, or its text when it answers in plain text.
    pub async fn call(&mut self, tool: &str, arguments: Value) -> anyhow::Result<Value> {
        let answer = self
            .request(
                "tools/call",
                json!({ "name": tool, "arguments": arguments }),
            )
            .await?
            .map_err(ToolFailure::refused)?;
        let text = answer["content"][0]["text"].as_str().unwrap_or_default();
        if answer["isError"].as_bool().unwrap_or(false) {
            return Err(ToolFailure::from_tool(text).into());
        }
        Ok(serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_string())))
    }

    async fn send(&mut self, message: Value) -> anyhow::Result<()> {
        let mut line = message.to_string();
        line.push('\n');
        self.to_server.write_all(line.as_bytes()).await?;
        self.to_server.flush().await?;
        Ok(())
    }

    /// One request and its answer: `Ok(result)`, or `Err(message)` when the server refused it.
    async fn request(
        &mut self,
        method: &str,
        params: Value,
    ) -> anyhow::Result<Result<Value, String>> {
        self.next_id += 1;
        let id = self.next_id;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        loop {
            let Some(line) = self.from_server.next_line().await? else {
                anyhow::bail!("the tool server stopped before answering");
            };
            let Ok(message) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if message.get("method").is_some() {
                // The server asking this side something (nothing does today): an empty answer, so
                // it never waits. Its notifications need none.
                if let Some(theirs) = message.get("id") {
                    self.send(json!({ "jsonrpc": "2.0", "id": theirs, "result": {} }))
                        .await?;
                }
                continue;
            }
            if message["id"].as_u64() != Some(id) {
                continue;
            }
            if let Some(error) = message.get("error") {
                return Ok(Err(error["message"]
                    .as_str()
                    .unwrap_or("the call was refused")
                    .to_string()));
            }
            return Ok(Ok(message["result"].clone()));
        }
    }
}

/// Every tool, for `mosaic tools`: name, description and argument schema.
pub fn tools() -> Vec<rmcp::model::Tool> {
    let mut all = MosaicMcp::new(None, VaultMode::Pinned, None, None)
        .tool_router
        .list_all();
    all.sort_by(|a, b| a.name.cmp(&b.name));
    all
}
