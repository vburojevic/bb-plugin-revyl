/**
 * Screenshots an agent took of its cloud devices, kept so the device pane can
 * show the last screen after a device stops and a reply can pin one screen
 * (`::revyl{device="<session>" shot="<n>"}`). Revyl keeps no screenshot of a
 * plain device session, so these are the only copies.
 *
 * Numbered per session from 1. When a `dir` is provided, image bytes are
 * compressed (via `sips` on macOS when oversized) and stored as files on disk
 * outside SQLite so `data.db` stays tiny and HTTP routes can serve them with
 * immutable browser caching. Archiving drops all but the pinned; deleting the
 * thread drops all.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type Database from "better-sqlite3";

export const STILLS_PER_SESSION = 12;
/** At most this many pinned screenshots per device; later pins are not kept past the latest few. */
export const PINS_PER_SESSION = 24;
/** Final stored still size cap. */
export const MAX_STILL_BYTES = 4 * 1024 * 1024;
/** Raw input size cap accepted before compression. */
export const MAX_RAW_STILL_BYTES = 16 * 1024 * 1024;
/** Longest side target when downscaling retina device screenshots. */
export const MAX_STILL_DIMENSION = 1280;
/** Skip subprocess compression for images already small and within dimension limits. */
const COMPRESS_THRESHOLD_BYTES = 32 * 1024;
const JPEG_QUALITY = 80;
const SIPS_PATH = "/usr/bin/sips";
const SIPS_TIMEOUT_MS = 15_000;
/** Unpinned stills older than this are pruned on startup. */
export const UNPINNED_MAX_AGE_MS = 14 * 86_400_000;

export type StillMime = "image/png" | "image/jpeg" | "image/webp";

export interface Still {
  n: number;
  takenAt: number;
  bytes: Buffer;
  mime: StillMime;
  /** Backwards-compatible alias for `bytes`. */
  png: Buffer;
}

export interface StillMeta {
  n: number;
  takenAt: number;
  mime: StillMime;
  bytes: number;
  fileName: string | null;
}

export interface StillMaintainResult {
  migrated: number;
  pruned: number;
  orphansRemoved: number;
  compacted: boolean;
}

export interface StillStoreOptions {
  /** Directory where still files are written outside SQLite. */
  dir?: string;
  now?: () => number;
  compress?: (bytes: Uint8Array) => Promise<{ bytes: Uint8Array; mime: StillMime }>;
  unpinnedMaxAgeMs?: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];
const EMPTY_BLOB = Buffer.alloc(0);
const STILL_FILE_PATTERN = /^[0-9a-f]{24}_[1-9][0-9]*\.(png|jpg|webp)$/;

export const isPng = (bytes: Uint8Array) => bytes.length > 8 && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);

export const isJpeg = (bytes: Uint8Array) => bytes.length > 4 && JPEG_SIGNATURE.every((byte, index) => bytes[index] === byte);

export const isWebp = (bytes: Uint8Array) =>
  bytes.length > 12 &&
  bytes[0] === 0x52 &&
  bytes[1] === 0x49 &&
  bytes[2] === 0x46 &&
  bytes[3] === 0x46 &&
  bytes[8] === 0x57 &&
  bytes[9] === 0x45 &&
  bytes[10] === 0x42 &&
  bytes[11] === 0x50;

export function detectImageFormat(bytes: Uint8Array): StillMime | null {
  if (isPng(bytes)) return "image/png";
  if (isJpeg(bytes)) return "image/jpeg";
  if (isWebp(bytes)) return "image/webp";
  return null;
}

/** Read PNG width and height from the IHDR chunk without decoding the image. */
export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isPng(bytes) || bytes.length < 24) return null;
  if (bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) return null;
  const width = ((bytes[16]! << 24) | (bytes[17]! << 16) | (bytes[18]! << 8) | bytes[19]!) >>> 0;
  const height = ((bytes[20]! << 24) | (bytes[21]! << 16) | (bytes[22]! << 8) | bytes[23]!) >>> 0;
  return width > 0 && height > 0 ? { width, height } : null;
}

