/**
 * Screens what a client sends to a passkey ceremony so that text of its own
 * choosing stays out of V8's string table. V8 interns every JSON member name,
 * JSON values of up to 10 characters, and any string used as a `Map` or
 * property key. That table belongs to the whole isolate, holds its entries
 * until a full GC and hashes identically in every process: a client can
 * compute colliding strings of any spelling, plant them over many small
 * requests and have each later lookup walk the lot. So `JSON.parse` and the
 * verifier's decoders are only handed the names listed below, which are
 * interned anyway as literals of this module. The lists are searched with
 * `includes`, which compares and does not intern.
 */
import { isoBase64URL, isoUint8Array } from '@simplewebauthn/server/helpers';

/** Request members that AuthDO or the verifier reads. */
const BODY_NAMES: readonly string[] = [
  'response', 'uid', 'challenge', 'session', 'id', 'rawId', 'type', 'clientDataJSON',
  'attestationObject', 'transports', 'authenticatorData', 'signature', 'userHandle',
];
/** Names and short values that browsers put in client data. */
const CLIENT_DATA_STRINGS: readonly string[] = [
  'type', 'challenge', 'origin', 'crossOrigin', 'topOrigin', 'tokenBinding', 'status',
  'present', 'supported', 'id', 'androidPackageName', 'hashAlgorithm', 'SHA-256',
  'clientExtensions', 'authenticatorExtensions', 'other_keys_can_be_added_here',
  'extra_keys_may_be_added_here', 'new_keys_may_be_added_here',
];
// The signature covers client data as sent, and clients may add members to
// it, so unlike the body it cannot be trimmed. Room is left for one further
// name with a short value, and a ceremony only gets here once its challenge
// has been spent.
const MAX_OTHER_CLIENT_DATA_STRINGS = 2;
/**
 * The members of an attestation object, the labels Firefox 117 and 118 write
 * as text in an EdDSA key, and the extension outputs a platform may add
 * without being asked.
 */
const CBOR_TEXT: readonly string[] = [
  'fmt', 'attStmt', 'authData', 'none', 'packed', 'alg', 'sig', 'x5c', 'OKP', 'Ed25519',
  'credProtect', 'credBlob', 'credProps', 'rk', 'hmac-secret', 'hmac-secret-mc',
  'largeBlobKey', 'minPinLength', 'pinComplexityPolicy', 'thirdPartyPayment', 'uvi', 'uvm',
];
/** Start of a key announced as a map of three that the verifier reads as four. */
const FIREFOX_117_EDDSA_KEY = 'a301634f4b500327206745643235353139';
// When the table grows it is refilled in slot order, which can put even the
// listed names behind colliding entries, so one text may use them only a few
// times.
const MAX_KNOWN_STRINGS = 24;
const MAX_ARRAY_INDEX = 2 ** 32 - 2;
const MAX_INTERNED_VALUE_CHARS = 10;
const VALUE_PAD = ' '.repeat(MAX_INTERNED_VALUE_CHARS + 1);

/**
 * Calls `visit` for each string in JSON text with the offsets between its
 * quotes, its decoded length, and whether it is a member name. On malformed
 * text `JSON.parse` stops no later than the place where this scan could
 * disagree with it.
 */
function forEachJsonString(
  json: string,
  visit: (start: number, end: number, length: number, isName: boolean) => void,
): void {
  let at = json.indexOf('"') + 1;
  while (at > 0) {
    const start = at;
    let length = 0;
    for (; at < json.length && json.charCodeAt(at) !== 0x22; length += 1) {
      if (json.charCodeAt(at) !== 0x5c) at += 1;
      else at += json.charCodeAt(at + 1) === 0x75 ? 6 : 2;
    }
    let next = at + 1;
    while (json.charCodeAt(next) <= 0x20) next += 1;
    visit(start, at, length, json.charCodeAt(next) === 0x3a);
    at = json.indexOf('"', next) + 1;
  }
}

function withoutPadding(value: unknown): unknown {
  if (typeof value === 'string') return value.slice(VALUE_PAD.length);
  if (Array.isArray(value)) return value.map(withoutPadding);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => name !== '')
      .map(([name, member]) => [name, withoutPadding(member)]),
  );
}

