import { defineRpc, type RpcInput, type RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";

export const SECRET_REQUEST_TIMELINE_KIND = "secret-request";
export const SECRET_REQUEST_TIMELINE_VERSION = 1;
export const SECRET_REQUEST_DEFAULT_PLACEHOLDER = "Paste the secret";

export const MAX_SECRET_VALUE_LENGTH = 64 * 1024;
export const MAX_LABEL_LENGTH = 200;
export const MAX_REASON_LENGTH = 2_000;
export const MAX_URL_LENGTH = 2_048;
export const MAX_PLACEHOLDER_LENGTH = 200;

export const secretRequestFieldSchema = z.object({
  name: z
    .string()
    .min(1)
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,31}$/),
  label: z.string().min(1).max(MAX_LABEL_LENGTH),
  placeholder: z.string().min(1).max(MAX_PLACEHOLDER_LENGTH).optional(),
  secret: z.boolean().optional(),
});
export type SecretRequestField = z.infer<typeof secretRequestFieldSchema>;

export const secretRequestStatusSchema = z.enum([
  "pending",
  "saved",
  "declined",
  "cancelled",
  "timed_out",
]);
export type SecretRequestStatus = z.infer<typeof secretRequestStatusSchema>;

export const secretRequestModeSchema = z.enum(["agent", "manual"]);
export type SecretRequestMode = z.infer<typeof secretRequestModeSchema>;

export const secretRequestTimelineDataSchema = z.object({
  requestId: z.string().min(1),
  label: z.string().min(1),
  reason: z.string(),
  url: z.string().min(1).optional(),
  placeholder: z.string().min(1).optional(),
  fields: z.array(secretRequestFieldSchema).min(1).max(8).optional(),
  status: secretRequestStatusSchema,
  mode: secretRequestModeSchema.default("agent"),
});
export type SecretRequestTimelineData = z.infer<typeof secretRequestTimelineDataSchema>;

export const SECRET_REQUEST_UNSAVED_NOTE = {
  declined:
    "The user declined. Do not ask for it in chat or another way; say what is blocked and continue without it.",
  cancelled:
    "The card closed before it was answered. Ask again with a new clientRequestId only if the secret is still needed.",
  timed_out:
    "No answer arrived in time. Do not ask in chat; ask again with a new clientRequestId only if it is still needed.",
} as const;

export const SECRET_REQUEST_FAILURE_MESSAGES = {
  not_found: "This secret request no longer exists.",
  already_answered: "This secret request was already answered.",
  fields_mismatch: "This request asks for different values. Reload and try again.",
  agent_stopped: "The agent that asked has stopped, so this secret can't be used.",
  store_failed: "Could not store the secret.",
  record_failed: "Saved the secret, but could not update the request.",
  blank_value: "Enter a value before saving.",
  value_too_large: "This value is too large to save.",
} as const;

export type SecretRequestFailureReason = keyof typeof SECRET_REQUEST_FAILURE_MESSAGES;

export const secretRequestFailureReasonSchema = z.enum([
  "not_found",
  "already_answered",
  "fields_mismatch",
  "agent_stopped",
  "store_failed",
  "record_failed",
  "blank_value",
  "value_too_large",
]);

const trimmedNonEmptyString = z.string().trim().min(1).max(MAX_SECRET_VALUE_LENGTH);

export const secretRequestAnswerPayloadSchema = z.union([
  z.object({
    type: z.literal("save"),
    secret: trimmedNonEmptyString,
  }),
  z.object({
    type: z.literal("save"),
    values: z.record(z.string(), trimmedNonEmptyString),
  }),
  z.object({
    type: z.literal("decline"),
  }),
]);
export type SecretRequestAnswerPayload = z.infer<typeof secretRequestAnswerPayloadSchema>;

