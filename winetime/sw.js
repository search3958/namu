/* Winetime Service Worker
 *
 * Push notifications are decrypted on this device. The Worker can only send the
 * ciphertext of a message (it never holds the server key), so the notification body is
 * opened here with the AES-GCM key in IndexedDB, after the sender signature is checked.
 * The push service, Cloudflare and this Service Worker never see a plaintext message
 * leave the device: the key was placed here by the signed-in app, not fetched again.
 *
 * IndexedDB (`winetime-sw`, store `servers`):
 *   { serverId, key: ArrayBuffer (raw 32-byte AES-GCM key),
 *     members: { [uid]: { x, y } }, updatedAt }
 * The app rewrites it whenever a server key is resolved and member keys change, and
 * empties the whole database on sign-out.
 */

const DB_NAME = "winetime-sw";
const DB_VERSION = 2;
const STORE = "servers";
const TEXT_LIMIT = 100;
const AAD_PREFIX = "wt1";

/* ------------------------------------------------------------------ helpers */

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64ToBytes(value) {
  const text = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(text + "=".repeat((4 - (text.length % 4)) % 4));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Same canonical mention list as the Worker (sorted, de-duplicated, valid ids). */
function canonicalMentions(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const raw of list) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) continue;
    if (out.includes(id)) continue;
    out.push(id);
    if (out.length >= 50) break;
  }
  return out.sort();
}

/** Must stay byte-identical to WinetimeCrypto.messageAad in crypto.js. */
function messageAad(payload) {
  const base = `${AAD_PREFIX}|${payload.serverId}|${payload.channelId}|${payload.messageId}|${payload.senderId}|${payload.ts}`;
  const mentions = canonicalMentions(payload.mentions);
  return mentions.length ? `${base}|m:${mentions.join(",")}` : base;
}

/** First 100 characters on one line, so a long message still reads as a notification. */
function trimText(text, limit = TEXT_LIMIT) {
  const flat = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
  const chars = [...flat];
  if (chars.length <= limit) return flat;
  return `${chars.slice(0, limit).join("")}…`;
}

/* --------------------------------------------------------------- IndexedDB */

function openDb() {
  return new Promise((resolve, reject) => {
    const request = self.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "serverId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("indexeddb open failed"));
  });
}

async function readServerRecord(serverId) {
  if (!serverId || !self.indexedDB) return null;
  let db;
  try {
    db = await openDb();
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, "readonly");
    const request = tx.objectStore(STORE).get(String(serverId));
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
    tx.oncomplete = () => db.close();
  });
}

async function clearServerRecords() {
  if (!self.indexedDB) return;
  const db = await openDb();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).clear();
    tx.oncomplete = () => {
      db.close();
      resolve(true);
    };
    tx.onerror = () => resolve(false);
  });
}

/* ---------------------------------------------------------- decryption */

async function aesKeyFor(record) {
  if (!record || !record.key) return null;
  if (typeof CryptoKey !== "undefined" && record.key instanceof CryptoKey) return record.key;
  const raw = record.key instanceof ArrayBuffer ? new Uint8Array(record.key) : new Uint8Array(record.key || []);
  if (raw.length !== 32) return null;
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["decrypt"]);
}

/**
 * Verify the sender signature and decrypt the payload with the local server key.
 * Returns null when the key, the ciphertext or the signature does not check out; the
 * notification then shows the neutral wording instead of a possibly forged text.
 */
async function decryptPayload(payload, record) {
  if (!payload || !payload.ct || !payload.iv || !payload.sig) return null;
  const key = await aesKeyFor(record);
  if (!key) return null;
  const members = (record && record.members) || {};
  const known = members[payload.senderId];
  const pub = known && known.x && known.y ? known : payload.pub;
  if (!pub || !pub.x || !pub.y) return null;
  const aad = messageAad(payload);
  try {
    const verifyKey = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", x: String(pub.x), y: String(pub.y), ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verifyKey,
      b64ToBytes(payload.sig),
      enc.encode(`${aad}|${payload.iv}|${payload.ct}`)
    );
    if (!ok) return null;
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: b64ToBytes(payload.iv), additionalData: enc.encode(aad) },
      key,
      b64ToBytes(payload.ct)
    );
    const text = dec.decode(plain);
    return text ? { text } : null;
  } catch {
    return null;
  }
}

/* ---------------------------------------------------------- notification */

/**
 * Title and body for one push. `text` is the decrypted message when it could be opened;
 * otherwise the notification says a new message arrived without guessing at its content.
 */
function composeNotification(payload, text) {
  const channel = payload && payload.channelName ? `#${payload.channelName}` : "#チャンネル";
  const sender = (payload && (payload.senderName || payload.senderId)) || "メンバー";
  const mention = Boolean(payload && payload.isMention);
  const display = text ? trimText(text) : "";
  const title = mention ? `${sender}からメンションされました` : channel;
  let body;
  if (display) body = mention ? `${channel} — ${display}` : `${sender}: ${display}`;
  else if (mention) body = `${channel} でメンションされました。タップして開きます。`;
  else body = `${sender}から新しいメッセージ`;
  return {
    title,
    body,
    tag: payload && payload.serverId ? `${payload.serverId}:${payload.channelId}` : "winetime",
    url: payload && payload.serverId ? `./?sid=${encodeURIComponent(payload.serverId)}&cid=${encodeURIComponent(payload.channelId)}` : "./",
  };
}

const ICON = "./icon-192.png";

async function showForPayload(payload) {
  if (!payload || typeof payload !== "object") return null;
  let text = null;
  if (payload.ct) {
    try {
      const record = await readServerRecord(payload.serverId);
      const opened = await decryptPayload(payload, record);
      if (opened) text = opened.text;
    } catch {
      text = null;
    }
  }
  const view = composeNotification(payload, text);
  await self.registration.showNotification(view.title, {
    body: view.body,
    tag: view.tag,
    icon: ICON,
    badge: ICON,
    renotify: true,
    data: { url: view.url, serverId: payload.serverId, channelId: payload.channelId, messageId: payload.messageId || null },
  });
  return view;
}

/* ------------------------------------------------------------- lifecycle */

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  event.waitUntil(
    (async () => {
      if (payload) {
        await showForPayload(payload);
        return;
      }
      await self.registration.showNotification("Winetime", {
        body: "新しいメッセージがあります",
        icon: ICON,
        badge: ICON,
        data: { url: "./" },
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const url = data.url || "./";
  event.waitUntil(
    (async () => {
      let scopePath = "/";
      try {
        scopePath = new URL(self.registration.scope).pathname;
      } catch {
        scopePath = "/";
      }
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        try {
          const target = new URL(client.url);
          // Only Winetime's own windows: the site shares its origin with other pages.
          if (target.origin !== self.location.origin || !target.pathname.startsWith(scopePath)) continue;
          await client.focus();
          client.postMessage({ type: "navigate", serverId: data.serverId || null, channelId: data.channelId || null });
          return;
        } catch {
          /* try the next window */
        }
      }
      await self.clients.openWindow(url);
    })()
  );
});

/* The app asks for this when the account signs out or switches. */
self.addEventListener("message", (event) => {
  const data = event.data || {};
  if (data.type === "clear-keys") {
    event.waitUntil ? event.waitUntil(clearServerRecords()) : clearServerRecords();
  }
});

/* Exposed for the unit tests; the browser ignores it. */
self.WinetimeSW = {
  DB_NAME,
  STORE,
  messageAad,
  canonicalMentions,
  trimText,
  decryptPayload,
  composeNotification,
  readServerRecord,
  clearServerRecords,
};
