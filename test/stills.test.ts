import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { MODE_MIGRATIONS } from "../src/mode";
import { STILLS_PER_SESSION, compressStill, createStillStore, pngDimensions } from "../src/stills";

const png = (tag: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tag]);
const jpeg = (tag: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, tag, 0xff, 0xd9]);

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]!;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Build a real valid RGB PNG with smooth UI-like gradients and cards (like an iOS screenshot). */
function makeRealPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    const band = Math.floor(y / 120) % 2;
    const rBase = Math.round((y / height) * 200) + 20;
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 3;
      const inCard = x > 80 && x < width - 80 && y % 200 > 30 && y % 200 < 170;
      raw[px] = inCard ? 245 : rBase;
      raw[px + 1] = inCard ? 245 : Math.round((x / width) * 180) + 40;
      raw[px + 2] = inCard ? (band === 0 ? 250 : 235) : 180;
    }
  }
  const idat = deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const tempDirs: string[] = [];
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), "bb-revyl-stills-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup(options: { dir?: string; fileDb?: boolean; now?: () => number; unpinnedMaxAgeMs?: number } = {}) {
  const base = options.fileDb ? makeTempDir() : null;
  const dbPath = base === null ? ":memory:" : join(base, "data.db");
  const db = new Database(dbPath);
  for (const statement of MODE_MIGRATIONS) db.exec(statement);
  const dir = options.dir ?? (base === null ? makeTempDir() : join(base, "stills"));
  const stills = createStillStore(db, { dir, now: options.now ?? (() => 1000), unpinnedMaxAgeMs: options.unpinnedMaxAgeMs });
  return { db, dbPath, dir, stills };
}