export const answerSecretRequestRpc = defineRpc({
  name: "secret-request.answer",
  input: z.object({
    agentId: z.string().min(1),
    requestId: z.string().min(1),
    answer: secretRequestAnswerPayloadSchema,
  }),
  output: z.union([
    z.object({
      ok: z.literal(true),
      status: z.enum(["saved", "declined"]),
      label: z.string().min(1),
      mode: secretRequestModeSchema,
    }),
    z.object({
      ok: z.literal(false),
      reason: secretRequestFailureReasonSchema,
      message: z.string().min(1),
    }),
  ]),
});

export type AnswerSecretRequestInput = RpcInput<typeof answerSecretRequestRpc>;
export type AnswerSecretRequestOutput = RpcOutput<typeof answerSecretRequestRpc>;

export const createManualSecretRequestRpc = defineRpc({
  name: "secret-request.create-manual",
  input: z.object({
    agentId: z.string().min(1),
    label: z.string().max(MAX_LABEL_LENGTH).optional(),
  }),
  output: z.object({
    requestId: z.string().min(1),
  }),
});

export type CreateManualSecretRequestInput = RpcInput<typeof createManualSecretRequestRpc>;
export type CreateManualSecretRequestOutput = RpcOutput<typeof createManualSecretRequestRpc>;

/** Returns a parsed http(s) URL, or null for any other scheme or invalid string. */
export function parseHttpUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "" ? url : null;
  } catch {
    return null;
  }
}

// Backticks, <angle brackets>, and markdown link targets (balanced parentheses allowed) keep their
// exact text; a bare link drops trailing sentence punctuation.
const REASON_LINK =
  /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\])+)/giu;

function trimPunctuation(link: string): string {
  let end = link.length;
  while (end > 0 && ".,;:!?)".includes(link[end - 1]!)) {
    const kept = link.slice(0, end);
    if (link[end - 1] === ")" && kept.split("(").length > kept.split(")").length - 1) break;
    end -= 1;
  }
  return link.slice(0, end);
}

function trimEmphasis(link: string, before: string): string {
  const run = /(\*{1,3}|_{1,3})$/u.exec(link)?.[1];
  if (run === undefined) return link;
  const escaped = run.replaceAll("*", "\\*");
  const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, "gu"))].at(-1);
  if (opener === undefined) return link;
  const closed = new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, "u").test(
    before.slice(opener.index + opener[0].length),
  );
  return closed ? link : trimPunctuation(link.slice(0, -run.length));
}

/** Finds a single distinct http(s) link inside `reason` when `url` was omitted. */
export function extractReasonLink(reason: string): string | undefined {
  if (reason.length === 0 || !reason.includes("http")) return undefined;
  const bounded = reason.length > MAX_REASON_LENGTH ? reason.slice(0, MAX_REASON_LENGTH) : reason;
  const raw = Array.from(bounded.matchAll(REASON_LINK), (match) => {
    const [, ticked, angled, target, bare] = match;
    if (bare === undefined) return ticked ?? angled ?? target ?? "";
    const before = bounded.slice(0, match.index);
    let link = trimPunctuation(bare);
    for (let next = trimEmphasis(link, before); next !== link; next = trimEmphasis(link, before)) {
      link = next;
    }
    return link;
  });
  const links = new Set(raw.map((link) => parseHttpUrl(link)?.href ?? link));
  return links.size === 1 ? [...links][0] : undefined;
}

/** Only http(s) URLs are surfaced as clickable buttons on the card. */
export function secretRequestLink(
  item: Pick<SecretRequestTimelineData, "url" | "reason">,
): { readonly href: string; readonly host: string } | null {
  const raw = item.url ?? extractReasonLink(item.reason);
  const url = raw === undefined ? null : parseHttpUrl(raw);
  return url === null ? null : { href: url.href, host: url.host };
}

export interface SecretRequestInputSpec {
  /** Key in local card state: the field name, or "" for a single-value request. */
  readonly key: string;
  readonly label: string;
  readonly placeholder: string;
  /** Masked with a show/hide toggle when true. */
  readonly secret: boolean;
}