function extForMime(mime: StillMime): "png" | "jpg" | "webp" {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  return "png";
}

function normalizeMime(value: string | null | undefined): StillMime {
  if (value === "image/jpeg" || value === "image/webp" || value === "image/png") return value;
  return "image/png";
}

function stillFileName(threadId: string, sessionId: string, n: number, mime: StillMime): string {
  const digest = createHash("sha256").update(`${threadId}\0${sessionId}\0${n}`).digest("hex").slice(0, 24);
  return `${digest}_${n}.${extForMime(mime)}`;
}

function runSips(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(SIPS_PATH, args, { timeout: SIPS_TIMEOUT_MS, maxBuffer: 512 * 1024 }, (error) => {
      if (error !== null) reject(error);
      else resolve();
    });
  });
}

/**
 * Downscale and JPEG-compress large screenshots using macOS's built-in `sips`.
 * Falls back cleanly to the original bytes on non-macOS platforms or on error.
 */
export async function compressStill(
  raw: Uint8Array,
  options: { maxDimension?: number; thresholdBytes?: number } = {},
): Promise<{ bytes: Uint8Array; mime: StillMime }> {
  const mime = detectImageFormat(raw);
  if (mime === null) return { bytes: raw, mime: "image/png" };
  const maxDimension = options.maxDimension ?? MAX_STILL_DIMENSION;
  const thresholdBytes = options.thresholdBytes ?? COMPRESS_THRESHOLD_BYTES;
  const dims = mime === "image/png" ? pngDimensions(raw) : null;
  const oversized = dims !== null && Math.max(dims.width, dims.height) > maxDimension;
  if (!oversized && raw.length <= thresholdBytes) return { bytes: raw, mime };
  if (process.platform !== "darwin" || !existsSync(SIPS_PATH)) return { bytes: raw, mime };

  let workDir: string | null = null;
  try {
    workDir = await mkdtemp(join(tmpdir(), "bb-revyl-still-"));
    const inPath = join(workDir, `in.${extForMime(mime)}`);
    const outPath = join(workDir, "out.jpg");
    await writeFile(inPath, raw);
    const args = oversized
      ? ["-Z", String(maxDimension), "-s", "format", "jpeg", "-s", "formatOptions", String(JPEG_QUALITY), inPath, "--out", outPath]
      : ["-s", "format", "jpeg", "-s", "formatOptions", String(JPEG_QUALITY), inPath, "--out", outPath];
    await runSips(args);
    const compressed = await readFile(outPath);
    if (isJpeg(compressed) && compressed.length < raw.length) {
      return { bytes: compressed, mime: "image/jpeg" };
    }
    return { bytes: raw, mime };
  } catch {
    return { bytes: raw, mime };
  } finally {
    if (workDir !== null) await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

function unlinkQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

function safeFilePath(dir: string, fileName: string): string | null {
  if (fileName === "" || basename(fileName) !== fileName || !STILL_FILE_PATTERN.test(fileName)) return null;
  return join(dir, fileName);
}

function writeStillFile(dir: string, fileName: string, bytes: Uint8Array): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, fileName);
  const tmp = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o600 });
    renameSync(tmp, target);
  } catch (error) {
    unlinkQuietly(tmp);
    throw error;
  }
}

function readPragmaNumber(db: Database.Database, pragma: string): number {
  try {
    const value = db.pragma(pragma, { simple: true });
    return typeof value === "number" ? value : Number(value) || 0;
  } catch {
    return 0;
  }
}

function incrementalVacuum(db: Database.Database, pages = 64): void {
  try {
    if (readPragmaNumber(db, "auto_vacuum") === 2) {
      db.pragma(`incremental_vacuum(${pages})`);
    }
  } catch {
    // Best-effort space reclamation.
  }
}

function reclaimDatabaseSpace(db: Database.Database, forceCheck: boolean): boolean {
  try {
    const autoVacuum = readPragmaNumber(db, "auto_vacuum");
    const freelist = readPragmaNumber(db, "freelist_count");
    if (!forceCheck && freelist === 0) return false;
    if (autoVacuum !== 2) {
      db.pragma("auto_vacuum = INCREMENTAL");
      db.exec("VACUUM");
    } else if (freelist > 0) {
      db.pragma("incremental_vacuum");
    }
    db.pragma("wal_checkpoint(TRUNCATE)");
    return true;
  } catch {
    return false;
  }
}

