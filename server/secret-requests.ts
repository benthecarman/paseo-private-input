import { createHash, randomBytes } from "node:crypto";
import {
  SECRET_REQUEST_DEFAULT_PLACEHOLDER,
  SECRET_REQUEST_FAILURE_MESSAGES,
  SECRET_REQUEST_UNSAVED_NOTE,
  formatManualSecretMessage,
  parseHttpUrl,
  type AnswerSecretRequestInput,
  type AnswerSecretRequestOutput,
  type SecretRequestFailureReason,
  type SecretRequestField,
  type SecretRequestTimelineData,
} from "../shared/secret-request.ts";
import type { SecretFileStore } from "./secret-store.ts";

// Paseo imposes a 10-minute ceiling on plugin agent tool calls; default slightly below that so
// timeouts resolve cleanly inside the tool and close the card before transport cancellation.
export const DEFAULT_REQUEST_TIMEOUT_MS = 9 * 60 * 1000;
export const MAX_REQUEST_TIMEOUT_MS = 580_000;
export const MIN_REQUEST_TIMEOUT_MS = 1_000;
const MANUAL_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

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
  answering: boolean;
  closed: boolean;
}

type SettledRecord =
  | { readonly status: "saved"; readonly file: string }
  | { readonly status: "saved"; readonly files: Readonly<Record<string, string>> }
  | { readonly status: "declined" | "cancelled" | "timed_out" };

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
): ReadonlyArray<readonly [string | undefined, string]> | null {
  if (data.fields === undefined) {
    if (!("secret" in answer)) return null;
    const trimmed = answer.secret.trim();
    if (trimmed.length === 0) return null;
    return [[undefined, trimmed]];
  }
  if (!("values" in answer)) return null;
  const { values } = answer;
  if (Object.keys(values).length !== data.fields.length) return null;
  const entries: Array<readonly [string, string]> = [];
  for (const field of data.fields) {
    if (!Object.hasOwn(values, field.name)) return null;
    const raw = values[field.name];
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    entries.push([field.name, trimmed]);
  }
  return entries;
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
  const reason = input.reason.trim();
  if (reason.length === 0) return { ok: false, error: "`reason` must be a non-empty string." };

  let url: string | undefined;
  if (input.url !== undefined) {
    const trimmedUrl = input.url.trim();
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
      if (fieldLabel.length === 0) {
        return { ok: false, error: `Field "${name}" must have a non-empty label.` };
      }
      seen.add(name);
      const fieldPlaceholder = field.placeholder?.trim();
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
  private readonly pending = new Map<string, PendingRequest>();
  private readonly settled = new Map<string, SettledRecord>();
  private readonly idempotencyToRequestId = new Map<string, string>();

  constructor(store: SecretFileStore, host: SecretRequestHost) {
    this.store = store;
    this.host = host;
  }

  get pendingCount(): number {
    return this.pending.size;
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
      answering: false,
      closed: false,
    };

    this.pending.set(requestId, entry);
    if (clientRequestId !== undefined) {
      this.idempotencyToRequestId.set(idempotencyKey(params.agentId, clientRequestId), requestId);
    }

    try {
      await this.host.appendTimeline(params.agentId, requestId, data);
    } catch (error) {
      this.pending.delete(requestId);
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
    const label = params.label?.trim() || "Private secret";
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
      this.settled.set(entry.requestId, { status: nextStatus });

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

    const values = extractAnswerValues(entry.data, input.answer);
    if (values === null) {
      entry.answering = false;
      return failureOutput("fields_mismatch");
    }

    const writtenPaths: string[] = [];
    let fileResult: string | undefined;
    let filesResult: Record<string, string> | undefined;

    try {
      if (entry.data.fields === undefined) {
        const [, secretValue] = values[0]!;
        const filePath = await this.store.writeSecretFile(
          ["request", entry.agentId, entry.requestId],
          secretValue,
        );
        writtenPaths.push(filePath);
        fileResult = filePath;
      } else {
        filesResult = {};
        for (const [fieldName, secretValue] of values) {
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

    try {
      await this.host.appendTimeline(entry.agentId, entry.requestId, {
        ...entry.data,
        status: "saved",
      });
    } catch {
      await this.cleanupWrittenFiles(writtenPaths);
      entry.answering = false;
      return failureOutput("record_failed");
    }

    entry.closed = true;
    this.clearEntryTimer(entry);
    this.pending.delete(entry.requestId);

    if (filesResult !== undefined) {
      this.settled.set(entry.requestId, { status: "saved", files: filesResult });
      entry.resolve({ status: "saved", files: filesResult });
      return {
        ok: true,
        status: "saved",
        label: entry.data.label,
        mode: entry.data.mode,
        files: filesResult,
      };
    }

    this.settled.set(entry.requestId, { status: "saved", file: fileResult! });
    entry.resolve({ status: "saved", file: fileResult! });
    if (entry.data.mode === "manual") {
      try {
        await this.host.sendAgentMessage(
          entry.agentId,
          formatManualSecretMessage(entry.data.label, fileResult!),
        );
      } catch (error) {
        console.error("[paseo-private-input] Could not send manual secret message:", error);
      }
    }
    return {
      ok: true,
      status: "saved",
      label: entry.data.label,
      mode: entry.data.mode,
      file: fileResult!,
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
    if (signal === undefined) {
      return entry.promise;
    }
    if (signal.aborted) {
      await this.closePending(entry.requestId, "cancelled");
      return entry.promise;
    }
    const onAbort = () => {
      void this.closePending(entry.requestId, "cancelled");
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await entry.promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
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
    this.settled.set(requestId, { status: reason });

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
