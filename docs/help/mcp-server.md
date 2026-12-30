# Control CanAI from external AI (MCP)

Connect Claude Desktop, Cursor, or another MCP client to inspect, arrange, and edit local boards live.

**Category:** [Settings and access](./README.md#settings-and-access)

## Steps

### 1. Open Settings → MCP

Open Settings → MCP to turn the local MCP server on or off and control whether external AI apps can start paid fal.ai generations.

![CanAI Settings showing the MCP section with local server and generation toggles](../../client/public/help/mcp-server-1.svg)

### 2. Copy the HTTP URL or JSON config

Choose Cursor / HTTP or Antigravity (HTTP) for a direct Streamable HTTP endpoint, or choose Antigravity (stdio) or Claude Desktop (stdio) to copy the auto-port local bridge config.

![MCP connection format switcher showing the HTTP endpoint and stdio JSON configuration](../../client/public/help/mcp-server-2.svg)

### 3. Watch live board updates

While CanAI is running, external models read boards, render previews, arrange items, add media, and run local tools live on open Desktop and tablet canvases.

![An external AI client modifying cards on a live CanAI board](../../client/public/help/mcp-server-3.svg)

## Notes

- The MCP endpoint listens strictly on loopback 127.0.0.1 and is never exposed to LAN or the internet.
- Paid fal.ai generation over MCP is off by default and must be explicitly turned on in Settings → MCP. When off, external models can still view, arrange, add text or media, assemble sequences (MP4, Premiere XML, EDL), and run free local FFmpeg tools.
- Settings → MCP includes the local Agent playbook (SKILL.md) path and exposes canai://guide over MCP for local folder briefs, Seedance shotlists, 3×3 storyboards, sequence export, and external code-video or 3D engines working live on the board.
- Select cards on Desktop or iPad (or assign numeric marks or pin them to Assets) so external AI can target them directly over MCP.
- Idle MCP sessions expire automatically after 1 hour, and you can reset all active sessions anytime via Disconnect all in Settings → MCP.
- Settings → MCP is available on the desktop app only; LAN tablet browsers still show live board changes made by external AI.
- Open boards automatically reconnect their live MCP event stream after sleep or transient disconnects and refresh uncached snapshots so external changes appear without reloading the tab.
- The stdio bridge (used by Antigravity (stdio) and Claude Desktop) connects directly over loopback 127.0.0.1 and automatically tracks CanAI's active port when port 8787 is busy and CanAI switches to a fallback port such as 8788.
- If you move or upgrade a portable CanAI folder, copy the Antigravity (stdio) or Claude Desktop (stdio) JSON snippet again so the script path stays current.
- HTTP requests to /mcp require the local Bearer token shown in Settings → MCP; the stdio bridge loads it automatically from runtime-control.json.

## Related topics

- [Keep the local app portable](./settings-local.md)
- [Use the tablet client on a LAN](./tablet-lan.md)
- [Pick Auto or a model](./models.md)

---

[Help index](./README.md) · [README](../../README.md) · [Getting started](../../docs/GETTING-STARTED.md)