export function secretRequestInputs(
  item: Pick<SecretRequestTimelineData, "label" | "placeholder" | "fields">,
): readonly SecretRequestInputSpec[] {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        placeholder: item.placeholder ?? SECRET_REQUEST_DEFAULT_PLACEHOLDER,
        secret: true,
      },
    ];
  }
  return item.fields.map((field) => ({
    key: field.name,
    label: field.label,
    placeholder: field.placeholder ?? "",
    secret: field.secret !== false,
  }));
}

/** Safe own-property lookup so field names like "constructor" never read Object.prototype. */
export function secretRequestValue(values: Readonly<Record<string, string>>, key: string): string {
  return Object.hasOwn(values, key) ? (values[key] ?? "") : "";
}

export function secretRequestPrivacyNote(
  item: Pick<SecretRequestTimelineData, "fields">,
): string {
  return item.fields === undefined
    ? "Kept out of chat, in a private file this agent's commands can read for 24 hours"
    : "Kept out of chat, in private files this agent's commands can read for 24 hours";
}

export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

export function secretRequestDisplay(
  item: Pick<SecretRequestTimelineData, "status">,
): SecretRequestDisplay {
  switch (item.status) {
    case "pending":
      return { kind: "pending" };
    case "saved":
      return {
        kind: "answered",
        outcome: "saved",
        label: "Saved securely and kept private",
      };
    case "declined":
      return {
        kind: "answered",
        outcome: "declined",
        label: "Declined",
      };
    case "cancelled":
    case "timed_out":
      return {
        kind: "answered",
        outcome: "ended",
        label: "Request ended",
      };
  }
}

export type SecretRequestReply =
  | { readonly type: "save"; readonly values: Readonly<Record<string, string>> }
  | { readonly type: "decline" };

/** Builds the RPC payload for an answer, or returns null while any required input is blank. */
export function buildSecretRequestAnswerInput(
  agentId: string,
  item: Pick<SecretRequestTimelineData, "requestId" | "label" | "placeholder" | "fields">,
  reply: SecretRequestReply,
): AnswerSecretRequestInput | null {
  const base = { agentId, requestId: item.requestId };
  if (reply.type === "decline") {
    return { ...base, answer: { type: "decline" } };
  }
  const entries = secretRequestInputs(item).map(
    (input) => [input.key, secretRequestValue(reply.values, input.key).trim()] as const,
  );
  if (entries.some(([, value]) => value.length === 0)) return null;
  if (item.fields === undefined) {
    return { ...base, answer: { type: "save", secret: entries[0]?.[1] ?? "" } };
  }
  return { ...base, answer: { type: "save", values: Object.fromEntries(entries) } };
}

/** Safe single-line label sanitization for messages sent back to an agent. */
export function sanitizeSingleLineLabel(label: string): string {
  return label
    .replace(/[\r\n\t]+/g, " ")
    .replace(/["`]/g, "'")
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
}

/** Safe message sent to the agent for proactive /secret submissions. */
export function formatManualSecretMessage(label: string, file: string): string {
  const safeLabel = sanitizeSingleLineLabel(label) || "Private secret";
  return `I saved "${safeLabel}" privately to \`${file}\` (readable for 24 hours). Read it only inside commands and never print or echo its contents.`;
}

const SAFE_FAILURE_MESSAGES = new Set<string>(Object.values(SECRET_REQUEST_FAILURE_MESSAGES));

/**
 * Only known server failure copy is shown inline; unexpected transport or validation errors fall
 * back to a generic message so typed secret text can never surface in the UI.
 */
export function secretRequestFailureMessage(resultOrError: unknown): string {
  if (
    typeof resultOrError === "object" &&
    resultOrError !== null &&
    "ok" in resultOrError &&
    resultOrError.ok === false &&
    "message" in resultOrError &&
    typeof resultOrError.message === "string" &&
    SAFE_FAILURE_MESSAGES.has(resultOrError.message)
  ) {
    return resultOrError.message;
  }
  return "Could not answer the request. Try again.";
}
