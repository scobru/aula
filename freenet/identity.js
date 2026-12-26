// Keys and the Viso (whoiam) delegation proof, with no storage or network so tests can use them as they are.
// Format checked against freenames: delegation/src/lib.rs (connect_message) and ui/src/whoiam.ts.
import { ml_kem768 } from './ml-kem768.js';
const enc = new TextEncoder();
const subtle = globalThis.crypto.subtle;
export const hex = u8 => [...u8].map(b => b.toString(16).padStart(2, '0')).join('');
export const unhex = h => Uint8Array.from(h.match(/../g) ?? [], b => parseInt(b, 16));
const PKCS8 = '302e020100300506032b657004220420'; // wraps a raw 32-byte Ed25519 secret
const PKCS8_X25519 = '302e020100300506032b656e04220420'; // wraps a raw 32-byte X25519 secret
const b64u = s => {
  const norm = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = norm + '='.repeat((4 - norm.length % 4) % 4);
  return Uint8Array.from(atob(padded), c => c.charCodeAt(0));
};
const toB64u = u8 => {
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const isHex32 = s => typeof s === 'string' && /^[0-9a-f]{64}$/i.test(s);
const KEM_EK_LEN = 1184;
const KEM_CT_LEN = 1088;
export const isKek = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1579}$/.test(s) && b64u(s).length === KEM_EK_LEN;

export const newSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)));
export const isSecret = s => /^[0-9a-f]{64}$/.test(s);
export const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', new Uint8Array(parts.flatMap(p => [...p]))));

export async function keysOf(secret) {
  const priv = await subtle.importKey('pkcs8', unhex(PKCS8 + secret), 'Ed25519', true, ['sign']);
  const { x } = await subtle.exportKey('jwk', priv);
  const pk = hex(b64u(x));
  return { pk, sign: async m => hex(new Uint8Array(await subtle.sign('Ed25519', priv, enc.encode(m)))) };
}

/** Deterministic hybrid X25519 + ML-KEM-768 encryption keypairs derived from the device secret (domain-separated from Ed25519 signing). */
export async function boxKeysOf(secret) {
  const sk = unhex(secret);
  const [seed, kemD, kemZ] = await Promise.all([
    sha256(sk, enc.encode('aula-box-v1')),
    sha256(sk, enc.encode('aula-box-kem-d-v2')),
    sha256(sk, enc.encode('aula-box-kem-z-v2')),
  ]);
  const priv = await subtle.importKey('pkcs8', unhex(PKCS8_X25519 + hex(seed)), 'X25519', true, ['deriveBits']);
  const { x } = await subtle.exportKey('jwk', priv);
  const kemSeed = new Uint8Array(64);
  kemSeed.set(kemD, 0);
  kemSeed.set(kemZ, 32);
  const kem = ml_kem768.keygen(kemSeed);
  return { epk: hex(b64u(x)), priv, kek: toB64u(kem.publicKey), kdk: kem.secretKey };
}

async function wrapKeyFor(priv, pubHex, ephHex, recipientHex, ssPq = null, kctBytes = null) {
  const pub = await subtle.importKey('raw', unhex(pubHex), 'X25519', false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: pub }, priv, 256));
  const raw = ssPq
    ? await sha256(shared, ssPq, unhex(ephHex), unhex(recipientHex), kctBytes, enc.encode('aula-wrap-v2'))
    : await sha256(shared, unhex(ephHex), unhex(recipientHex), enc.encode('aula-wrap-v1'));
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** Seal a JSON payload for one or more recipients (`epk` hex string for legacy v1, or `{ epk, kek }` for hybrid X25519 + ML-KEM-768 v2), bound to `aad`. */
export async function sealBox(recipients, payload, aad = '') {
  const byEpk = new Map();
  for (const r of recipients) {
    const epk = typeof r === 'string' ? r : r?.epk;
    const kek = typeof r === 'object' && r && isKek(r.kek) ? r.kek : null;
    if (!isHex32(epk)) continue;
    const id = epk.toLowerCase();
    if (!byEpk.has(id) || (kek && !byEpk.get(id))) byEpk.set(id, kek);
  }
  if (!byEpk.size) throw new Error('No recipient encryption keys');
  const dekBytes = crypto.getRandomValues(new Uint8Array(32));
  const dek = await subtle.importKey('raw', dekBytes, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, dek, enc.encode(JSON.stringify(payload))));
  const eph = await subtle.generateKey('X25519', true, ['deriveBits']);
  const ephHex = hex(new Uint8Array(await subtle.exportKey('raw', eph.publicKey)));
  const keys = {};
  let hasHybrid = false;
  for (const [r, kek] of byEpk) {
    const wiv = crypto.getRandomValues(new Uint8Array(12));
    if (kek) {
      hasHybrid = true;
      const { cipherText, sharedSecret } = ml_kem768.encapsulate(b64u(kek));
      const wk = await wrapKeyFor(eph.privateKey, r, ephHex, r, sharedSecret, cipherText);
      keys[r] = { iv: hex(wiv), k: hex(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: wiv }, wk, dekBytes))), kct: toB64u(cipherText) };
    } else {
      const wk = await wrapKeyFor(eph.privateKey, r, ephHex, r);
      keys[r] = { iv: hex(wiv), k: hex(new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: wiv }, wk, dekBytes))) };
    }
  }
  return { v: hasHybrid ? 2 : 1, eph: ephHex, iv: hex(iv), ct: hex(ct), keys };
}

/** Decrypt a v1 (X25519) or v2 (hybrid X25519 + ML-KEM-768) sealed box using `boxKeys` (`boxKeysOf(secret)`), returning `null` if not addressed to us or invalid. */
export async function openBox(boxKeys, box, aad = '') {
  try {
    if (!box || (box.v !== 1 && box.v !== 2) || !isHex32(box.eph) || typeof box.iv !== 'string' || typeof box.ct !== 'string') return null;
    const entry = box.keys?.[boxKeys.epk];
    if (!entry || typeof entry.iv !== 'string' || typeof entry.k !== 'string') return null;
    let wk;
    if (entry.kct !== undefined) {
      if (box.v !== 2 || !boxKeys.kdk || typeof entry.kct !== 'string') return null;
      const kctBytes = b64u(entry.kct);
      if (kctBytes.length !== KEM_CT_LEN) return null;
      const ssPq = ml_kem768.decapsulate(kctBytes, boxKeys.kdk);
      wk = await wrapKeyFor(boxKeys.priv, box.eph, box.eph, boxKeys.epk, ssPq, kctBytes);
    } else {
      wk = await wrapKeyFor(boxKeys.priv, box.eph, box.eph, boxKeys.epk);
    }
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
