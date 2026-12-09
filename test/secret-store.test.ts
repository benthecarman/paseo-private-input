import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createSecretFileStore } from "../server/secret-store.ts";

test("createSecretFileStore writes owner-only files atomically and sweeps expired entries", async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paseo-private-input-test-"));
  try {
    let nowMs = 1_700_000_000_000;
    const store = createSecretFileStore({
      baseDir: path.join(tempRoot, "store"),
      ttlMs: 24 * 60 * 60 * 1000,
      now: () => nowMs,
    });

    const filePath = await store.writeSecretFile(["request", "agent-1", "sr_1"], "top-secret-val");
    assert.equal(await readFile(filePath, "utf8"), "top-secret-val");

    const baseStat = await stat(store.baseDir);
    const filesStat = await stat(store.filesDir);
    const secretStat = await stat(filePath);
    if (process.platform !== "win32") {
      assert.equal(baseStat.mode & 0o777, 0o700);
      assert.equal(filesStat.mode & 0o777, 0o700);
      assert.equal(secretStat.mode & 0o777, 0o600);
    }

    const fileNames = await readdir(store.filesDir);
    assert.equal(fileNames.length, 1);
    assert.match(fileNames[0]!, /^[0-9a-f]{32}$/);

    // preserveExisting keeps the original content unchanged for idempotent pasted retries.
    const samePath = await store.writeSecretFile(["request", "agent-1", "sr_1"], "different", {
      preserveExisting: true,
    });
    assert.equal(samePath, filePath);
    assert.equal(await readFile(filePath, "utf8"), "top-secret-val");

    // Set mtime to 25 hours ago and confirm sweep removes the expired secret file, while keeping
    // an unrelated file and symlinks untouched.
    const oldTime = new Date(nowMs - 25 * 60 * 60 * 1000);
    await utimes(filePath, oldTime, oldTime);
    const unrelatedPath = path.join(store.filesDir, "README.txt");
    await writeFile(unrelatedPath, "keep me", "utf8");
    const decoyTarget = path.join(tempRoot, "decoy.txt");
    await writeFile(decoyTarget, "do not follow", "utf8");
    const symlinkPath = path.join(store.filesDir, "0123456789abcdef0123456789abcdef");
    await symlink(decoyTarget, symlinkPath);
    assert.equal(await store.fileExists(symlinkPath), false);

    const removed = await store.sweepExpired();
    assert.equal(removed, 1);
    assert.equal(await store.fileExists(filePath), false);
    assert.equal(await store.fileExists(unrelatedPath), true);
    assert.equal(await readFile(decoyTarget, "utf8"), "do not follow");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
