import { createHash, randomBytes } from "node:crypto";
import {
  MAX_LABEL_LENGTH,
  MAX_PLACEHOLDER_LENGTH,
  MAX_REASON_LENGTH,
  MAX_SECRET_VALUE_LENGTH,
  MAX_URL_LENGTH,
  SECRET_REQUEST_DEFAULT_PLACEHOLDER,
  SECRET_REQUEST_FAILURE_MESSAGES,
  SECRET_REQUEST_UNSAVED_NOTE,
  formatManualSecretMessage,
  parseHttpUrl,
  sanitizeSingleLineLabel,
  type AnswerSecretRequestInput,
  type AnswerSecretRequestOutput,
  type SecretRequestFailureReason,
  type SecretRequestField,
  type SecretRequestTimelineData,
} from "../shared/secret-request.ts";
import { DEFAULT_SECRET_TTL_MS, type SecretFileStore } from "./secret-store.ts";

// Paseo imposes a 10-minute ceiling on plugin agent tool calls; default slightly below that so
// timeouts resolve cleanly inside the tool and close the card before transport cancellation.
export const DEFAULT_REQUEST_TIMEOUT_MS = 9 * 60 * 1000;
export const MAX_REQUEST_TIMEOUT_MS = 580_000;
export const MIN_REQUEST_TIMEOUT_MS = 1_000;
const MANUAL_REQUEST_TTL_MS = DEFAULT_SECRET_TTL_MS;
const MAX_SETTLED_RECORDS = 1_000;

export interface RequestSecretToolInput {
  readonly label: string;
  readonly reason: string;
  readonly url?: string;
  readonly placeholder?: string;
  readonly fields?: readonly SecretRequestField[];
  readonly value?: string;
  readonly timeoutMs?: number;
  readonly clientRequestId?: string;
}

export type RequestSecretOutcome =
  | { readonly status: "saved"; readonly file: string }
  | { readonly status: "saved"; readonly files: Readonly<Record<string, string>> }
  | {
      readonly status: "declined" | "cancelled" | "timed_out";
      readonly note: string;
    };

export interface SecretRequestHost {
  appendTimeline(agentId: string, id: string, data: SecretRequestTimelineData): Promise<void>;
  sendAgentMessage(agentId: string, message: string): Promise<void>;
  notify(input: {
    readonly title: string;
    readonly body: string;
    readonly key: string;
    readonly agentId: string;
  }): Promise<void>;
}

interface PendingRequest {
  readonly requestId: string;
  readonly agentId: string;
  readonly clientRequestId?: string;
  readonly data: SecretRequestTimelineData;
  readonly promise: Promise<RequestSecretOutcome>;
  readonly resolve: (outcome: RequestSecretOutcome) => void;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: number;
  answering: boolean;
  closed: boolean;
}

type SettledRecord =
  | { readonly status: "saved"; readonly file: string; readonly settledAt: number; readonly idempotencyKey?: string }
  | {
      readonly status: "saved";
      readonly files: Readonly<Record<string, string>>;
      readonly settledAt: number;
      readonly idempotencyKey?: string;
    }
  | {
      readonly status: "declined" | "cancelled" | "timed_out";
      readonly settledAt: number;
      readonly idempotencyKey?: string;
    };

function failureOutput(reason: SecretRequestFailureReason): AnswerSecretRequestOutput {
  return {
    ok: false,
    reason,
    message: SECRET_REQUEST_FAILURE_MESSAGES[reason],
  };
}

function stableRequestId(agentId: string, clientRequestId?: string): string {
  if (clientRequestId === undefined) {
    return `sr_${randomBytes(12).toString("hex")}`;
  }
  const digest = createHash("sha256")
    .update(`${agentId}\u0000${clientRequestId}`)
    .digest("hex")
    .slice(0, 24);
  return `sr_${digest}`;
}

function idempotencyKey(agentId: string, clientRequestId: string): string {
  return `${agentId}\u0000${clientRequestId}`;
}

