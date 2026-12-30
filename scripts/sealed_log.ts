/**
 * Debug logs as the app seals them for the maintainers, version 1:
 *
 *   "SLG1" | one-time public key (32) | recipients (1)
 *   | for each: key ID (8) | nonce (12) | sealed content key (48)
 *   | nonce (12) | AES-256-GCM of the gzipped text, with its tag
 *
 * A content key is sealed with HKDF-SHA-256 of the X25519 secret between the
 * one-time key and the recipient's. The report ID is authenticated throughout,
 * so a log cannot be passed off as another report's.
 *
 * Only WebCrypto and streams, which Node and the tests' runtime both have.
 */

export interface LogKey {
  /** The start of the public key's SHA-256, in hexadecimal. */
  id: string;
  /** Raw, in base64. */
  publicKey: string;
  /** PKCS #8, in base64. */
  privateKey: string;
}

/** None of the keys at hand is among the log's recipients. */
export class NoKey extends Error {
  constructor(recipients: string[]) {
    super(`Sealed for other keys: ${recipients.join(", ")}`);
  }
}

const magic = "SLG1";
const info = "submersion-report-log-v1";
const entry = 8 + 12 + 48;
const maxText = 10 * 1024 * 1024;

const utf8 = new TextEncoder();
const x25519 = { name: "X25519" };

type Bytes = Uint8Array<ArrayBuffer>;

export async function newLogKey(): Promise<LogKey> {
  const pair = await newPair();
  const publicKey = await rawPublic(pair.publicKey);
  const privateKey = (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer;
  return {
    id: await keyId(publicKey),
    publicKey: toBase64(publicKey),
    privateKey: toBase64(new Uint8Array(privateKey)),
  };
}

export async function sealLog(
  text: string,
  reportId: string,
  publicKeys: string[],
): Promise<string> {
  const report = utf8.encode(reportId);
  const oneTime = await newPair();
  const oneTimePublic = await rawPublic(oneTime.publicKey);
  const contentKey = random(32);
  const parts: Uint8Array[] = [
    utf8.encode(magic),
    oneTimePublic,
    Uint8Array.of(publicKeys.length),
  ];
  for (const encoded of publicKeys) {
    const raw = fromBase64(encoded);
    const key = await wrappingKey(oneTime.privateKey, raw, oneTimePublic, raw);
    const nonce = random(12);
    parts.push(fromHex(await keyId(raw)), nonce, await encrypt(key, nonce, report, contentKey));
  }
  const nonce = random(12);
  const packed = await collect(gzip(utf8.encode(text)), Infinity);
  parts.push(nonce, await encrypt(await aesKey(contentKey), nonce, report, packed));
  return toBase64(join(parts));
}

/** The text of a log. Throws [NoKey], or any error when it is not intact. */
export async function openLog(sealed: string, reportId: string, keys: LogKey[]): Promise<string> {
  const bytes = fromBase64(sealed);
  const report = utf8.encode(reportId);
  let at = 0;
  const take = (length: number): Bytes => {
    if (at + length > bytes.length) throw new Error("The log is incomplete");
    return bytes.slice(at, (at += length));
  };
  if (new TextDecoder().decode(take(4)) !== magic) throw new Error("Not a sealed log");
  const oneTimePublic = take(32);
  const [count] = take(1);
  const recipients = Array.from({ length: count! }, () => take(entry));
  const nonce = take(12);
  const content = take(bytes.length - at);

  const ids = recipients.map((recipient) => toHex(recipient.slice(0, 8)));
  const key = keys.find(({ id }) => ids.includes(id));
  if (key === undefined) throw new NoKey(ids);
  const recipient = recipients[ids.indexOf(key.id)]!;
  const own = await crypto.subtle.importKey("pkcs8", fromBase64(key.privateKey), x25519, false, [
    "deriveBits",
  ]);
  const wrapping = await wrappingKey(own, oneTimePublic, oneTimePublic, fromBase64(key.publicKey));
  const contentKey = await decrypt(wrapping, recipient.slice(8, 20), report, recipient.slice(20));
  const packed = await decrypt(await aesKey(contentKey), nonce, report, content);
  const unpacked = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new TextDecoder().decode(await collect(unpacked, maxText));
}

/**
 * [text] without what a terminal would act on or show in another order. Anyone
 * can seal a log, so its text is not to be trusted.
 */
export const printable = (text: string): string =>
  text.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\u202A-\u202E\u2066-\u2069]/g, "");

async function newPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(x25519, true, ["deriveBits"])) as CryptoKeyPair;
}

async function rawPublic(key: CryptoKey): Promise<Bytes> {
  return new Uint8Array((await crypto.subtle.exportKey("raw", key)) as ArrayBuffer);
}

async function keyId(publicKey: Bytes): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", publicKey);
  return toHex(new Uint8Array(hash).slice(0, 8));
}

/** The key between [own] and [other] that seals or opens a content key. */
async function wrappingKey(
  own: CryptoKey,
  other: Bytes,
  oneTimePublic: Bytes,
  recipientPublic: Bytes,
): Promise<CryptoKey> {
  const publicKey = await crypto.subtle.importKey("raw", other, x25519, false, []);
  // Workers' types name the parameter `$public`; the standard is `public`.
  const algorithm = { name: "X25519", public: publicKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const secret = await crypto.subtle.deriveBits(algorithm, own, 256);
  const material = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const salt = join([oneTimePublic, recipientPublic]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info: utf8.encode(info) },
    material,
    256,
  );
  return aesKey(new Uint8Array(bits));
}

const aesKey = (raw: Bytes): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

async function encrypt(key: CryptoKey, iv: Bytes, additionalData: Bytes, data: Bytes) {
  return new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, data),
  );
}

async function decrypt(key: CryptoKey, iv: Bytes, additionalData: Bytes, data: Bytes) {
  return new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, data),
  );
}

const gzip = (bytes: Bytes): ReadableStream<Uint8Array> =>
  new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));

/** Reads [stream], giving up as soon as it passes [limit] bytes. */
async function collect(stream: ReadableStream<Uint8Array>, limit: number): Promise<Bytes> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return join(chunks);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new Error("The log is too large when unpacked");
    }
    chunks.push(value);
  }
}

const random = (length: number): Bytes => crypto.getRandomValues(new Uint8Array(length));

function join(parts: Uint8Array[]): Bytes {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.byteLength;
  }
  return bytes;
}

const toHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const fromHex = (hex: string): Bytes =>
  Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // All at once would be too many arguments for one call.
  for (let at = 0; at < bytes.length; at += 8192) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  return btoa(binary);
}

const fromBase64 = (text: string): Bytes =>
  Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
