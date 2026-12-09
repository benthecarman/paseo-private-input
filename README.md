# paseo-private-input

A Paseo plugin that lets coding agents ask for tokens, API keys, passwords, and other secrets through a private inline card instead of chat history.

## Install

```bash
paseo plugin install git:benthecarman/paseo-private-input
```

## How it works

- Attaches the `request_secret` tool and usage guidance to interactive agents.
- When an agent calls `request_secret`, Paseo renders an inline private input card in the chat timeline (desktop, web, and mobile) and sends a notification.
- Submitted values are written atomically on the daemon to owner-only (`0600`) temporary files inside an owner-only (`0700`) directory under `$PASEO_HOME/plugin-data/paseo-private-input/files` and automatically removed after 24 hours.
- The agent receives only the file path(s) to consume inside shell commands (`cmd "$(cat "$file")"` or `sudo -S -p '' <cmd> < "$file"`), keeping raw secret values out of chat history and model context.
- Supports single-value and multi-field cards (with per-field masking and show/hide toggles), optional `http(s)` sign-in/setup links, and proactive secret entry via `/secret [label]` or the "Provide secret privately" Command Center action (saves privately and sends only the temporary file path to the agent).

## Development

```bash
npm install
npm run typecheck
npm test
paseo plugin install /absolute/path/to/paseo-private-input
paseo plugin reload paseo-private-input
```
