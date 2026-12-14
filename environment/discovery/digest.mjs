// Canonical JSON and SHA-256 helpers shared by every discovery module.
// Pure functions only: nothing here touches the clock, the environment or the filesystem
// beyond the explicit read helpers at the bottom of the file.

import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync } from "node:fs";

export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_JSON_INDENT = 10;

/**
 * Serialise a JSON value with recursively sorted object keys.
 *
 * Every digest and every byte comparison in this layer goes through this function so that
 * two logically equal records cannot produce different digests because of key order.
 */
export function canonicalJson(value, options = {}) {
  const space = options.space === undefined ? 0 : options.space;
  if (!Number.isInteger(space) || space < 0 || space > MAX_JSON_INDENT) {
    throw new TypeError("canonicalJson: space must be an integer between 0 and 10");
  }
  return writeValue(value, space, 0, true);
}

function writeValue(value, space, depth, atRoot) {
  if (value === null) return "null";

  const typeofValue = typeof value;
  if (typeofValue === "string") return JSON.stringify(value);
  if (typeofValue === "boolean") return value ? "true" : "false";
  if (typeofValue === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonicalJson: only finite numbers can be serialised");
    }
    return JSON.stringify(value);
  }
  if (typeofValue === "undefined") {
    if (atRoot) throw new TypeError("canonicalJson: the document root must not be undefined");
    return "null";
  }

  const indent = space === 0 ? "" : " ".repeat(space * (depth + 1));
  const closingIndent = space === 0 ? "" : " ".repeat(space * depth);
  const separator = space === 0 ? ":" : ": ";
  const joiner = space === 0 ? "," : ",\n";

  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = value.map((item) => indent + writeValue(item, space, depth + 1, false));
    return `[\n${items.join(joiner)}\n${closingIndent}]`;
  }

  if (typeofValue === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    if (keys.length === 0) return "{}";
    const entries = keys.map(
      (key) => `${indent}${JSON.stringify(key)}${separator}${writeValue(value[key], space, depth + 1, false)}`,
    );
    return `{\n${entries.join(joiner)}\n${closingIndent}}`;
  }

  throw new TypeError(`canonicalJson: unsupported value of type ${typeofValue}`);
}

/** Digest of a UTF-8 string, rendered with the `sha256:` prefix used by the frozen protocol. */
export function sha256Text(text) {
  return `sha256:${createHash("sha256").update(String(text), "utf8").digest("hex")}`;
}

/** Digest of a byte buffer, rendered with the `sha256:` prefix. */
export function sha256Bytes(bytes) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Digest of the canonical form of a JSON value. */
export function digestOfValue(value) {
  return sha256Text(canonicalJson(value));
}

/** Convert CRLF and lone CR to LF so that command output digests are platform stable. */
export function normalizeNewlines(text) {
  return String(text).replace(/\r\n?/g, "\n");
}

/** Normalise captured command output before hashing or marker matching. */
export function normalizeOutput(text) {
  return normalizeNewlines(text)
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .trim();
}

/** Stream-hash a file. Rejects with the underlying filesystem error when the file is unreadable. */
export async function sha256File(filePath) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Synchronous file hash used by drift detection.
 *
 * The read is chunked so that a multi-hundred-megabyte DCC binary does not have to be held in
 * memory just to answer "is this still the same file?".
 */
export function sha256FileSync(filePath) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(READ_CHUNK_BYTES);
  const descriptor = openSync(filePath, "r");
  try {
    for (;;) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    closeSync(descriptor);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** True when a value already looks like a lowercase SHA-256 digest. */
export function isDigest(value) {
  return typeof value === "string" && DIGEST_PATTERN.test(value);
}

/** First twelve hex characters of a digest, for human readable CLI output. */
export function shortDigest(value) {
  return isDigest(value) ? value.slice(7, 19) : "unrecorded";
}