export function createStillStore(db: Database.Database, optionsOrNow: StillStoreOptions | (() => number) = Date.now) {
  const opts: StillStoreOptions = typeof optionsOrNow === "function" ? { now: optionsOrNow } : optionsOrNow;
  const now = opts.now ?? Date.now;
  const dir = opts.dir ?? null;
  const compress = opts.compress ?? compressStill;
  const unpinnedMaxAgeMs = opts.unpinnedMaxAgeMs ?? UNPINNED_MAX_AGE_MS;

  const unlinkFiles = (fileNames: Iterable<string | null>) => {
    if (dir === null) return;
    for (const fileName of fileNames) {
      if (fileName === null) continue;
      const target = safeFilePath(dir, fileName);
      if (target !== null) unlinkQuietly(target);
    }
  };

  return {
    /** Keep a screenshot; returns its number, or null when it is not an image we keep. */
    add(threadId: string, sessionId: string, image: Uint8Array, mime?: StillMime): number | null {
      const detected = mime ?? detectImageFormat(image);
      if (detected === null || detectImageFormat(image) === null || image.length > MAX_STILL_BYTES) return null;
      const { n, evicted } = db.transaction(() => {
        const row = db.prepare(`SELECT MAX(n) AS n FROM device_stills WHERE session_id = ?`).get(sessionId) as { n: number | null };
        const nextN = (row.n ?? 0) + 1;
        let fileName: string | null = null;
        let inlineBlob: Buffer = Buffer.from(image);
        if (dir !== null) {
          fileName = stillFileName(threadId, sessionId, nextN, detected);
          writeStillFile(dir, fileName, image);
          inlineBlob = EMPTY_BLOB;
        }
        try {
          db.prepare(
            `INSERT INTO device_stills (session_id, n, thread_id, taken_at, png, file_name, mime, bytes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(sessionId, nextN, threadId, now(), inlineBlob, fileName, detected, image.length);
        } catch (error) {
          if (dir !== null && fileName !== null) unlinkQuietly(join(dir, fileName));
          throw error;
        }
        const toDrop = db
          .prepare(`SELECT file_name FROM device_stills WHERE session_id = ? AND n <= ? AND pinned = 0`)
          .all(sessionId, nextN - STILLS_PER_SESSION) as Array<{ file_name: string | null }>;
        if (toDrop.length > 0) {
          db.prepare(`DELETE FROM device_stills WHERE session_id = ? AND n <= ? AND pinned = 0`).run(sessionId, nextN - STILLS_PER_SESSION);
        }
        return { n: nextN, evicted: toDrop.map((entry) => entry.file_name) };
      })();
      unlinkFiles(evicted);
      return n;
    },

    /** Compress an oversized screenshot before storing it. */
    async addCompressed(threadId: string, sessionId: string, raw: Uint8Array): Promise<number | null> {
      if (detectImageFormat(raw) === null || raw.length > MAX_RAW_STILL_BYTES) return null;
      const compressed = await compress(raw);
      return this.add(threadId, sessionId, compressed.bytes, compressed.mime);
    },

    /** Metadata for one screenshot by number, or the latest; reads no image bytes. */
    getMeta(threadId: string, sessionId: string, n: number | null): StillMeta | null {
      const row = (
        n === null
          ? db
              .prepare(
                `SELECT n, taken_at, file_name, mime, bytes, length(png) AS inline_len
                 FROM device_stills
                 WHERE session_id = ? AND thread_id = ?
                 ORDER BY n DESC LIMIT 1`,
              )
              .get(sessionId, threadId)
          : db
              .prepare(
                `SELECT n, taken_at, file_name, mime, bytes, length(png) AS inline_len
                 FROM device_stills
                 WHERE session_id = ? AND thread_id = ? AND n = ?`,
              )
              .get(sessionId, threadId, n)
      ) as { n: number; taken_at: number; file_name: string | null; mime: string; bytes: number; inline_len: number } | undefined;
      if (row === undefined) return null;
      if (row.file_name !== null) {
        if (dir === null) return null;
        const target = safeFilePath(dir, row.file_name);
        if (target === null || !existsSync(target)) return null;
      } else if (row.inline_len === 0) {
        return null;
      }
      return {
        n: row.n,
        takenAt: row.taken_at,
        mime: normalizeMime(row.mime),
        bytes: row.bytes || row.inline_len,
        fileName: row.file_name,
      };
    },

    /** One screenshot by number, or the latest; only from the given thread. */
    get(threadId: string, sessionId: string, n: number | null): Still | null {
      const row = (
        n === null
          ? db
              .prepare(
                `SELECT n, taken_at, file_name, mime, CASE WHEN file_name IS NULL THEN png ELSE X'' END AS png
                 FROM device_stills
                 WHERE session_id = ? AND thread_id = ?
                 ORDER BY n DESC LIMIT 1`,
              )
              .get(sessionId, threadId)
          : db
              .prepare(
                `SELECT n, taken_at, file_name, mime, CASE WHEN file_name IS NULL THEN png ELSE X'' END AS png
                 FROM device_stills
                 WHERE session_id = ? AND thread_id = ? AND n = ?`,
              )
              .get(sessionId, threadId, n)
      ) as { n: number; taken_at: number; file_name: string | null; mime: string; png: Buffer } | undefined;
      if (row === undefined) return null;
      let bytes: Buffer;
      if (row.file_name !== null) {
        if (dir === null) return null;
        const target = safeFilePath(dir, row.file_name);
        if (target === null) return null;
        try {
          bytes = readFileSync(target);
        } catch {
          return null;
        }
      } else {
        if (row.png.length === 0) return null;
        bytes = row.png;
      }
      const mime = normalizeMime(row.mime);
      return { n: row.n, takenAt: row.taken_at, bytes, mime, png: bytes };
    },

    /** Whether this thread has any kept stills. */
    hasAny(threadId: string): boolean {
      return db.prepare(`SELECT 1 FROM device_stills WHERE thread_id = ? LIMIT 1`).get(threadId) !== undefined;
    },

    /** Keep this screenshot past the latest few: a reply shows it. */
    pin(threadId: string, sessionId: string, n: number): void {
      const row = db.prepare(`SELECT COUNT(*) AS pins FROM device_stills WHERE session_id = ? AND pinned = 1`).get(sessionId) as { pins: number };
      if (row.pins >= PINS_PER_SESSION) return;
      db.prepare(`UPDATE device_stills SET pinned = 1 WHERE session_id = ? AND thread_id = ? AND n = ?`).run(sessionId, threadId, n);
    },

    /** Drop unpinned screenshots of devices the thread no longer lists. */
    keepOnly(threadId: string, sessionIds: readonly string[]): void {
      const listed = new Set(sessionIds);
      const rows = db
        .prepare(`SELECT DISTINCT session_id FROM device_stills WHERE thread_id = ? AND pinned = 0`)
        .all(threadId) as Array<{ session_id: string }>;
      const toRemove = rows.map((row) => row.session_id).filter((id) => !listed.has(id));
      if (toRemove.length === 0) return;
      const selectFiles = db.prepare(`SELECT file_name FROM device_stills WHERE thread_id = ? AND session_id = ? AND pinned = 0`);
      const drop = db.prepare(`DELETE FROM device_stills WHERE thread_id = ? AND session_id = ? AND pinned = 0`);
      const files: Array<string | null> = [];
      db.transaction(() => {
        for (const sessionId of toRemove) {
          for (const row of selectFiles.all(threadId, sessionId) as Array<{ file_name: string | null }>) files.push(row.file_name);
          drop.run(threadId, sessionId);
        }
      })();
      unlinkFiles(files);
      incrementalVacuum(db);
    },

    /** An archived thread keeps only the screenshots its replies show. */
    dropUnpinned(threadId: string): void {
      const files = (
        db.prepare(`SELECT file_name FROM device_stills WHERE thread_id = ? AND pinned = 0`).all(threadId) as Array<{ file_name: string | null }>
      ).map((row) => row.file_name);
      const info = db.prepare(`DELETE FROM device_stills WHERE thread_id = ? AND pinned = 0`).run(threadId);
      unlinkFiles(files);
      if (info.changes > 0) incrementalVacuum(db);
    },

    forgetThread(threadId: string): void {
      const files = (db.prepare(`SELECT file_name FROM device_stills WHERE thread_id = ?`).all(threadId) as Array<{ file_name: string | null }>).map(
        (row) => row.file_name,
      );
      const info = db.prepare(`DELETE FROM device_stills WHERE thread_id = ?`).run(threadId);
      unlinkFiles(files);
      if (info.changes > 0) incrementalVacuum(db);
    },

    /**
     * Startup maintenance: prune expired unpinned stills, migrate legacy
     * inline SQLite BLOBs out to compressed disk files, drop orphaned files,
     * and reclaim freed SQLite pages + WAL space.
     */
    async maintain(isDisposed: () => boolean = () => false): Promise<StillMaintainResult> {
      const result: StillMaintainResult = { migrated: 0, pruned: 0, orphansRemoved: 0, compacted: false };
      if (isDisposed()) return result;

      // 1. Prune old unpinned stills.
      const cutoff = now() - unpinnedMaxAgeMs;
      const expired = db
        .prepare(`SELECT file_name FROM device_stills WHERE pinned = 0 AND taken_at < ?`)
        .all(cutoff) as Array<{ file_name: string | null }>;
      if (expired.length > 0) {
        const info = db.prepare(`DELETE FROM device_stills WHERE pinned = 0 AND taken_at < ?`).run(cutoff);
        result.pruned += info.changes;
        unlinkFiles(expired.map((row) => row.file_name));
      }

      // 2. Migrate legacy inline BLOB rows to compressed files on disk.
      if (dir !== null && !isDisposed()) {
        const legacy = db
          .prepare(`SELECT session_id, n, thread_id, png FROM device_stills WHERE length(png) > 0`)
          .all() as Array<{ session_id: string; n: number; thread_id: string; png: Buffer }>;
        for (const row of legacy) {
          if (isDisposed()) return result;
          if (detectImageFormat(row.png) === null) {
            db.prepare(`DELETE FROM device_stills WHERE session_id = ? AND n = ?`).run(row.session_id, row.n);
            result.pruned++;
            continue;
          }
          const compressed = await compress(row.png);
          if (isDisposed()) return result;
          const stillExists = db.prepare(`SELECT 1 FROM device_stills WHERE session_id = ? AND n = ?`).get(row.session_id, row.n) !== undefined;
          if (!stillExists) continue;
          const fileName = stillFileName(row.thread_id, row.session_id, row.n, compressed.mime);
          writeStillFile(dir, fileName, compressed.bytes);
          db.prepare(`UPDATE device_stills SET png = ?, file_name = ?, mime = ?, bytes = ? WHERE session_id = ? AND n = ?`).run(
            EMPTY_BLOB,
            fileName,
            compressed.mime,
            compressed.bytes.length,
            row.session_id,
            row.n,
          );
          result.migrated++;
        }

        // 3. Remove orphaned still files left on disk without a matching DB row.
        if (!isDisposed() && existsSync(dir)) {
          const live = new Set(
            (db.prepare(`SELECT file_name FROM device_stills WHERE file_name IS NOT NULL`).all() as Array<{ file_name: string }>).map(
              (row) => row.file_name,
            ),
          );
          for (const entry of readdirSync(dir)) {
            if (!STILL_FILE_PATTERN.test(entry) && !entry.endsWith(".tmp")) continue;
            if (!live.has(entry)) {
              unlinkQuietly(join(dir, entry));
              result.orphansRemoved++;
            }
          }
        }
      }

      // 4. Reclaim SQLite pages and truncate the WAL.
      if (!isDisposed()) {
        result.compacted = reclaimDatabaseSpace(db, result.migrated > 0 || result.pruned > 0);
      }
      return result;
    },
  };
}
