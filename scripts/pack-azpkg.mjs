#!/usr/bin/env node
/**
 * Pack an AgentZ Native Plugin directory into a distributable `.azpkg` archive.
 *
 * Includes `plugin.json`, `dist/**`, and `schemas/**` only — raw `src/**`
 * files are intentionally excluded so commercial plugins can ship compiled
 * bundles without exposing original source code.
 *
 * Usage:
 *   node scripts/pack-azpkg.mjs <plugin-dir> [output-file.azpkg]
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";

// Minimal zero-dependency ZIP writer (Deflate + CRC32) compatible with Rust `zip` crate.
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name.replace(/\\/g, "/"), "utf8");
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function walkFiles(baseDir, relDir) {
  const fullDir = path.join(baseDir, relDir);
  if (!fs.existsSync(fullDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const rel = path.posix.join(relDir.replace(/\\/g, "/"), entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(baseDir, rel));
    } else if (entry.isFile()) {
      out.push({ name: rel, data: fs.readFileSync(path.join(baseDir, rel)) });
    }
  }
  return out;
}

const pluginDir = process.argv[2];
if (!pluginDir) {
  console.error("Usage: node scripts/pack-azpkg.mjs <plugin-dir> [output.azpkg]");
  process.exit(1);
}

const resolvedDir = path.resolve(pluginDir);
const manifestPath = path.join(resolvedDir, "plugin.json");
if (!fs.existsSync(manifestPath)) {
  console.error(`plugin.json not found in ${resolvedDir}`);
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const entries = [
  { name: "plugin.json", data: fs.readFileSync(manifestPath) },
  ...walkFiles(resolvedDir, "dist"),
  ...walkFiles(resolvedDir, "schemas"),
];

const outPath =
  process.argv[3]
    ? path.resolve(process.argv[3])
    : path.join(resolvedDir, `${manifest.id}-${manifest.version}.azpkg`);

const zipBuf = buildZipBuffer(entries);
fs.writeFileSync(outPath, zipBuf);
const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");

console.log(`Packed ${entries.length} file(s) -> ${outPath}`);
console.log(`SHA-256: ${sha256}`);
