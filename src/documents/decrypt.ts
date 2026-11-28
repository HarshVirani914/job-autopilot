// Decrypts an owner-encrypted PDF (#83): one with an owner password that restricts
// editing but an empty user password, so it opens without one, as the user's enrollment
// certificate does. pdf-lib loads such a file only with ignoreEncryption and then copies
// its streams still encrypted, so the merged Anlagen PDF would show garbage. This
// decrypts every string and stream in place with the PDF Standard security handler
// (ISO 32000-2, 7.6.4: RC4 40 to 128 bit, AES-128 and AES-256, revisions 2 to 6) and
// drops the encryption from the trailer. A file that needs a user password, or another
// security handler, is refused with the reason.

import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFString,
  type PDFDocument,
  type PDFObject,
} from "pdf-lib";

const PAD = Buffer.from(
  "28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a",
  "hex",
);

type Cipher = "none" | "rc4" | "aes128" | "aes256";

/** Why `doc` cannot be decrypted, or null after it was decrypted in place. */
export function decryptPdf(doc: PDFDocument): string | null {
  const context = doc.context;
  const encryptRef = context.trailerInfo.Encrypt;
  const encrypt = context.lookup(encryptRef);
  if (!(encrypt instanceof PDFDict)) return "its encryption dictionary cannot be read";
  const name = (key: string): string | null => {
    const v = encrypt.lookup(PDFName.of(key));
    return v instanceof PDFName ? v.decodeText() : null;
  };
  const num = (key: string, fallback: number): number => {
    const v = encrypt.lookup(PDFName.of(key));
    return v instanceof PDFNumber ? v.asNumber() : fallback;
  };
  const bytes = (key: string): Buffer | null => {
    const v = encrypt.lookup(PDFName.of(key));
    return v instanceof PDFString || v instanceof PDFHexString ? Buffer.from(v.asBytes()) : null;
  };
  if (name("Filter") !== "Standard") return `it uses the ${name("Filter") ?? "unknown"} security handler`;
  const v = num("V", 0);
  const r = num("R", 0);
  const o = bytes("O");
  const u = bytes("U");
  if (!o || !u) return "its encryption dictionary has no O or U entry";
  const encryptMetadata = encrypt.lookup(PDFName.of("EncryptMetadata"))?.toString() !== "false";

  let streamCipher: Cipher;
  let stringCipher: Cipher;
  if (v === 1 || v === 2) streamCipher = stringCipher = "rc4";
  else if (v === 4 || v === 5) {
    const filter = (key: string): Cipher | null => {
      const f = name(key) ?? "Identity";
      if (f === "Identity") return "none";
      const cf = encrypt.lookup(PDFName.of("CF"));
      const entry = cf instanceof PDFDict ? cf.lookup(PDFName.of(f)) : undefined;
      const cfm = entry instanceof PDFDict ? entry.lookup(PDFName.of("CFM")) : undefined;
      const method = cfm instanceof PDFName ? cfm.decodeText() : "None";
      return method === "V2" ? "rc4" : method === "AESV2" ? "aes128" : method === "AESV3" ? "aes256" : method === "None" ? "none" : null;
    };
    const s = filter("StmF");
    const t = filter("StrF");
    if (s === null || t === null) return "it uses an unknown crypt filter";
    streamCipher = s;
    stringCipher = t;
  } else return `it uses encryption version ${v}`;

  let key: Buffer;
  if (r >= 5) {
    const ue = bytes("UE");
    if (u.length < 48 || !ue) return "its encryption dictionary is incomplete";
    const hash = (salt: Buffer): Buffer => (r === 5 ? createHash("sha256").update(salt).digest() : hash2B(salt));
    if (!hash(u.subarray(32, 40)).equals(u.subarray(0, 32))) return "it needs a password to open";
    const d = createDecipheriv("aes-256-cbc", hash(u.subarray(40, 48)), Buffer.alloc(16));
    d.setAutoPadding(false);
    key = Buffer.concat([d.update(ue.subarray(0, 32)), d.final()]);
  } else if (r >= 2) {
    const id = context.lookup(context.trailerInfo.ID);
    const first = id instanceof PDFArray ? id.lookup(0) : undefined;
    const id0 = first instanceof PDFString || first instanceof PDFHexString ? Buffer.from(first.asBytes()) : Buffer.alloc(0);
    const n = r === 2 ? 5 : num("Length", 40) / 8;
    const p = Buffer.alloc(4);
    p.writeInt32LE(num("P", 0) | 0);
    let h = md5(PAD, o.subarray(0, 32), p, id0, r >= 4 && !encryptMetadata ? Buffer.from([255, 255, 255, 255]) : Buffer.alloc(0));
    if (r >= 3) for (let i = 0; i < 50; i++) h = md5(h.subarray(0, n));
    key = h.subarray(0, n);
    // The empty user password must open it (Algorithms 4 and 5).
    let check: Buffer;
    if (r === 2) check = rc4(key, PAD);
    else {
      check = rc4(key, md5(PAD, id0));
      for (let i = 1; i <= 19; i++) check = rc4(Buffer.from(key.map((b) => b ^ i)), check);
    }
    if (!check.subarray(0, r === 2 ? 32 : 16).equals(u.subarray(0, r === 2 ? 32 : 16))) return "it needs a password to open";
  } else return `it uses encryption revision ${r}`;

  const objectKey = (ref: PDFRef, cipher: Cipher): Buffer => {
    if (cipher === "aes256") return key;
    const extra = Buffer.from([ref.objectNumber, ref.objectNumber >> 8, ref.objectNumber >> 16, ref.generationNumber, ref.generationNumber >> 8]);
    const h = md5(key, extra, cipher === "aes128" ? Buffer.from("sAlT") : Buffer.alloc(0));
    return h.subarray(0, Math.min(key.length + 5, 16));
  };
  const decrypt = (ref: PDFRef, cipher: Cipher, data: Uint8Array): Uint8Array => {
    if (cipher === "none") return data;
    const k = objectKey(ref, cipher);
    const buf = Buffer.from(data);
    if (cipher === "rc4") return rc4(k, buf);
    if (buf.length < 32 || buf.length % 16 !== 0) return new Uint8Array(0);
    const d = createDecipheriv(cipher === "aes128" ? "aes-128-cbc" : "aes-256-cbc", k, buf.subarray(0, 16));
    return Buffer.concat([d.update(buf.subarray(16)), d.final()]);
  };
  const strings = (ref: PDFRef, value: PDFObject): PDFObject => {
    if (value instanceof PDFString || value instanceof PDFHexString) {
      return PDFHexString.of(Buffer.from(decrypt(ref, stringCipher, value.asBytes())).toString("hex"));
    }
    if (value instanceof PDFArray) {
      for (let i = 0; i < value.size(); i++) value.set(i, strings(ref, value.get(i)));
    } else if (value instanceof PDFDict) {
      for (const [k, v] of value.entries()) value.set(k, strings(ref, v));
    }
    return value;
  };

  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (ref === encryptRef || (encryptRef instanceof PDFRef && ref.objectNumber === encryptRef.objectNumber)) continue;
    if (object instanceof PDFRawStream) {
      const type = object.dict.lookup(PDFName.of("Type"));
      if (type === PDFName.of("XRef")) continue;
      strings(ref, object.dict);
      if (type === PDFName.of("Metadata") && !encryptMetadata) continue;
      context.assign(ref, PDFRawStream.of(object.dict, decrypt(ref, streamCipher, object.contents)));
    } else {
      context.assign(ref, strings(ref, object));
    }
  }
  delete context.trailerInfo.Encrypt;
  return null;
}

