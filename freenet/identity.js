// Keys and the Viso (whoiam) delegation proof, with no storage or network so tests can use them as they are.
// Format checked against freenames: delegation/src/lib.rs (connect_message) and ui/src/whoiam.ts.
const enc = new TextEncoder();
const subtle = globalThis.crypto.subtle;
export const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');
export const unhex = h => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));
const PKCS8 = '302e020100300506032b657004220420'; // wraps a raw 32-byte Ed25519 secret
const PKCS8_X25519 = '302e020100300506032b656e04220420'; // wraps a raw 32-byte X25519 secret
const b64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const isHex32 = s => typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s);

export const newSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const isSecret = s => /^[0-9a-f]{64}$/.test(s);
export const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', new Uint8Array(parts.flatMap(p => [...p]))));

export async function keysOf(secret) {
  const priv = await subtle.importKey('pkcs8', unhex(PKCS8 + secret), 'Ed25519', true, ['sign']);
  const { x } = await subtle.exportKey('jwk', priv);
  const pk = hex(b64u(x));
  return { pk, sign: async m => hex(new Uint8Array(await subtle.sign('Ed25519', priv, enc.encode(m)))) };
}

/** Deterministic X25519 encryption keypair derived from the device secret (domain-separated from Ed25519 signing). */
export async function boxKeysOf(secret) {
  const seed = await sha256(unhex(secret), enc.encode('aula-box-v1'));
  const priv = await subtle.importKey('pkcs8', unhex(PKCS8_X25519 + hex(seed)), 'X25519', true, ['deriveBits']);
  const { x } = await subtle.exportKey('jwk', priv);
  return { epk: hex(b64u(x)), priv };
}

async function wrapKeyFor(priv, pubHex, ephHex, recipientHex) {
  const pub = await subtle.importKey('raw', unhex(pubHex), 'X25519', false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: pub }, priv, 256));
  const raw = await sha256(shared, unhex(ephHex), unhex(recipientHex), enc.encode('aula-wrap-v1'));
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** Seal a JSON payload for one or more X25519 recipients (`epk` hex strings), bound to `aad`. */
export async function sealBox(recipients, payload, aad = '') {
  const targets = [...new Set(recipients.filter(isHex32).map(s => s.toLowerCase()))];
  if (!targets.length) throw new Error('No recipient encryption keys');
  const dekBytes = crypto.getRandomValues(new Uint8Array(32));
  const dek = await subtle.importKey('raw', dekBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, dek, enc.encode(JSON.stringify(payload))));
  const eph = await subtle.generateKey('X25519', true, ['deriveBits']);
  const ephHex = hex(new Uint8Array(await subtle.exportKey('raw', eph.publicKey)));
  const keys = {};
  for (const r of targets) {
    const wk = await wrapKeyFor(eph.privateKey, r, ephHex, r);
    const wiv = crypto.getRandomValues(new Uint8Array(12));
    keys[r] = { iv: hex(wiv), k: hex(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: wiv }, wk, dekBytes))) };
  }
  return { v: 1, eph: ephHex, iv: hex(iv), ct: hex(ct), keys };
}

/** Decrypt a sealed box using `boxKeys` (`boxKeysOf(secret)`), returning `null` if not addressed to us or invalid. */
export async function openBox(boxKeys, box, aad = '') {
  try {
    if (!box || box.v !== 1 || !isHex32(box.eph) || typeof box.iv !== 'string' || typeof box.ct !== 'string') return null;
    const entry = box.keys?.[boxKeys.epk];
    if (!entry || typeof entry.iv !== 'string' || typeof entry.k !== 'string') return null;
    const wk = await wrapKeyFor(boxKeys.priv, box.eph, box.eph, boxKeys.epk);
    const dekBytes = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: unhex(entry.iv) }, wk, unhex(entry.k)));
    const dek = await subtle.importKey('raw', dekBytes, 'AES-GCM', false, ['decrypt']);
    const pt = await subtle.decrypt({ name: 'AES-GCM', iv: unhex(box.iv), additionalData: enc.encode(aad) }, dek, unhex(box.ct));
    return JSON.parse(new TextDecoder().decode(pt));
  } catch { return null; }
}

/** First 8 bytes of sha256(app path): what a class binds delegations to (app_tag in the contract). */
export const appTag = async path => hex((await sha256(enc.encode(path))).slice(0, 8));

/** What Viso signs: "whoiam-connect-v1" || pk || u32le len || base || u32le len || challenge || u64le ts. */
export function connectMessage(pk, base, challenge, ts) {
  const parts = [enc.encode('whoiam-connect-v1'), pk];
  for (const f of [base, challenge]) { const b = enc.encode(f); parts.push(new Uint8Array(new Uint32Array([b.length]).buffer), b); }
  parts.push(new Uint8Array(new BigUint64Array([BigInt(ts)]).buffer));
  return Uint8Array.from(parts.flatMap(p => [...p]));
}

/** Does the persona's signature hold? (Whether it is the sign-in we asked for is checked by the caller.) */
export async function verifyProof({ pk, sig, ts, challenge, base }) {
  try {
    const key = await subtle.importKey('raw', unhex(pk), 'Ed25519', false, ['verify']);
    return await subtle.verify('Ed25519', key, unhex(sig), connectMessage(unhex(pk), base, challenge, ts));
  } catch { return false; }
}
