import { createHmac, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_SECRET_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

const SECRET_FILE_PATTERN = /^[0-9a-f]{32}(\.[0-9a-f]+\.partial|\.partial)?$/;

export interface SecretFileStoreOptions {
  readonly baseDir?: string;
  readonly ttlMs?: number;
  readonly sweepIntervalMs?: number;
  readonly now?: () => number;
}

export interface SecretFileStore {
  readonly baseDir: string;
  readonly filesDir: string;
  writeSecretFile(
    keyParts: readonly string[],
    value: string,
    options?: { readonly preserveExisting?: boolean },
  ): Promise<string>;
  fileExists(filePath: string): Promise<boolean>;
  removeFile(filePath: string): Promise<void>;
  sweepExpired(): Promise<number>;
  startSweepScheduler(): () => void;
}

export function defaultSecretStoreDir(): string {
  const home = process.env.PASEO_HOME?.trim() || path.join(os.homedir(), ".paseo");
  return path.join(home, "plugin-data", "paseo-private-input");
}

const NOFOLLOW_FLAG = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

function safeErrorSummary(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700);
  }
}

export function createSecretFileStore(options: SecretFileStoreOptions = {}): SecretFileStore {
  const baseDir = options.baseDir ?? defaultSecretStoreDir();
  const filesDir = path.join(baseDir, "files");
  const saltPath = path.join(baseDir, "salt.bin");
  const ttlMs = options.ttlMs ?? DEFAULT_SECRET_TTL_MS;
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());

  let saltPromise: Promise<string> | null = null;

  async function loadOrCreateSalt(): Promise<string> {
    await ensurePrivateDir(baseDir);
    try {
      const fresh = randomBytes(32);
      const handle = await open(
        saltPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );
      try {
        await handle.writeFile(fresh);
        if (process.platform !== "win32") {
          await handle.chmod(0o600);
        }
      } finally {
        await handle.close();
      }
      return fresh.toString("hex");
    } catch (error) {
      if (!isErrnoCode(error, "EEXIST")) {
        throw error;
      }
      const handle = await open(saltPath, fsConstants.O_RDONLY | NOFOLLOW_FLAG);
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          throw new Error("Secret store salt path is not a regular file");
        }
        if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
          await handle.chmod(0o600);
        }
        const existing = await handle.readFile();
        if (existing.length === 0) {
          throw new Error("Secret store salt file is empty");
        }
        return existing.toString("hex");
      } finally {
        await handle.close();
      }
    }
  }

  function getSaltHex(): Promise<string> {
    if (saltPromise === null) {
      saltPromise = loadOrCreateSalt().catch((error) => {
        saltPromise = null;
        throw error;
      });
    }
    return saltPromise;
  }

  async function fileExists(filePath: string): Promise<boolean> {
    try {
      const info = await lstat(filePath);
      return info.isFile();
    } catch {
      return false;
    }
  }

  async function removeFile(filePath: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch (error) {
      if (!isErrnoCode(error, "ENOENT")) {
        throw error;
      }
    }
  }

  async function deriveFilePath(keyParts: readonly string[]): Promise<string> {
    const saltHex = await getSaltHex();
    const digest = createHmac("sha256", saltHex)
      .update(keyParts.join("\u0000"))
      .digest("hex")
      .slice(0, 32);
    return path.join(filesDir, digest);
  }

  async function writeSecretFile(
    keyParts: readonly string[],
    value: string,
    writeOptions?: { readonly preserveExisting?: boolean },
  ): Promise<string> {
    await ensurePrivateDir(baseDir);
    await ensurePrivateDir(filesDir);
    const targetPath = await deriveFilePath(keyParts);

    if (writeOptions?.preserveExisting && (await fileExists(targetPath))) {
      return targetPath;
    }

    const partialPath = `${targetPath}.${randomBytes(6).toString("hex")}.partial`;
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
      handle = await open(
        partialPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | NOFOLLOW_FLAG,
        0o600,
      );
      await handle.writeFile(value, "utf8");
      if (process.platform !== "win32") {
        await handle.chmod(0o600);
      }
      await handle.close();
      handle = null;
      await rename(partialPath, targetPath);
      return targetPath;
    } catch (error) {
      if (handle !== null) {
        await handle.close().catch(() => {});
      }
      await removeFile(partialPath).catch(() => {});
      throw error;
    }
  }

  async function sweepExpired(): Promise<number> {
    let entries: string[];
    try {
      entries = await readdir(filesDir);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return 0;
      throw error;
    }

    const cutoff = now() - ttlMs;
    let removed = 0;
    for (const name of entries) {
      if (!SECRET_FILE_PATTERN.test(name)) continue;
      const fullPath = path.join(filesDir, name);
      try {
        const info = await lstat(fullPath);
        if (!info.isFile() || info.mtimeMs > cutoff) continue;
        await removeFile(fullPath);
        removed += 1;
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) continue;
      }
    }
    return removed;
  }

  function startSweepScheduler(): () => void {
    void sweepExpired().catch((error) => {
      console.error("[paseo-private-input] Initial secret file sweep failed:", safeErrorSummary(error));
    });
    const timer = setInterval(() => {
      void sweepExpired().catch((error) => {
        console.error(
          "[paseo-private-input] Scheduled secret file sweep failed:",
          safeErrorSummary(error),
        );
      });
    }, sweepIntervalMs);
    timer.unref?.();
    return () => {
      clearInterval(timer);
    };
  }

  return {
    baseDir,
    filesDir,
    writeSecretFile,
    fileExists,
    removeFile,
    sweepExpired,
    startSweepScheduler,
  };
}