function extractAnswerValues(
  data: SecretRequestTimelineData,
  answer: Exclude<AnswerSecretRequestInput["answer"], { readonly type: "decline" }>,
):
  | { readonly ok: true; readonly entries: ReadonlyArray<readonly [string | undefined, string]> }
  | { readonly ok: false; readonly reason: "fields_mismatch" | "blank_value" | "value_too_large" } {
  if (data.fields === undefined) {
    if (!("secret" in answer)) return { ok: false, reason: "fields_mismatch" };
    const trimmed = answer.secret.trim();
    if (trimmed.length === 0) return { ok: false, reason: "blank_value" };
    if (trimmed.length > MAX_SECRET_VALUE_LENGTH) return { ok: false, reason: "value_too_large" };
    return { ok: true, entries: [[undefined, trimmed]] };
  }
  if (!("values" in answer)) return { ok: false, reason: "fields_mismatch" };
  const { values } = answer;
  if (Object.keys(values).length !== data.fields.length) {
    return { ok: false, reason: "fields_mismatch" };
  }
  const entries: Array<readonly [string, string]> = [];
  for (const field of data.fields) {
    if (!Object.hasOwn(values, field.name)) return { ok: false, reason: "fields_mismatch" };
    const raw = values[field.name];
    if (typeof raw !== "string") return { ok: false, reason: "fields_mismatch" };
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: false, reason: "blank_value" };
    if (trimmed.length > MAX_SECRET_VALUE_LENGTH) return { ok: false, reason: "value_too_large" };
    entries.push([field.name, trimmed]);
  }
  return { ok: true, entries };
}

export function normalizeToolInput(input: RequestSecretToolInput): {
  readonly ok: true;
  readonly value: {
    readonly label: string;
    readonly reason: string;
    readonly url?: string;
    readonly placeholder?: string;
    readonly fields?: readonly SecretRequestField[];
    readonly pastedValue?: string;
    readonly timeoutMs: number;
    readonly clientRequestId?: string;
  };
} | {
  readonly ok: false;
  readonly error: string;
} {
  const label = input.label.trim();
  if (label.length === 0) return { ok: false, error: "`label` must be a non-empty string." };
  if (label.length > MAX_LABEL_LENGTH) {
    return { ok: false, error: `\`label\` must be at most ${MAX_LABEL_LENGTH} characters.` };
  }
  const reason = input.reason.trim();
  if (reason.length === 0) return { ok: false, error: "`reason` must be a non-empty string." };
  if (reason.length > MAX_REASON_LENGTH) {
    return { ok: false, error: `\`reason\` must be at most ${MAX_REASON_LENGTH} characters.` };
  }

  let url: string | undefined;
  if (input.url !== undefined) {
    const trimmedUrl = input.url.trim();
    if (trimmedUrl.length > MAX_URL_LENGTH) {
      return { ok: false, error: `\`url\` must be at most ${MAX_URL_LENGTH} characters.` };
    }
    if (trimmedUrl.length > 0) {
      const parsed = parseHttpUrl(trimmedUrl);
      if (parsed === null) {
        return { ok: false, error: "`url` must be a valid http(s) URL." };
      }
      url = parsed.href;
    }
  }

  let placeholder: string | undefined;
  if (input.placeholder !== undefined) {
    const trimmed = input.placeholder.trim();
    if (trimmed.length > MAX_PLACEHOLDER_LENGTH) {
      return {
        ok: false,
        error: `\`placeholder\` must be at most ${MAX_PLACEHOLDER_LENGTH} characters.`,
      };
    }
    if (trimmed.length > 0) placeholder = trimmed;
  }

  let fields: SecretRequestField[] | undefined;
  if (input.fields !== undefined) {
    if (input.fields.length === 0 || input.fields.length > 8) {
      return { ok: false, error: "`fields` must contain between 1 and 8 entries." };
    }
    const seen = new Set<string>();
    fields = [];
    for (const field of input.fields) {
      const name = field.name.trim();
      const fieldLabel = field.label.trim();
      if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name)) {
        return {
          ok: false,
          error: `Invalid field name "${field.name}". Use letters, digits, or underscores starting with a letter.`,
        };
      }
      if (seen.has(name)) {
        return { ok: false, error: `Duplicate field name "${name}". Field names must be unique.` };
      }
      if (fieldLabel.length === 0 || fieldLabel.length > MAX_LABEL_LENGTH) {
        return {
          ok: false,
          error: `Field "${name}" label must be between 1 and ${MAX_LABEL_LENGTH} characters.`,
        };
      }
      seen.add(name);
      const fieldPlaceholder = field.placeholder?.trim();
      if (fieldPlaceholder && fieldPlaceholder.length > MAX_PLACEHOLDER_LENGTH) {
        return {
          ok: false,
          error: `Field "${name}" placeholder must be at most ${MAX_PLACEHOLDER_LENGTH} characters.`,
        };
      }
      fields.push({
        name,
        label: fieldLabel,
        ...(fieldPlaceholder ? { placeholder: fieldPlaceholder } : {}),
        ...(field.secret !== undefined ? { secret: field.secret } : {}),
      });
    }
  }

  if (input.value !== undefined) {
    if (input.value.length === 0) {
      return { ok: false, error: "`value` must be a non-empty string." };
    }
    if (input.value.length > MAX_SECRET_VALUE_LENGTH) {
      return {
        ok: false,
        error: `\`value\` must be at most ${MAX_SECRET_VALUE_LENGTH} characters.`,
      };
    }
    if (fields !== undefined) {
      return { ok: false, error: "Cannot pass both `value` and `fields`." };
    }
  }

  const requestedTimeout = input.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const timeoutMs = Math.max(
    MIN_REQUEST_TIMEOUT_MS,
    Math.min(MAX_REQUEST_TIMEOUT_MS, Math.trunc(requestedTimeout)),
  );

  const clientRequestId = input.clientRequestId?.trim() || undefined;

  return {
    ok: true,
    value: {
      label,
      reason,
      ...(url !== undefined ? { url } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(fields !== undefined ? { fields } : {}),
      ...(input.value !== undefined ? { pastedValue: input.value } : {}),
      timeoutMs,
      ...(clientRequestId !== undefined ? { clientRequestId } : {}),
    },
  };
}

