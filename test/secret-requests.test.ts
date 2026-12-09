import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isRequestSecretToolName } from "../client/transform-tool-call.ts";
import { SecretRequestManager, type SecretRequestHost } from "../server/secret-requests.ts";
import { createSecretFileStore } from "../server/secret-store.ts";
import {
  buildSecretRequestAnswerInput,
  extractReasonLink,
  parseHttpUrl,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestValue,
  type SecretRequestTimelineData,
} from "../shared/secret-request.ts";

interface TimelineUpdate {
  agentId: string;
  id: string;
  data: SecretRequestTimelineData;
}

function createFakeHost(options?: { failNextAppend?: boolean }) {
  const updates: TimelineUpdate[] = [];
  const sentMessages: Array<{ agentId: string; message: string }> = [];
  const notifications: Array<{ title: string; body: string; key: string; agentId: string }> = [];
  let failNext = options?.failNextAppend ?? false;

  const host: SecretRequestHost = {
    async appendTimeline(agentId, id, data) {
      if (failNext) {
        failNext = false;
        throw new Error("timeline unavailable");
      }
      updates.push({ agentId, id, data });
    },
    async sendAgentMessage(agentId, message) {
      sentMessages.push({ agentId, message });
    },
    async notify(input) {
      notifications.push(input);
    },
  };

  return {
    host,
    updates,
    sentMessages,
    notifications,
    setFailNextAppend(value: boolean) {
      failNext = value;
    },
  };
}

