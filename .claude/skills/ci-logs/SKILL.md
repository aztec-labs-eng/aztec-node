---
name: ci-logs
description: Analyze CI logs from ci.aztec-labs.com with the available CI log tool.
argument-hint: <url-or-log-id>
---

# CI Log Analysis

- Extract the log ID from the dashboard URL. Run IDs and child IDs both work.
- On Labsbox, prefer `ci_dashboard_log` when available. Pass `pattern` for focused matches.
- Otherwise, use `read_log` from the CI logs MCP at `https://ci.aztec-labs.com/mcp`.
- Start `read_log` at `offset=0`. Pass each `next_offset` back as `offset` to continue.
- A null `next_offset` marks the current end of the log.
- Sign in with Google when the CI logs MCP prompts for authentication.
- Delegate the log ID and focus to `analyze-logs` when it has the log tool.
- Otherwise, read the relevant pages and pass excerpts or a local file to the agent.
- Use `yarn ci dlog <id>` as a fallback when log access is already configured.
- Use configured `dlog` for `history_*` lookups.

## Example

- From `http://ci.aztec-labs.com/343c52b17688d2cd`, extract `343c52b17688d2cd`.
- Ask `analyze-logs` to identify the failure using that log ID.
