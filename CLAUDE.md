# AIRemote

Zero-dependency Node (>=20, ESM) server + single-file mobile web UI to drive local Claude Code sessions from a phone.

- `npm start` runs the server; `npm test` runs `node:test` unit tests (transcript parsing only).
- `server.js`: auth (token → HttpOnly cookie / Bearer), REST + SSE API, spawns `claude -p` (prompt via stdin).
- `lib/transcript.js`: pure functions turning `~/.claude/projects/*/<uuid>.jsonl` records into UI messages.
- `public/index.html`: vanilla JS UI; no build step. Keep it dependency-free.
- Never bind/launch the server with a real token in tests; use `HOST=127.0.0.1 AIREMOTE_TOKEN=test`.
- The token (`.token`) is gitignored — never commit or print it outside the startup banner.
- Use `.match()` rather than `RegExp.exec()` — the repo's security hook false-positives on `exec(`.
