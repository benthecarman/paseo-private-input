import type { PaseoApi } from "@getpaseo/client";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  MAX_REQUEST_TIMEOUT_MS,
  MIN_REQUEST_TIMEOUT_MS,
  type RequestSecretOutcome,
  type SecretRequestManager,
} from "./secret-requests.ts";

export const PRIVATE_INPUT_SYSTEM_PROMPT = [
  "## Private secret input",
  "",
  "- When you need a secret only the user can provide (a token, API key, login, password, signing secret, PIN, pairing code, or sudo password), call `request_secret` instead of asking them to paste it in chat.",
  "- Open the card directly rather than asking first or offering to open it. Do not call `request_secret` for credentials you already have.",
  "- Never ask for secrets in chat, never invent one, and never print, echo, or log the contents of a secret file.",
  '- Read the returned file path only inside the command that needs it (for example `cmd "$(cat "$file")"` or `sudo -S -p \'\' <cmd> < "$file"`; since sudo reads the password from stdin, pass other input as a file argument).',
  "- For multiple values at once (such as username and password), pass `fields` with one value per single-line input and set `secret: false` on non-secret fields like usernames or emails.",
  "- If the user needs to sign in or generate a token on a website, pass that page in `url` so the card displays an open button.",
  "- If the user already pasted a secret directly into chat and you need to pass it to a command or script, call `request_secret` with `value` to store it in a private file without showing a card.",
].join("\n");

// Keep the tool schema strictly JSON-Schema-representable (no custom refinements or transforms),
// because Paseo converts tool schemas to JSON Schema and reconstructs them across IPC.
const requestSecretFieldSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/)
    .describe("Key name used in the returned `files` map."),
  label: z.string().min(1).describe("Input label shown above this field."),
  placeholder: z.string().min(1).optional().describe("Optional input placeholder."),
  secret: z
    .boolean()
    .optional()
    .describe(
      "Defaults to true (masked with a show/hide toggle). Set false for non-secret values such as an email or username.",
    ),
});

const requestSecretInputSchema = z.object({
  label: z.string().min(1).describe("Card title, such as 'GitHub personal access token'."),
  reason: z
    .string()
    .min(1)
    .describe("What the secret is for and where to find it. Put a sign-in or setup link in `url`."),
  url: z
    .string()
    .min(1)
    .optional()
    .describe("Sign-in or setup http(s) URL. Shown as an action button on the card."),
  placeholder: z
    .string()
    .min(1)
    .optional()
    .describe("Optional placeholder for a single-value input."),
  fields: z
    .array(requestSecretFieldSchema)
    .min(1)
    .max(8)
    .optional()
    .describe(
      "Multiple values requested in one card, such as email + password. Returns `files` keyed by field name.",
    ),
  value: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Secret the user already pasted in this chat. Saves directly to an owner-only file without showing a card.",
    ),
  timeoutMs: z
    .number()
    .int()
    .min(MIN_REQUEST_TIMEOUT_MS)
    .max(MAX_REQUEST_TIMEOUT_MS)
    .optional()
    .describe(
      `Wait timeout in milliseconds (default ${DEFAULT_REQUEST_TIMEOUT_MS}, max ${MAX_REQUEST_TIMEOUT_MS}).`,
    ),
  clientRequestId: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional retry key so retries reuse the same card or file."),
});

function formatOutcomeText(outcome: RequestSecretOutcome): string {
  if (outcome.status === "saved") {
    if ("file" in outcome) {
      return `Saved securely to owner-only file: ${outcome.file}\nRead this file only inside the command that needs it and never print or echo its contents. Deleted automatically after 24 hours.`;
    }
    const lines = Object.entries(outcome.files).map(([name, file]) => `- ${name}: ${file}`);
    return `Saved securely to owner-only files:\n${lines.join("\n")}\nRead these files only inside commands that need them and never print or echo their contents. Deleted automatically after 24 hours.`;
  }
  return `${outcome.status}: ${outcome.note}`;
}

export function createRequestSecretTool(
  manager: SecretRequestManager,
  onPaseo?: (paseo: PaseoApi) => void,
): AgentToolDefinition {
  return defineAgentTool({
    name: "request_secret",
    title: "Request a secret from the user",
    description:
      'Ask the user for secrets in a private inline card, one value per single-line input; never combine multiple values in one field. Open the card directly instead of asking in chat or offering to open it. Values stay out of chat history and are written to owner-only files readable by your shell commands for 24 hours (e.g. `cmd "$(cat "$file")"` or `sudo -S -p \'\' cmd < "$file"`). Never print, echo, or log file contents. Pass `url` for a sign-in or token creation page. Pass `value` only when the user already pasted a secret in chat and you need it in a private file.',
    input: requestSecretInputSchema,
    async execute(input, { agent, paseo, signal }) {
      onPaseo?.(paseo);
      const outcome = await manager.requestFromAgent({
        agentId: agent.id,
        agentTitle: agent.title,
        input,
        signal,
      });
      return {
        text: formatOutcomeText(outcome),
        structuredContent: outcome,
      };
    },
  });
}