function md5(...parts: Buffer[]): Buffer {
  const h = createHash("md5");
  for (const p of parts) h.update(p);
  return h.digest();
}

/** RC4 (in JavaScript: OpenSSL 3 keeps it in the legacy provider). */
export function rc4(key: Uint8Array, data: Uint8Array): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  const out = Buffer.alloc(data.length);
  for (let n = 0, i = 0, j = 0; n < data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
    out[n] = data[n]! ^ s[(s[i]! + s[j]!) & 255]!;
  }
  return out;
}

/** Algorithm 2.B (revision 6) for the empty user password. */
function hash2B(salt: Buffer): Buffer {
  let k = createHash("sha256").update(salt).digest();
  for (let i = 0; ; i++) {
    const k1 = Buffer.concat(Array.from({ length: 64 }, () => k));
    const c = createCipheriv("aes-128-cbc", k.subarray(0, 16), k.subarray(16, 32));
    c.setAutoPadding(false);
    const e = Buffer.concat([c.update(k1), c.final()]);
    let sum = 0;
    for (let b = 0; b < 16; b++) sum += e[b]!;
    k = createHash(["sha256", "sha384", "sha512"][sum % 3]!).update(e).digest();
    if (i >= 63 && e[e.length - 1]! <= i - 31) break;
  }
  return k.subarray(0, 32);
}
