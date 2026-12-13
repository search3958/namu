/*
 * Winetime — end-to-end encryption helpers (Web Crypto API)
 *
 *  identity : ECDH P-256 key pair (server key wrapping) + ECDSA P-256 key pair (message signatures)
 *  server   : random AES-GCM 256 key, wrapped for every member with ECDH + HKDF
 *  invite   : the same server key wrapped with a key derived from a random 32-byte
 *             inviteSecret that stays in the URL fragment (#invite=<id>.<secret>)
 *  message  : AES-GCM(ciphertext, iv) + ECDSA signature over the ciphertext and its metadata
 *  reaction : same treatment as a message — the emoji is encrypted and signed, never sent in clear
 */
(function () {
  "use strict";

  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const subtle = window.crypto.subtle;
  const KEK_SALT = enc.encode("winetime-kek-v1");
  const INVITE_SALT = enc.encode("winetime-invite-v1");

  function toB64(value) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    let text = "";
    for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return btoa(text);
  }

  function fromB64(text) {
    const raw = atob(String(text));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function randomBytes(length) {
    return window.crypto.getRandomValues(new Uint8Array(length));
  }

  async function generateIdentity() {
    const ecdh = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits", "deriveKey"]);
    const ecdsa = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    return {
      v: 1,
      createdAt: Date.now(),
      ecdh: {
        pub: await subtle.exportKey("jwk", ecdh.publicKey),
        priv: await subtle.exportKey("jwk", ecdh.privateKey),
      },
      ecdsa: {
        pub: await subtle.exportKey("jwk", ecdsa.publicKey),
        priv: await subtle.exportKey("jwk", ecdsa.privateKey),
      },
    };
  }

  async function deriveKek(privateJwk, publicJwk, serverId) {
    const priv = await subtle.importKey("jwk", privateJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    const pub = await subtle.importKey("jwk", publicJwk, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = await subtle.deriveBits({ name: "ECDH", public: pub }, priv, 256);
    const base = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: KEK_SALT, info: enc.encode("server:" + serverId) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  /** Wrap a raw server key for one recipient (ECDH public key JWK). */
  async function wrapServerKey(identity, recipientPublicJwk, serverId, rawKey) {
    const kek = await deriveKek(identity.ecdh.priv, recipientPublicJwk, serverId);
    const iv = randomBytes(12);
    const wrapped = await subtle.encrypt({ name: "AES-GCM", iv }, kek, rawKey);
    return { iv: toB64(iv), data: toB64(wrapped) };
  }

  /** Unwrap the server key that a member shared with us. */
  async function unwrapServerKey(identity, senderPublicJwk, serverId, wrapped) {
    const kek = await deriveKek(identity.ecdh.priv, senderPublicJwk, serverId);
    const raw = await subtle.decrypt({ name: "AES-GCM", iv: fromB64(wrapped.iv) }, kek, fromB64(wrapped.data));
    return new Uint8Array(raw);
  }

  function toB64Url(value) {
    return toB64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function fromB64Url(text) {
    const padded = String(text).replace(/-/g, "+").replace(/_/g, "/");
    return fromB64(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  }

  /** A fresh 32-byte invite secret, ready for a URL fragment. */
  function newInviteSecret() {
    return toB64Url(randomBytes(32));
  }

  /* ------------------------------------------------------------- mentions */

  const MENTION_ID = /^[A-Za-z0-9_-]{1,64}$/;

  /**
   * Canonical mention list, identical to the Worker's normalizeMentions: valid ids,
   * de-duplicated and sorted, so the signed AAD never depends on typing order.
   */
  function normalizeMentions(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const raw of list) {
      const id = typeof raw === "string" ? raw.trim() : "";
      if (!MENTION_ID.test(id)) continue;
      if (out.includes(id)) continue;
      out.push(id);
      if (out.length >= 50) break;
    }
    return out.sort();
  }

  /** Every `@id` token in a text, canonicalised. Callers filter it to real members. */
  function extractMentions(text) {
    const found = [];
    const pattern = /@([A-Za-z0-9_-]{1,64})/g;
    let match;
    while ((match = pattern.exec(String(text || ""))) !== null) found.push(match[1]);
    return normalizeMentions(found);
  }

  /**
   * AES-GCM key for one invite link: HKDF-SHA256 over the secret bytes, bound to the server id.
   * The secret never leaves the browser, so the Worker can store the wrapped key but not open it.
   */
  async function deriveInviteKek(secret, serverId) {
    const bytes = typeof secret === "string" ? fromB64Url(secret) : secret;
    const base = await subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
    return subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: INVITE_SALT, info: enc.encode("invite:" + serverId) },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  function inviteAad(serverId) {
    return enc.encode(`wt1i|${serverId}`);
  }

  /** Wrap the raw server key for an invite link. `secret` is the base64url invite secret. */
  async function wrapServerKeyForInvite(rawKey, secret, serverId) {
    const kek = await deriveInviteKek(secret, serverId);
    const iv = randomBytes(12);
    const wrapped = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: inviteAad(serverId) }, kek, rawKey);
    return { iv: toB64(iv), data: toB64(wrapped) };
  }

  /** Unwrap the server key that an invite link carries. */
  async function unwrapServerKeyFromInvite(wrapped, secret, serverId) {
    if (!wrapped || !wrapped.iv || !wrapped.data) throw new Error("invite key missing");
    const kek = await deriveInviteKek(secret, serverId);
    const raw = await subtle.decrypt(
      { name: "AES-GCM", iv: fromB64(wrapped.iv), additionalData: inviteAad(serverId) },
      kek,
      fromB64(wrapped.data)
    );
    return new Uint8Array(raw);
  }

  function messageAad(meta) {
    const base = `wt1|${meta.sid}|${meta.cid}|${meta.id}|${meta.uid}|${meta.ts}`;
    const mentions = normalizeMentions(meta.mentions);
    return mentions.length ? `${base}|m:${mentions.join(",")}` : base;
  }

  function reactionAad(meta) {
    return `wt1r|${meta.sid}|${meta.cid}|${meta.mid}|${meta.id}|${meta.uid}|${meta.ts}`;
  }

  function signedPayload(aad, meta) {
    return `${aad}|${meta.iv}|${meta.ct}`;
  }

  async function aesKey(rawKey) {
    return subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
  }

  async function sealWith(identity, rawKey, aad, plain) {
    const key = await aesKey(rawKey);
    const iv = randomBytes(12);
    const cipher = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, enc.encode(plain));
    const sealed = { iv: toB64(iv), ct: toB64(cipher) };
    const signKey = await subtle.importKey("jwk", identity.ecdsa.priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const signature = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signKey, enc.encode(signedPayload(aad, sealed)));
    return { iv: sealed.iv, ct: sealed.ct, sig: toB64(signature) };
  }

  async function openWith(senderPublicJwk, rawKey, aad, meta) {
    let verified = false;
    try {
      const verifyKey = await subtle.importKey("jwk", senderPublicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      verified = await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifyKey, fromB64(meta.sig), enc.encode(signedPayload(aad, meta)));
    } catch (error) {
      return { ok: false, verified: false, reason: "signature" };
    }
    if (!verified) return { ok: false, verified: false, reason: "signature" };
    try {
      const key = await aesKey(rawKey);
      const plain = await subtle.decrypt({ name: "AES-GCM", iv: fromB64(meta.iv), additionalData: enc.encode(aad) }, key, fromB64(meta.ct));
      return { ok: true, verified: true, text: dec.decode(plain) };
    } catch (error) {
      return { ok: false, verified: true, reason: "decrypt" };
    }
  }

  /** Encrypt a text and sign ciphertext + metadata. */
  async function sealMessage(identity, rawKey, meta, text) {
    return sealWith(identity, rawKey, messageAad(meta), text);
  }

  /** Verify the sender signature, then decrypt. Returns { ok, text, reason }. */
  async function openMessage(senderPublicJwk, rawKey, meta) {
    return openWith(senderPublicJwk, rawKey, messageAad(meta), meta);
  }

  /** Encrypt one emoji reaction and sign it, so the emoji never reaches the server in clear. */
  async function sealReaction(identity, rawKey, meta, emoji) {
    return sealWith(identity, rawKey, reactionAad(meta), emoji);
  }

  /** Verify and decrypt a reaction. */
  async function openReaction(senderPublicJwk, rawKey, meta) {
    return openWith(senderPublicJwk, rawKey, reactionAad(meta), meta);
  }

  window.WinetimeCrypto = {
    generateIdentity,
    wrapServerKey,
    unwrapServerKey,
    newInviteSecret,
    wrapServerKeyForInvite,
    unwrapServerKeyFromInvite,
    sealMessage,
    openMessage,
    sealReaction,
    openReaction,
    messageAad,
    reactionAad,
    normalizeMentions,
    extractMentions,
    toB64,
    fromB64,
    toB64Url,
    fromB64Url,
    randomBytes,
  };
})();
