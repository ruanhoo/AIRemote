# AIRemote

Lightweight, zero-dependency phone UI for your local Claude Code sessions.

- **Browse** every session in `~/.claude/projects` (VS Code, terminal, anything).
- **Watch live** — the transcript streams to your phone as Claude works, including tool calls.
- **Send prompts** to an existing session (`claude -p --resume`) or **start a new one** in any folder.
- **Stop** a running turn. Optional **fork** so the original session isn't touched.

## Run

```sh
npm start            # prints a login link (and a QR code if `qrencode` is installed)
```

Open the printed `http://<mac-ip>:8787/?token=…` link on your phone once; it sets a cookie.
Phone and Mac must be on the same network — for access away from home use [Tailscale](https://tailscale.com)
(or any VPN) and open the `100.x.y.z` link.

| Env var | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | listen port |
| `HOST` | `0.0.0.0` | use `127.0.0.1` if you front it with a tunnel/reverse proxy |
| `AIREMOTE_TOKEN` | generated in `.token` | access token |
| `CLAUDE_BIN` | `claude` | path to the CLI |
| `CLAUDE_HOME` | `~/.claude` | where sessions live |

## Security — read this

Anyone holding the token can make Claude run commands as you. The token is 192 random bits, compared in constant
time, stored in an HttpOnly/SameSite=Strict cookie; POSTs also require JSON content-type and a same-origin `Origin`.
But traffic is plain HTTP, so **use it only on a network you trust or over Tailscale/VPN**, never on open Wi-Fi.
The "Bypass" permission mode skips all prompts; the UI asks for confirmation.

## How it works / limits

- Prompts run headless (`claude -p --permission-prompts none`), so anything that would need an interactive
  approval is **denied** rather than waiting. Pick a mode in the UI: *Accept edits*, *Plan*, *Auto*, *Bypass*.
- It can't type into the open VS Code chat panel. It appends to the same session file instead; VS Code won't show
  new turns until the session is reloaded. If the session is open and active in VS Code, tick **Fork** to avoid two
  writers on one transcript.
- Only one run per session at a time (409 otherwise).

## Layout

```
server.js          HTTP server, auth, SSE, claude process manager
lib/transcript.js  JSONL transcript -> UI messages
public/index.html  single-file mobile UI
test/              node:test unit tests (npm test)
```

## Ideas next

Remote approve/deny of tool permissions (needs the stream-json control protocol), push notifications when a turn
finishes, image upload, HTTPS via `tailscale serve`.