describe("still store", () => {
  it("numbers screenshots per session, stores files on disk with empty SQLite BLOBs, and scopes reads to the thread", () => {
    const { db, dir, stills } = setup();
    expect(stills.add("thr_a", "s1", png(1))).toBe(1);
    expect(stills.add("thr_a", "s1", png(2))).toBe(2);
    expect(stills.get("thr_a", "s1", null)?.n).toBe(2);
    expect(stills.get("thr_a", "s1", 1)?.bytes[8]).toBe(1);
    expect(stills.get("thr_a", "s1", 1)?.png[8]).toBe(1);
    expect(stills.get("thr_b", "s1", null)).toBeNull();
    expect(stills.getMeta("thr_b", "s1", null)).toBeNull();
    expect(stills.getMeta("thr_a", "s1", 1)).toMatchObject({ n: 1, takenAt: 1000, mime: "image/png", bytes: 9 });

    // SQLite holds 0-byte placeholder BLOBs while files live on disk.
    const sizes = db.prepare(`SELECT length(png) AS len, file_name FROM device_stills`).all() as Array<{ len: number; file_name: string }>;
    expect(sizes).toHaveLength(2);
    expect(sizes.every((row) => row.len === 0 && existsSync(join(dir, row.file_name)))).toBe(true);
    db.close();
  });

  it("drops unpinned screenshots and their disk files on keepOnly and archive", () => {
    const { db, dir, stills } = setup();
    stills.add("thr_a", "old", png(1));
    stills.add("thr_a", "old", png(2));
    stills.pin("thr_a", "old", 2);
    stills.add("thr_a", "new", png(3));
    expect(readdirSync(dir)).toHaveLength(3);

    stills.keepOnly("thr_a", ["new"]);
    expect(stills.get("thr_a", "old", 1)).toBeNull();
    expect(stills.get("thr_a", "old", 2)).not.toBeNull();
    expect(stills.get("thr_a", "new", 1)).not.toBeNull();
    expect(readdirSync(dir)).toHaveLength(2);

    stills.dropUnpinned("thr_a");
    expect(stills.get("thr_a", "new", 1)).toBeNull();
    expect(stills.get("thr_a", "old", 2)).not.toBeNull();
    expect(readdirSync(dir)).toHaveLength(1);
    db.close();
  });

  it("refuses what is not a supported image", () => {
    const { db, stills } = setup();
    expect(stills.add("thr_a", "s1", new TextEncoder().encode("not an image at all"))).toBeNull();
    expect(stills.add("thr_a", "s1", jpeg(7))).toBe(1);
    expect(stills.get("thr_a", "s1", 1)?.mime).toBe("image/jpeg");
    db.close();
  });

  it("keeps the latest few and every pinned one, evicting disk files until the thread is forgotten", () => {
    const { db, dir, stills } = setup();
    stills.add("thr_a", "s1", png(1));
    stills.pin("thr_a", "s1", 1);
    stills.add("thr_a", "s1", png(2));
    for (let i = 0; i < STILLS_PER_SESSION; i++) stills.add("thr_a", "s1", png(3));
    expect(stills.get("thr_a", "s1", 1)).not.toBeNull();
    expect(stills.get("thr_a", "s1", 2)).toBeNull();
    expect(readdirSync(dir)).toHaveLength(STILLS_PER_SESSION + 1);

    stills.forgetThread("thr_a");
    expect(stills.get("thr_a", "s1", null)).toBeNull();
    expect(readdirSync(dir)).toEqual([]);
    db.close();
  });

  it("returns null cleanly if a still file is missing on disk", () => {
    const { db, dir, stills } = setup();
    stills.add("thr_a", "s1", png(1));
    for (const file of readdirSync(dir)) rmSync(join(dir, file));
    expect(stills.getMeta("thr_a", "s1", 1)).toBeNull();
    expect(stills.get("thr_a", "s1", 1)).toBeNull();
    db.close();
  });

  it("migrates legacy inline SQLite BLOBs to disk, prunes expired/orphan files, and shrinks the DB file", async () => {
    let clock = 100_000;
    const { db, dbPath, dir, stills } = setup({ fileDb: true, now: () => clock, unpinnedMaxAgeMs: 10_000 });
    // Simulate legacy rows with large inline PNG BLOBs directly in SQLite (uncompressed-ish size via varied stripes).
    const bigPng = makeRealPng(600, 900);
    const insertLegacy = db.prepare(`INSERT INTO device_stills (session_id, n, thread_id, taken_at, png, pinned) VALUES (?, ?, ?, ?, ?, ?)`);
    for (let i = 1; i <= 12; i++) {
      insertLegacy.run("legacy-sess", i, "thr_old", clock, bigPng, i === 1 ? 1 : 0);
    }
    // Add an expired unpinned row too.
    insertLegacy.run("expired-sess", 1, "thr_exp", clock - 50_000, bigPng, 0);
    // Add an orphan file on disk.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${"a".repeat(24)}_99.png`), png(9));

    db.pragma("wal_checkpoint(TRUNCATE)");
    const sizeBefore = statSync(dbPath).size;
    expect(sizeBefore).toBeGreaterThan(bigPng.length * 6);

    const stats = await stills.maintain();
    expect(stats.migrated).toBe(12);
    expect(stats.pruned).toBe(1);
    expect(stats.orphansRemoved).toBe(1);
    expect(stats.compacted).toBe(true);

    const sizeAfter = statSync(dbPath).size;
    expect(sizeAfter).toBeLessThan(sizeBefore / 2);
    expect(db.pragma("auto_vacuum", { simple: true })).toBe(2);

    // Every migrated row is still readable via get() and stored on disk.
    const read = stills.get("thr_old", "legacy-sess", 1);
    expect(read).not.toBeNull();
    expect(read!.bytes.length).toBeGreaterThan(0);
    expect(stills.get("thr_exp", "expired-sess", 1)).toBeNull();
    db.close();
  }, 15_000);

  it("downscales and JPEG-compresses oversized retina PNGs on macOS", async () => {
    const retinaPng = makeRealPng(1320, 1600);
    expect(pngDimensions(retinaPng)).toEqual({ width: 1320, height: 1600 });
    const compressed = await compressStill(retinaPng);
    if (process.platform === "darwin") {
      expect(compressed.mime).toBe("image/jpeg");
      expect(compressed.bytes.length).toBeLessThan(retinaPng.length);
    } else {
      expect(compressed.mime).toBe("image/png");
    }
  }, 15_000);
});