/**
 * `JSON.parse` for the body of an AuthDO request. Members that nothing reads
 * are left out, and string values are padded beyond the length V8 interns
 * while they are parsed.
 */
export function parseAuthBody(json: string): unknown {
  const parts: string[] = [];
  let copied = 0;
  let names = 0;
  forEachJsonString(json, (start, end, _length, isName) => {
    parts.push(json.slice(copied, start));
    copied = start;
    if (!isName) parts.push(VALUE_PAD);
    else if (BODY_NAMES.includes(json.slice(start, end))) names += 1;
    else copied = end;
  });
  if (names > MAX_KNOWN_STRINGS) throw new SyntaxError('Too many JSON members');
  parts.push(json.slice(copied));
  return withoutPadding(JSON.parse(parts.join('')));
}

/** Whether the verifier's `JSON.parse` would intern more than a browser writes. */
export function isUnsafeClientData(clientDataJSON: string): boolean {
  const json = isoBase64URL.toUTF8String(clientDataJSON);
  let known = 0;
  let others = 0;
  forEachJsonString(json, (start, end, length, isName) => {
    if (!isName && length > MAX_INTERNED_VALUE_CHARS) return;
    if (CLIENT_DATA_STRINGS.includes(json.slice(start, end))) known += 1;
    else others += 1;
  });
  return known > MAX_KNOWN_STRINGS || others > MAX_OTHER_CLIENT_DATA_STRINGS;
}

/**
 * The offset behind `items` CBOR items, or Infinity when they hold text that
 * is not in CBOR_TEXT or, with `indicesOnly`, an integer that is no array
 * index. The verifier encodes the items of authenticator data again, decodes
 * that and moves on by the new length, so anything it would encode at another
 * length is refused as well: floats, 64-bit arguments and overlong ones.
 * CTAP2 writes none of them here.
 */
function cborEnd(bytes: Uint8Array, at: number, items = 1, indicesOnly = false): number {
  let texts = 0;
  for (; items > 0 && at < bytes.length; items -= 1) {
    const major = bytes[at]! >> 5;
    let argument = bytes[at]! & 0x1f;
    at += 1;
    if (argument > 23) {
      if (major === 7 || argument > 26) return Infinity;
      const width = 1 << (argument - 24);
      argument = bytes.subarray(at, (at += width)).reduce((sum, byte) => sum * 256 + byte, 0);
      // Would fit in half the width; one byte below 24 the decoder refuses itself.
      if (argument < 16 ** width) return Infinity;
    }
    if (indicesOnly && (major === 1 || argument > MAX_ARRAY_INDEX)) return Infinity;
    if (major === 4) items += argument;
    if (major === 5) items += 2 * argument;
    if (major === 6) items += 1;
    if (major === 2) at += argument;
    if (major !== 3) continue;
    texts += 1;
    const text = String.fromCharCode(...bytes.subarray(at, (at += argument)));
    if (texts > MAX_KNOWN_STRINGS || !CBOR_TEXT.includes(text)) return Infinity;
  }
  return at;
}

/** Whether the first CBOR item, which is all the verifier decodes, must be kept from it. */
export function isUnsafeCbor(bytes: Uint8Array): boolean {
  return cborEnd(bytes, 0) > bytes.length;
}

/**
 * Whether authenticator data must be kept from the verifier. The RP ID hash,
 * the flags and the counter are followed, when the AT flag is set, by the
 * AAGUID, the credential ID after its 16-bit length and the public key, and
 * when the ED flag is set by the extension output. The verifier copies the
 * latter into an object: it has to be a map, and an integer key that is no
 * array index would be interned as text.
 */
export function isUnsafeAuthenticatorData(authData: Uint8Array<ArrayBuffer>): boolean {
  const flags = authData[32]!;
  let at = 37;
  if (flags & 0x40) {
    at = 55 + ((authData[53]! << 8) | authData[54]!);
    const head = isoUint8Array.toHex(authData.subarray(at, at + FIREFOX_117_EDDSA_KEY.length / 2));
    at = cborEnd(authData, at, head === FIREFOX_117_EDDSA_KEY ? 3 : 1);
    if (at > authData.length) return true;
  }
  if (!(flags & 0x80)) return false;
  return authData[at]! >> 5 !== 5 || cborEnd(authData, at, 1, true) > authData.length;
}
