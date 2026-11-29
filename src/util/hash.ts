// Hashing helper. Owns SHA-256 hex digests only.

import { createHash } from "node:crypto";

/** The SHA-256 of text or bytes as lowercase hex. */
export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}