test("agent single-value request saves securely without leaking secret to timeline", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-private-input-req-"));
  try {
    const store = createSecretFileStore({ baseDir: tempRoot });
    const fake = createFakeHost();
    const manager = new SecretRequestManager(store, fake.host);

    const pendingPromise = manager.requestFromAgent({
      agentId: "agent-1",
      agentTitle: "Deploy helper",
      input: {
        label: "API token",
        reason: "Authenticate CLI requests",
        url: "https://example.com/tokens",
        clientRequestId: "req-1",
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fake.updates.length, 1);
    assert.equal(fake.updates[0]!.data.status, "pending");
    assert.equal(fake.notifications.length, 1);

    const requestId = fake.updates[0]!.id;
    const answerResult = await manager.answer({
      agentId: "agent-1",
      requestId,
      answer: { type: "save", secret: "  super-secret-token-123  " },
    });

    assert.equal(answerResult.ok, true);
    if (answerResult.ok) {
      assert.equal(answerResult.status, "saved");
      assert.ok(answerResult.file);
    }

    const outcome = await pendingPromise;
    assert.equal(outcome.status, "saved");
    assert.ok("file" in outcome);
    assert.equal(await readFile(outcome.file, "utf8"), "super-secret-token-123");

    // Verify secret never appears in any timeline payload or notification.
    const serializedTimeline = JSON.stringify(fake.updates);
    assert.equal(serializedTimeline.includes("super-secret-token-123"), false);
    assert.equal(fake.updates.at(-1)?.data.status, "saved");

    // Duplicate answer is rejected cleanly.
    const duplicate = await manager.answer({
      agentId: "agent-1",
      requestId,
      answer: { type: "save", secret: "another" },
    });
    assert.equal(duplicate.ok, false);
    if (!duplicate.ok) {
      assert.equal(duplicate.reason, "already_answered");
    }

    // Idempotent retry with same clientRequestId returns the same saved file.
    const retried = await manager.requestFromAgent({
      agentId: "agent-1",
      input: {
        label: "API token",
        reason: "Authenticate CLI requests",
        clientRequestId: "req-1",
      },
    });
    assert.deepEqual(retried, outcome);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("multi-field request validates exact field names and saves one file per field", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-private-input-multi-"));
  try {
    const store = createSecretFileStore({ baseDir: tempRoot });
    const fake = createFakeHost();
    const manager = new SecretRequestManager(store, fake.host);

    const pendingPromise = manager.requestFromAgent({
      agentId: "agent-2",
      input: {
        label: "Registry login",
        reason: "Sign in to publish package",
        fields: [
          { name: "email", label: "Email", secret: false },
          { name: "password", label: "Password" },
        ],
      },
    });

    await new Promise((r) => setTimeout(r, 10));
    const requestId = fake.updates[0]!.id;

    // Missing field fails with fields_mismatch and leaves request open.
    const mismatch = await manager.answer({
      agentId: "agent-2",
      requestId,
      answer: { type: "save", values: { email: "dev@example.com" } },
    });
    assert.equal(mismatch.ok, false);
    if (!mismatch.ok) assert.equal(mismatch.reason, "fields_mismatch");

    const okAnswer = await manager.answer({
      agentId: "agent-2",
      requestId,
      answer: {
        type: "save",
        values: { email: "dev@example.com", password: "pw-value" },
      },
    });
    assert.equal(okAnswer.ok, true);

    const outcome = await pendingPromise;
    assert.equal(outcome.status, "saved");
    assert.ok("files" in outcome);
    assert.equal(await readFile(outcome.files.email!, "utf8"), "dev@example.com");
    assert.equal(await readFile(outcome.files.password!, "utf8"), "pw-value");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("decline, abort, timeout, timeline rollback, and pasted value mode behave cleanly", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-private-input-edge-"));
  try {
    const store = createSecretFileStore({ baseDir: tempRoot });
    const fake = createFakeHost();
    const manager = new SecretRequestManager(store, fake.host);

    // 1. Pasted value mode writes directly with no card and preserves whitespace.
    const pasted = await manager.requestFromAgent({
      agentId: "agent-3",
      input: {
        label: "Pasted password",
        reason: "User pasted password in chat",
        value: "  leading-and-trailing  ",
        clientRequestId: "paste-1",
      },
    });
    assert.equal(pasted.status, "saved");
    assert.ok("file" in pasted);
    assert.equal(await readFile(pasted.file, "utf8"), "  leading-and-trailing  ");
    assert.equal(fake.updates.length, 0);

    // 2. Decline closes card and returns declined outcome.
    const declinePromise = manager.requestFromAgent({
      agentId: "agent-3",
      input: { label: "Token", reason: "Need token" },
    });
    await new Promise((r) => setTimeout(r, 10));
    const declineId = fake.updates.at(-1)!.id;
    await manager.answer({
      agentId: "agent-3",
      requestId: declineId,
      answer: { type: "decline" },
    });
    const declined = await declinePromise;
    assert.equal(declined.status, "declined");
    assert.equal(fake.updates.at(-1)!.data.status, "declined");

    // 3. Abort closes card as cancelled.
    const controller = new AbortController();
    const abortPromise = manager.requestFromAgent({
      agentId: "agent-3",
      input: { label: "SSH passphrase", reason: "Unlock key" },
      signal: controller.signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    const aborted = await abortPromise;
    assert.equal(aborted.status, "cancelled");
    assert.equal(fake.updates.at(-1)!.data.status, "cancelled");

    // 4. Timeout closes card as timed_out.
    const timeoutPromise = manager.requestFromAgent({
      agentId: "agent-3",
      input: { label: "PIN", reason: "Confirm device", timeoutMs: 1_000 },
    });
    // Wait just over 1s for timeout.
    const timedOut = await timeoutPromise;
    assert.equal(timedOut.status, "timed_out");
    assert.equal(fake.updates.at(-1)!.data.status, "timed_out");

    // 5. Failed timeline record on save removes the written file and keeps card answerable.
    const rollbackPromise = manager.requestFromAgent({
      agentId: "agent-3",
      input: { label: "Webhook secret", reason: "Verify payloads" },
    });
    await new Promise((r) => setTimeout(r, 10));
    const rollbackId = fake.updates.at(-1)!.id;
    fake.setFailNextAppend(true);
    const failedSave = await manager.answer({
      agentId: "agent-3",
      requestId: rollbackId,
      answer: { type: "save", secret: "first-attempt" },
    });
    assert.equal(failedSave.ok, false);
    if (!failedSave.ok) assert.equal(failedSave.reason, "record_failed");

    // Retry succeeds now that timeline is healthy again.
    const retrySave = await manager.answer({
      agentId: "agent-3",
      requestId: rollbackId,
      answer: { type: "save", secret: "second-attempt" },
    });
    assert.equal(retrySave.ok, true);
    const saved = await rollbackPromise;
    assert.equal(saved.status, "saved");
    assert.ok("file" in saved);
    assert.equal(await readFile(saved.file, "utf8"), "second-attempt");

    // 6. Manual /secret request saves privately and sends only the file path to the agent.
    const manual = await manager.createManualRequest({
      agentId: "agent-3",
      label: "Cloudflare token",
    });
    const manualSaved = await manager.answer({
      agentId: "agent-3",
      requestId: manual.requestId,
      answer: { type: "save", secret: "cf-secret" },
    });
    assert.equal(manualSaved.ok, true);
    if (manualSaved.ok) {
      assert.equal(manualSaved.mode, "manual");
      assert.ok(manualSaved.file);
      assert.equal(await readFile(manualSaved.file, "utf8"), "cf-secret");
      assert.equal(fake.sentMessages.length, 1);
      assert.equal(fake.sentMessages[0]!.agentId, "agent-3");
      assert.equal(fake.sentMessages[0]!.message.includes(manualSaved.file), true);
      assert.equal(fake.sentMessages[0]!.message.includes("cf-secret"), false);
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("shared helpers validate URLs, extract reason links, filter error messages, and match tool names", () => {
  assert.equal(parseHttpUrl("https://github.com/settings/tokens")?.host, "github.com");
  assert.equal(parseHttpUrl("javascript:alert(1)"), null);
  assert.equal(parseHttpUrl("file:///etc/passwd"), null);

  assert.equal(
    extractReasonLink("Create one at https://dash.cloudflare.com/profile/api-tokens."),
    "https://dash.cloudflare.com/profile/api-tokens",
  );
  assert.equal(
    extractReasonLink("Visit [Token page](https://example.com/a(1)/b) to generate a key."),
    "https://example.com/a(1)/b",
  );
  assert.equal(
    extractReasonLink("Compare https://a.example.com and https://b.example.com"),
    undefined,
  );
  assert.equal(
    secretRequestLink({
      url: "https://console.example.com/keys",
      reason: "See https://other.example.com",
    })?.host,
    "console.example.com",
  );

  assert.equal(secretRequestValue({}, "constructor"), "");
  assert.equal(secretRequestValue({ constructor: "ok" }, "constructor"), "ok");

  assert.equal(
    secretRequestPrivacyNote({ fields: undefined }),
    "Kept out of chat, in a private file this agent's commands can read for 24 hours",
  );
  assert.equal(
    secretRequestPrivacyNote({ fields: [{ name: "a", label: "A" }] }),
    "Kept out of chat, in private files this agent's commands can read for 24 hours",
  );

  assert.equal(secretRequestDisplay({ status: "pending" }).kind, "pending");
  assert.deepEqual(secretRequestDisplay({ status: "saved" }), {
    kind: "answered",
    outcome: "saved",
    label: "Saved securely and kept private",
  });
  assert.deepEqual(secretRequestDisplay({ status: "timed_out" }), {
    kind: "answered",
    outcome: "ended",
    label: "Request ended",
  });

  const inputs = secretRequestInputs({ label: "Token", placeholder: undefined, fields: undefined });
  assert.equal(inputs.length, 1);
  assert.equal(
    buildSecretRequestAnswerInput(
      "agent-1",
      { requestId: "sr_1", label: "Token" },
      { type: "save", values: { "": "   " } },
    ),
    null,
  );

  // Unknown error messages must never echo potential secrets.
  assert.equal(
    secretRequestFailureMessage(new Error("Invalid value: my-secret-value")),
    "Could not answer the request. Try again.",
  );
  assert.equal(
    secretRequestFailureMessage({ ok: false, message: "This secret request was already answered." }),
    "This secret request was already answered.",
  );

  assert.equal(isRequestSecretToolName("request_secret"), true);
  assert.equal(isRequestSecretToolName("mcp__paseo__request_secret"), true);
  assert.equal(isRequestSecretToolName("paseo.request_secret"), true);
  assert.equal(isRequestSecretToolName("read_file"), false);
});