export class SecretRequestManager {
  private readonly store: SecretFileStore;
  private readonly host: SecretRequestHost;
  private readonly now: () => number;
  private readonly settledTtlMs: number;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly settled = new Map<string, SettledRecord>();
  private readonly idempotencyToRequestId = new Map<string, string>();

  constructor(
    store: SecretFileStore,
    host: SecretRequestHost,
    options?: { readonly now?: () => number; readonly settledTtlMs?: number },
  ) {
    this.store = store;
    this.host = host;
    this.now = options?.now ?? (() => Date.now());
    this.settledTtlMs = options?.settledTtlMs ?? DEFAULT_SECRET_TTL_MS;
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get settledCount(): number {
    return this.settled.size;
  }

  async requestFromAgent(params: {
    readonly agentId: string;
    readonly agentTitle?: string | null;
    readonly input: RequestSecretToolInput;
    readonly signal?: AbortSignal;
  }): Promise<RequestSecretOutcome> {
    const normalized = normalizeToolInput(params.input);
    if (!normalized.ok) {
      throw new Error(normalized.error);
    }
    const { label, reason, url, placeholder, fields, pastedValue, timeoutMs, clientRequestId } =
      normalized.value;

    if (pastedValue !== undefined) {
      const keyParts = [
        "pasted",
        params.agentId,
        clientRequestId ?? randomBytes(16).toString("hex"),
      ];
      const file = await this.store.writeSecretFile(keyParts, pastedValue, {
        preserveExisting: clientRequestId !== undefined,
      });
      return { status: "saved", file };
    }

    this.pruneSettled();

    if (clientRequestId !== undefined) {
      const existingId = this.idempotencyToRequestId.get(
        idempotencyKey(params.agentId, clientRequestId),
      );
      if (existingId !== undefined) {
        const active = this.pending.get(existingId);
        if (active !== undefined) {
          return this.awaitWithAbort(active, params.signal);
        }
        const prior = this.settled.get(existingId);
        if (prior !== undefined) {
          const replayed = await this.replaySettled(prior);
          if (replayed !== null) return replayed;
        }
      }
    }

    const requestId = stableRequestId(params.agentId, clientRequestId);
    const data: SecretRequestTimelineData = {
      requestId,
      label,
      reason,
      ...(url !== undefined ? { url } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      ...(fields !== undefined ? { fields: [...fields] } : {}),
      status: "pending",
      mode: "agent",
    };

    let resolvePromise!: (outcome: RequestSecretOutcome) => void;
    const promise = new Promise<RequestSecretOutcome>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: PendingRequest = {
      requestId,
      agentId: params.agentId,
      ...(clientRequestId !== undefined ? { clientRequestId } : {}),
      data,
      promise,
      resolve: resolvePromise,
      timer: null,
      waiters: 0,
      answering: false,
      closed: false,
    };

    this.pending.set(requestId, entry);
    this.pruneSettled();

    if (clientRequestId !== undefined) {
      this.idempotencyToRequestId.set(idempotencyKey(params.agentId, clientRequestId), requestId);
    }

    try {
      await this.host.appendTimeline(params.agentId, requestId, data);
    } catch (error) {
      this.pending.delete(requestId);
      this.pruneSettled();

    if (clientRequestId !== undefined) {
        this.idempotencyToRequestId.delete(idempotencyKey(params.agentId, clientRequestId));
      }
      throw new Error(
        `Could not display secret request card: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const notifyBody = params.agentTitle ? `${label} (${params.agentTitle})` : label;
    void this.host
      .notify({
        title: "Secret requested",
        body: notifyBody,
        key: `secret-request:${requestId}`,
        agentId: params.agentId,
      })
      .catch(() => {});

    entry.timer = setTimeout(() => {
      void this.closePending(requestId, "timed_out");
    }, timeoutMs);
    entry.timer.unref?.();

    return this.awaitWithAbort(entry, params.signal);
  }

  async createManualRequest(params: {
    readonly agentId: string;
    readonly label?: string;
  }): Promise<{ readonly requestId: string }> {
    const label = sanitizeSingleLineLabel(params.label ?? "") || "Private secret";
    const requestId = stableRequestId(params.agentId);
    const data: SecretRequestTimelineData = {
      requestId,
      label,
      reason:
        "Enter a value privately. Only the temporary file path will be sent to the agent.",
      placeholder: SECRET_REQUEST_DEFAULT_PLACEHOLDER,
      status: "pending",
      mode: "manual",
    };

    let resolvePromise!: (outcome: RequestSecretOutcome) => void;
    const promise = new Promise<RequestSecretOutcome>((resolve) => {
      resolvePromise = resolve;
    });

    const entry: PendingRequest = {
      requestId,
      agentId: params.agentId,
      data,
      promise,
      resolve: resolvePromise,
      timer: null,
      waiters: 0,
      answering: false,
      closed: false,
    };

    this.pending.set(requestId, entry);
    try {
      await this.host.appendTimeline(params.agentId, requestId, data);
    } catch (error) {
      this.pending.delete(requestId);
      throw error;
    }

    entry.timer = setTimeout(() => {
      void this.closePending(requestId, "cancelled");
    }, MANUAL_REQUEST_TTL_MS);
    entry.timer.unref?.();

    return { requestId };
  }

  async answer(input: AnswerSecretRequestInput): Promise<AnswerSecretRequestOutput> {
    const entry = this.pending.get(input.requestId);
    if (entry === undefined) {
      if (this.settled.has(input.requestId)) {
        return failureOutput("already_answered");
      }
      return failureOutput("agent_stopped");
    }
    if (entry.agentId !== input.agentId) {
      return failureOutput("not_found");
    }
    if (entry.closed || entry.answering) {
      return failureOutput("already_answered");
    }

    entry.answering = true;

    if (input.answer.type === "decline") {
      entry.closed = true;
      this.clearEntryTimer(entry);
      this.pending.delete(entry.requestId);
      const nextStatus = entry.data.mode === "manual" ? "cancelled" : "declined";
      this.recordSettled(entry, { status: nextStatus });

      try {
        await this.host.appendTimeline(entry.agentId, entry.requestId, {
          ...entry.data,
          status: nextStatus,
        });
      } catch {
        // Card is already declined in memory; don't expose raw errors.
      }

      entry.resolve({
        status: "declined",
        note: SECRET_REQUEST_UNSAVED_NOTE.declined,
      });
      return {
        ok: true,
        status: "declined",
        label: entry.data.label,
        mode: entry.data.mode,
      };
    }

    const extracted = extractAnswerValues(entry.data, input.answer);
    if (!extracted.ok) {
      entry.answering = false;
      return failureOutput(extracted.reason);
    }

    const writtenPaths: string[] = [];
    let fileResult: string | undefined;
    let filesResult: Record<string, string> | undefined;

    try {
      if (entry.data.fields === undefined) {
        const [, secretValue] = extracted.entries[0]!;
        const filePath = await this.store.writeSecretFile(
          ["request", entry.agentId, entry.requestId],
          secretValue,
        );
        writtenPaths.push(filePath);
        fileResult = filePath;
      } else {
        filesResult = {};
        for (const [fieldName, secretValue] of extracted.entries) {
          const filePath = await this.store.writeSecretFile(
            ["request", entry.agentId, entry.requestId, fieldName ?? ""],
            secretValue,
          );
          writtenPaths.push(filePath);
          filesResult[fieldName!] = filePath;
        }
      }
    } catch {
      await this.cleanupWrittenFiles(writtenPaths);
      entry.answering = false;
      return failureOutput("store_failed");
    }

    // If the waiting agent stopped or timed out while we wrote files, delete the files immediately.
    if (entry.closed || this.pending.get(entry.requestId) !== entry) {
      await this.cleanupWrittenFiles(writtenPaths);
      return failureOutput("agent_stopped");
    }

    // Claim ownership before awaiting appendTimeline so a concurrent timeout or cancel cannot
    // overwrite the saved row or leave orphaned files behind.
    entry.closed = true;
    this.pending.delete(entry.requestId);

    try {
      await this.host.appendTimeline(entry.agentId, entry.requestId, {
        ...entry.data,
        status: "saved",
      });
    } catch {
      await this.cleanupWrittenFiles(writtenPaths);
      entry.closed = false;
      entry.answering = false;
      this.pending.set(entry.requestId, entry);
      return failureOutput("record_failed");
    }

    this.clearEntryTimer(entry);

    if (filesResult !== undefined) {
      this.recordSettled(entry, { status: "saved", files: filesResult });
      entry.resolve({ status: "saved", files: filesResult });
      return {
        ok: true,
        status: "saved",
        label: entry.data.label,
        mode: entry.data.mode,
      };
    }

    this.recordSettled(entry, { status: "saved", file: fileResult! });
    entry.resolve({ status: "saved", file: fileResult! });
    if (entry.data.mode === "manual") {
      try {
        await this.host.sendAgentMessage(
          entry.agentId,
          formatManualSecretMessage(entry.data.label, fileResult!),
        );
      } catch (error) {
        console.error(
          "[paseo-private-input] Could not send manual secret message:",
          error instanceof Error ? error.message : "unknown error",
        );
      }
    }
    return {
      ok: true,
      status: "saved",
      label: entry.data.label,
      mode: entry.data.mode,
    };
  }

  async cancelForAgent(agentId: string): Promise<void> {
    const matching = [...this.pending.values()].filter((entry) => entry.agentId === agentId);
    await Promise.all(matching.map((entry) => this.closePending(entry.requestId, "cancelled")));
  }

  async cancelAll(): Promise<void> {
    const all = [...this.pending.values()];
    await Promise.all(all.map((entry) => this.closePending(entry.requestId, "cancelled")));
  }

  private async awaitWithAbort(
    entry: PendingRequest,
    signal?: AbortSignal,
  ): Promise<RequestSecretOutcome> {
    entry.waiters += 1;
    let decremented = false;
    const releaseWaiter = () => {
      if (decremented) return;
      decremented = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
    };

    if (signal === undefined) {
      try {
        return await entry.promise;
      } finally {
        releaseWaiter();
      }
    }
    if (signal.aborted) {
      releaseWaiter();
      if (entry.waiters === 0) {
        await this.closePending(entry.requestId, "cancelled");
      }
      return { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled };
    }
    return new Promise<RequestSecretOutcome>((resolve) => {
      const onAbort = () => {
        releaseWaiter();
        if (entry.waiters === 0) {
          void this.closePending(entry.requestId, "cancelled");
        }
        resolve({ status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void entry.promise.then((outcome) => {
        signal.removeEventListener("abort", onAbort);
        releaseWaiter();
        resolve(outcome);
      });
    });
  }

  private async closePending(
    requestId: string,
    reason: "cancelled" | "timed_out",
  ): Promise<void> {
    const entry = this.pending.get(requestId);
    if (entry === undefined || entry.closed) return;

    entry.closed = true;
    this.clearEntryTimer(entry);
    this.pending.delete(requestId);
    this.recordSettled(entry, { status: reason });

    try {
      await this.host.appendTimeline(entry.agentId, entry.requestId, {
        ...entry.data,
        status: reason,
      });
    } catch {
      // Best-effort timeline update when closing an abandoned or timed-out card.
    }

    entry.resolve({
      status: reason,
      note:
        reason === "timed_out"
          ? SECRET_REQUEST_UNSAVED_NOTE.timed_out
          : SECRET_REQUEST_UNSAVED_NOTE.cancelled,
    });
  }

  private recordSettled(
    entry: PendingRequest,
    record:
      | { readonly status: "saved"; readonly file: string }
      | { readonly status: "saved"; readonly files: Readonly<Record<string, string>> }
      | { readonly status: "declined" | "cancelled" | "timed_out" },
  ): void {
    const key =
      entry.clientRequestId !== undefined
        ? idempotencyKey(entry.agentId, entry.clientRequestId)
        : undefined;
    this.settled.set(entry.requestId, {
      ...record,
      settledAt: this.now(),
      ...(key !== undefined ? { idempotencyKey: key } : {}),
    });
    this.pruneSettled();
  }

  private pruneSettled(): void {
    const cutoff = this.now() - this.settledTtlMs;
    for (const [requestId, record] of this.settled) {
      if (record.settledAt >= cutoff && this.settled.size <= MAX_SETTLED_RECORDS) break;
      this.settled.delete(requestId);
      if (
        record.idempotencyKey !== undefined &&
        this.idempotencyToRequestId.get(record.idempotencyKey) === requestId
      ) {
        this.idempotencyToRequestId.delete(record.idempotencyKey);
      }
    }
  }

  private async replaySettled(record: SettledRecord): Promise<RequestSecretOutcome | null> {
    if (record.status === "declined") {
      return { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined };
    }
    if (record.status !== "saved") {
      return null;
    }
    if ("file" in record) {
      if (await this.store.fileExists(record.file)) {
        return { status: "saved", file: record.file };
      }
      return null;
    }
    const paths = Object.values(record.files);
    const checks = await Promise.all(paths.map((p) => this.store.fileExists(p)));
    if (checks.every(Boolean)) {
      return { status: "saved", files: record.files };
    }
    return null;
  }

  private clearEntryTimer(entry: PendingRequest): void {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private async cleanupWrittenFiles(filePaths: readonly string[]): Promise<void> {
    await Promise.all(filePaths.map((p) => this.store.removeFile(p).catch(() => {})));
  }
}
