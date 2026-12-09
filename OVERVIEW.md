Private Input lets coding agents ask for tokens, passwords, API keys, and other secrets through a private inline card instead of chat history.

## How it works

When an interactive agent opens, the plugin attaches the `request_secret` tool and adds prompt instructions telling the agent to use it instead of asking for secrets in chat. When the agent calls `request_secret`, Paseo displays an inline input card in that agent's conversation on desktop, web, and mobile, and sends a notification that the agent is waiting.

Values entered in the card are sent directly over plugin RPC to the plugin process on the daemon and written atomically to owner-only files (`0600`) inside an owner-only directory (`0700`) under `$PASEO_HOME/plugin-data/paseo-private-input/files` (with a local salt file `salt.bin`). The agent receives only the temporary file path so its shell commands can read the credential without the raw value ever entering the conversation transcript or model context. Once answered, the card collapses into a single status line.

You can also open a private card proactively in any agent chat with the `/secret [label]` slash command or the "Provide secret privately" Command Center action. Saving writes the value to a temporary owner-only file and queues a message to the agent containing only the file path. If a secret was already pasted in chat, the agent can pass it via `request_secret` `value` mode to save it directly into a temporary file without displaying a card.

## Requirements

Requires Paseo 0.20.3 or later. Works with interactive agents on macOS, Linux, and Windows.

## Capabilities and limits

- Supports single-value and multi-field cards (up to 8 fields), with per-field masking and a show/hide toggle.
- Displays an optional sign-in or token creation link button when an `http` or `https` URL is supplied, opening externally only when clicked.
- Automatically deletes stored secret files 24 hours after creation via startup and hourly cleanup sweeps.
- Cancels pending cards when the agent stops, is archived, times out, or the plugin reloads.
- Stored files are readable by processes running as the daemon OS user for up to 24 hours so the agent's commands can consume them.
- Makes no network requests and spawns no subprocesses; secrets stay on the daemon machine.
