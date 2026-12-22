/*
 * Winetime client
 *   - sign in with 0F8, then talk to the Worker with its own short-lived session token
 *   - identity keys live in the 0F8 account (not localStorage)
 *   - channels: history over REST, live updates over Durable Object WebSocket
 *   - roles: admins create/delete servers and channels, invite people and manage the allow list;
 *     regular users send messages, create channels and react
 *   - invite links: an admin wraps the server key with a key derived from a random secret and
 *     puts it in the URL fragment (#invite=<id>.<secret>). The secret never reaches the Worker,
 *     so opening the link joins the server and hands over the key with zero knowledge kept.
 *   - member keys: the public keys of every member are cached per server so both directions
 *     (new member reading past messages / old members verifying the newcomer) work on their own
 *   - messages and reactions are decrypted and signature-checked in the browser only
 */
(function () {
  "use strict";

  const API_BASE = "https://winetime.takesen2278.workers.dev";
  const API_HOST = "winetime.takesen2278.workers.dev";
  const KEY_IDENTITY = "winetime.identity.v1";
  const KEY_SERVER_KEYS = "winetime.serverkeys.v1";
  const KEY_SESSION = "winetime.session.v1";
  const KEY_THEME = "winetime.theme.v1";
  const KEY_INVITE_PENDING = "winetime.invite.v1";
  const KEY_ACCOUNT = "winetime.account.v1";
  const KEY_UNREAD = "winetime.channel-unread.v1";
  const SW_DB = "winetime-sw";
  const SW_STORE = "servers";
  const HISTORY_LIMIT = 60;
  const UNREAD_MAX_OPERATIONS_PER_CHANNEL = HISTORY_LIMIT + 4;
  const UNREAD_POLL_MS = 20000;
  const UNREAD_MAX_CONCURRENCY = 3;
  const UNREAD_TAB_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const THEME_MODES = ["system", "light", "dark"];
  const QUICK_EMOJI = ["👍", "❤️", "😂", "😮", "😢", "🎉"];

  const state = {
    account: null,
    isAdmin: false,
    session: null,
    identity: null,
    servers: [],
    currentServerId: null,
    currentChannelId: null,
    serverKey: null,
    socket: null,
    socketRoom: null,
    socketRetry: 0,
    socketTimer: null,
    socketGeneration: 0,
    keyPollTimer: null,
    keyPollCount: 0,
    sharing: new Set(),
    lastMessage: null,
    channelMemory: {},
    unread: { counts: {}, markers: {} },
    unreadPollTimer: null,
    unreadPollBusy: false,
    unreadPollPending: false,
    unreadWriteTimer: null,
    unreadWriteBusy: false,
    unreadWritePending: false,
    channelSelectionToken: 0,
    busy: false,
    theme: "system",
    messageNodes: new Map(),
    pickerTarget: null,
    busyReactions: new Set(),
    snackTimer: null,
    pendingInvite: null,
    memberKeys: new Map(),
    memberKeysAt: new Map(),
    inviteBusy: false,
    members: new Map(),
    mention: { open: false, items: [], index: 0, start: -1, end: -1 },
    swRegistration: null,
    swListenerBound: false,
    pushSupported: false,
    pushSubscribed: false,
    pushBusy: false,
  };

  /* ------------------------------------------------------------- helpers */

  const $ = (id) => document.getElementById(id);

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null) continue;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key === "dataset") Object.assign(node.dataset, value);
        else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value);
      }
    }
    for (const child of [].concat(children || [])) {
      if (child === null || child === undefined) continue;
      node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
    }
    return node;
  }

  function svgIcon(path) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", path);
    svg.appendChild(p);
    return svg;
  }

  function showView(name) {
    for (const id of ["view-loading", "view-login", "view-denied", "view-app"]) {
      $(id).hidden = id !== `view-${name}`;
    }
    if (name !== "app") closeDialog();
  }

  function setStatus(id, message, kind) {
    const node = $(id);
    node.textContent = message || "";
    if (kind) node.dataset.kind = kind;
    else delete node.dataset.kind;
  }

  function fatal(message) {
    $("fatal-status").textContent = message;
    $("fatal-status").dataset.kind = "error";
    showView("loading");
  }

  function showSnackbar(message) {
    const node = $("snackbar");
    node.textContent = message;
    node.hidden = false;
    clearTimeout(state.snackTimer);
    state.snackTimer = setTimeout(() => {
      node.hidden = true;
    }, 5200);
  }

  function newId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") return window.crypto.randomUUID().replace(/-/g, "");
    const bytes = window.crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }

  function initialOf(name) {
    const text = String(name || "?").trim();
    return text ? text.slice(0, 1).toUpperCase() : "?";
  }

  const AVATAR_COLORS = ["#1565c0", "#00695c", "#4527a0", "#ad1457", "#6d4c41", "#37474f", "#c62828", "#2e7d32", "#ef6c00", "#283593"];

  function colorFor(id) {
    let hash = 0;
    const text = String(id || "");
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) % 100000;
    return AVATAR_COLORS[hash % AVATAR_COLORS.length];
  }

  function formatTime(ts) {
    const date = new Date(ts);
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    if (sameDay) return `${hh}:${mm}`;
    return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  }

  function cookieValue(name) {
    const prefix = `${encodeURIComponent(name)}=`;
    const found = document.cookie.split(";").map((v) => v.trim()).find((v) => v.startsWith(prefix));
    if (!found) return "";
    try {
      return decodeURIComponent(found.slice(prefix.length));
    } catch {
      return "";
    }
  }

  function unreadStorageKey() {
    return `${KEY_UNREAD}.${state.account && state.account.id ? state.account.id : "anonymous"}`;
  }

  function normalizeUnreadState(value) {
    const source = value && typeof value === "object" ? value : {};
    return {
      counts: source.counts && typeof source.counts === "object" ? source.counts : {},
      markers: source.markers && typeof source.markers === "object" ? source.markers : {},
      revisions: source.revisions && typeof source.revisions === "object" ? source.revisions : {},
    };
  }

  function unreadOperationPrefix() {
    return `${unreadStorageKey()}.op.`;
  }

  function readUnreadOperations() {
    const operations = [];
    if (Array.isArray(state.unreadMemoryOperations)) operations.push(...state.unreadMemoryOperations);
    try {
      const prefix = unreadOperationPrefix();
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!key || !key.startsWith(prefix)) continue;
        try {
          const operation = JSON.parse(localStorage.getItem(key) || "null");
          if (operation && operation.v === 1 && operation.channel) operations.push(operation);
        } catch {
          /* Ignore a partially written or malformed operation. */
        }
      }
    } catch {
      /* Storage may be unavailable. */
    }
    return operations;
  }

  function pruneUnreadOperations(channel) {
    try {
      if (Array.isArray(state.unreadMemoryOperations) && state.unreadMemoryOperations.some((operation) => operation.channel === channel)) return;
      const prefix = unreadOperationPrefix();
      const stored = [];
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index);
        if (!key || !key.startsWith(prefix)) continue;
        try {
          const operation = JSON.parse(localStorage.getItem(key) || "null");
          if (operation && operation.v === 1 && operation.channel === channel) stored.push({ key, operation });
        } catch {
          /* Ignore malformed entries while pruning. */
        }
      }
      if (stored.length <= UNREAD_MAX_OPERATIONS_PER_CHANNEL + 1) return;

      const operations = stored.map((entry) => entry.operation);
      const messages = new Map();
      let baseline = null;
      let readMarker = null;
      let latest = null;
      let maxSeq = 0;
      for (const operation of operations) {
        maxSeq = Math.max(maxSeq, Number(operation.seq) || 0);
        if (operation.kind === "checkpoint") {
          if (operation.baselineMarker && (!baseline || isAfterMessage(operation.baselineMarker, baseline))) baseline = messagePosition(operation.baselineMarker);
          if (operation.readMarker && (!readMarker || isAfterMessage(operation.readMarker, readMarker))) readMarker = messagePosition(operation.readMarker);
        } else {
          if (operation.baseline && operation.marker && (!baseline || isAfterMessage(operation.marker, baseline))) baseline = messagePosition(operation.marker);
          if (operation.kind === "read" && operation.marker && (!readMarker || isAfterMessage(operation.marker, readMarker))) readMarker = messagePosition(operation.marker);
        }
        if (operation.marker && (!latest || isAfterMessage(operation.marker, latest))) latest = messagePosition(operation.marker);
        for (const row of operation.rows || []) {
          if (!row || !row.id) continue;
          const normalized = { id: String(row.id), ts: Number(row.ts) || 0, uid: row.uid };
          messages.set(normalized.id, normalized);
          if (!latest || isAfterMessage(normalized, latest)) latest = messagePosition(normalized);
        }
      }

      const floor = readMarker && baseline
        ? (isAfterMessage(readMarker, baseline) ? readMarker : baseline)
        : (readMarker || baseline || { ts: 0, id: "" });
      const unreadRows = [...messages.values()].filter((row) => isAfterMessage(row, floor) && row.uid !== (state.account && state.account.id));
      const hasLegacySeed = operations.some((operation) => Object.prototype.hasOwnProperty.call(operation, "legacyCount"));
      const legacyStillUnread = !readMarker || Boolean(baseline && isAfterMessage(baseline, readMarker));
      let carriedCount = operations.reduce((maximum, operation) => {
        if (!Object.prototype.hasOwnProperty.call(operation, "legacyCount")) return maximum;
        return Math.max(maximum, Math.max(0, Number(operation.legacyCount) || 0));
      }, 0);
      if (!hasLegacySeed && legacyStillUnread) {
        try {
          const legacy = normalizeUnreadState(JSON.parse(localStorage.getItem(unreadStorageKey()) || "null"));
          carriedCount = Math.max(0, Number(legacy.counts[channel]) || 0);
        } catch {
          /* Keep the captured operation state when the legacy snapshot is unavailable. */
        }
      }
      if (!legacyStillUnread) carriedCount = 0;
      const id = `${UNREAD_TAB_ID}-checkpoint-${(state.unreadOperationCounter = (state.unreadOperationCounter || 0) + 1).toString(36)}`;
      const checkpoint = {
        v: 1,
        id,
        tab: UNREAD_TAB_ID,
        seq: maxSeq + 1,
        channel,
        kind: "checkpoint",
        rows: unreadRows,
        marker: latest || floor,
        baseline: Boolean(baseline),
        baselineMarker: baseline,
        readMarker,
        legacyCount: carriedCount,
      };
      // Publish the self-contained checkpoint before deleting only the exact keys
      // captured above. Concurrent tabs' later operations use distinct keys and survive.
      localStorage.setItem(`${prefix}${id}`, JSON.stringify(checkpoint));
      for (const entry of stored) localStorage.removeItem(entry.key);
    } catch {
      /* Storage may be unavailable; keep the original operations rather than dropping unread rows. */
    }
  }

  function operationIsAfter(a, b) {
    const as = Number(a && a.seq) || 0;
    const bs = Number(b && b.seq) || 0;
    if (as !== bs) return as > bs;
    const at = String((a && a.tab) || "");
    const bt = String((b && b.tab) || "");
    if (at !== bt) return at > bt;
    return String((a && a.id) || "") > String((b && b.id) || "");
  }

  function unreadOperationOrder(operations) {
    return [...operations].sort((a, b) => (operationIsAfter(a, b) ? 1 : operationIsAfter(b, a) ? -1 : 0));
  }

  function deriveUnreadState(operations) {
    const result = { counts: {}, markers: {}, revisions: {} };
    const byChannel = new Map();
    for (const operation of unreadOperationOrder(operations || [])) {
      if (!byChannel.has(operation.channel)) byChannel.set(operation.channel, []);
      byChannel.get(operation.channel).push(operation);
    }
    for (const [channel, channelOperations] of byChannel) {
      const messages = new Map();
      let baseline = null;
      let readMarker = null;
      let latestMarker = null;
      let legacyCount = 0;
      let latestOperation = null;
      for (const operation of channelOperations) {
        latestOperation = operation;
        for (const row of operation.rows || []) {
          if (!row || !row.id) continue;
          messages.set(String(row.id), { id: String(row.id), ts: Number(row.ts) || 0, uid: row.uid });
        }
        if (operation.kind === "checkpoint") {
          if (operation.baselineMarker && (!baseline || isAfterMessage(operation.baselineMarker, baseline))) baseline = operation.baselineMarker;
          if (operation.readMarker && (!readMarker || isAfterMessage(operation.readMarker, readMarker))) readMarker = operation.readMarker;
        } else {
          if (operation.baseline && operation.marker && (!baseline || isAfterMessage(operation.marker, baseline))) baseline = operation.marker;
          if (operation.kind === "read" && operation.marker && (!readMarker || isAfterMessage(operation.marker, readMarker))) readMarker = operation.marker;
        }
        if (operation.marker && (!latestMarker || isAfterMessage(operation.marker, latestMarker))) latestMarker = operation.marker;
        if (Object.prototype.hasOwnProperty.call(operation, "legacyCount")) legacyCount = Math.max(legacyCount, Math.max(0, Number(operation.legacyCount) || 0));
      }
      const floor = readMarker && baseline
        ? (isAfterMessage(readMarker, baseline) ? readMarker : baseline)
        : (readMarker || baseline || { ts: 0, id: "" });
      const messageCount = [...messages.values()].filter((row) => isAfterMessage(row, floor) && row.uid !== (state.account && state.account.id)).length;
      const legacyWasRead = Boolean(readMarker && (!baseline || !isAfterMessage(baseline, readMarker)));
      const count = messageCount + (legacyWasRead ? 0 : legacyCount);
      if (count) result.counts[channel] = Math.min(999, count);
      const latest = [...messages.values()].reduce((found, row) => (!found || isAfterMessage(row, found) ? row : found), latestMarker);
      if (latest) result.markers[channel] = messagePosition(latest);
      else if (baseline) result.markers[channel] = messagePosition(baseline);
      else if (readMarker) result.markers[channel] = messagePosition(readMarker);
      if (latestOperation) result.revisions[channel] = `${latestOperation.seq || 0}-${latestOperation.tab || ""}-${latestOperation.id || ""}`;
    }
    return result;
  }

  function readUnreadState() {
    const fallback = normalizeUnreadState(state.unread);
    let operations = [];
    try {
      operations = readUnreadOperations();
    } catch {
      operations = [];
    }
    let legacy = fallback;
    try {
      legacy = normalizeUnreadState(JSON.parse(localStorage.getItem(unreadStorageKey()) || "null"));
    } catch {
      /* Keep the last in-memory snapshot when storage cannot be read. */
    }
    if (!operations.length) return legacy;
    // Operations are an incremental migration layer. Keep legacy channels that have
    // never received an operation instead of replacing the whole account snapshot.
    const derived = deriveUnreadState(operations);
    const channels = new Set([...Object.keys(legacy.counts), ...Object.keys(legacy.markers), ...Object.keys(legacy.revisions)]);
    for (const channel of channels) {
      const channelOperations = operations.filter((operation) => operation.channel === channel);
      const hasBaseline = channelOperations.some((operation) => operation.baseline || operation.baselineMarker);
      const hasRead = channelOperations.some((operation) => operation.kind === "read" || operation.readMarker);
      const hasLegacySeed = channelOperations.some((operation) => Object.prototype.hasOwnProperty.call(operation, "legacyCount"));
      if (derived.revisions[channel]) {
        let baselineMarker = null;
        let readMarker = null;
        for (const operation of channelOperations) {
          const candidateBaseline = operation.kind === "checkpoint" ? operation.baselineMarker : (operation.baseline ? operation.marker : null);
          const candidateRead = operation.kind === "checkpoint" ? operation.readMarker : (operation.kind === "read" ? operation.marker : null);
          if (candidateBaseline && (!baselineMarker || isAfterMessage(candidateBaseline, baselineMarker))) baselineMarker = candidateBaseline;
          if (candidateRead && (!readMarker || isAfterMessage(candidateRead, readMarker))) readMarker = candidateRead;
        }
        const legacyStillUnread = !hasRead || Boolean(hasBaseline && baselineMarker && readMarker && isAfterMessage(baselineMarker, readMarker));
        // A legacy count without a marker has no position to compare against. Carry it
        // through initial baseline creation until a read reaches that baseline.
        if (!hasLegacySeed && legacyStillUnread && legacy.counts[channel] !== undefined) {
          derived.counts[channel] = Math.min(999, Number(derived.counts[channel] || 0) + Math.max(0, Number(legacy.counts[channel]) || 0));
        }
        continue;
      }
      if (legacy.counts[channel] !== undefined) derived.counts[channel] = legacy.counts[channel];
      if (legacy.markers[channel] !== undefined) derived.markers[channel] = legacy.markers[channel];
      if (legacy.revisions[channel] !== undefined) derived.revisions[channel] = legacy.revisions[channel];
    }
    return derived;
  }

  function revisionIsNewer(a, b) {
    return String(a || "") > String(b || "");
  }

  // Merge per channel, rather than replacing the entire account snapshot. The
  // revision is generated by the writing tab and lets a read-clear (count 0)
  // win over an older increment when tabs receive storage events out of order.
  function mergeUnreadStates(left, right) {
    const a = normalizeUnreadState(left);
    const b = normalizeUnreadState(right);
    const merged = { counts: {}, markers: {}, revisions: {} };
    const keys = new Set([...Object.keys(a.counts), ...Object.keys(a.markers), ...Object.keys(a.revisions), ...Object.keys(b.counts), ...Object.keys(b.markers), ...Object.keys(b.revisions)]);
    for (const key of keys) {
      const ar = a.revisions[key] || "";
      const br = b.revisions[key] || "";
      const source = revisionIsNewer(br, ar) ? b : a;
      const revision = revisionIsNewer(br, ar) ? br : ar;
      if (source.counts[key] !== undefined) merged.counts[key] = source.counts[key];
      if (source.markers[key] !== undefined) merged.markers[key] = source.markers[key];
      if (revision) merged.revisions[key] = revision;
    }
    return merged;
  }

  function nextUnreadRevision() {
    state.unreadRevisionCounter = (state.unreadRevisionCounter || 0) + 1;
    return `${Date.now().toString(36)}-${UNREAD_TAB_ID}-${state.unreadRevisionCounter.toString(36)}`;
  }

  function appendUnreadOperation(channel, kind, rows, marker, baseline, legacyCount = 0) {
    if (Array.isArray(state.unreadMemoryOperations) && state.unreadMemoryOperations.length) {
      const remaining = [];
      for (const pending of state.unreadMemoryOperations) {
        try {
          localStorage.setItem(`${unreadOperationPrefix()}${pending.id}`, JSON.stringify(pending));
        } catch {
          remaining.push(pending);
        }
      }
      state.unreadMemoryOperations = remaining;
    }
    const operations = readUnreadOperations();
    const maxSeq = operations.reduce((max, operation) => Math.max(max, Number(operation.seq) || 0), 0);
    const id = `${UNREAD_TAB_ID}-${(state.unreadOperationCounter = (state.unreadOperationCounter || 0) + 1).toString(36)}`;
    const operation = {
      v: 1,
      id,
      tab: UNREAD_TAB_ID,
      seq: maxSeq + 1,
      channel,
      kind,
      rows: (rows || []).filter((row) => row && row.id).map((row) => ({ id: String(row.id), ts: Number(row.ts) || 0, uid: row.uid })),
      marker: marker ? messagePosition(marker) : null,
      baseline: Boolean(baseline),
    };
    if (baseline || Number(legacyCount) > 0) operation.legacyCount = Math.max(0, Number(legacyCount) || 0);
    try {
      localStorage.setItem(`${unreadOperationPrefix()}${id}`, JSON.stringify(operation));
      pruneUnreadOperations(channel);
      return operation;
    } catch {
      // Quota/private-mode failures must not discard UI updates. Retain each operation
      // until it can be written to the same op.<id> key after storage recovers.
      if (!Array.isArray(state.unreadMemoryOperations)) state.unreadMemoryOperations = [];
      state.unreadMemoryOperations.push(operation);
      return null;
    }
  }

  async function flushUnreadState() {
    state.unreadWritePending = false;
    if (Array.isArray(state.unreadMemoryOperations) && state.unreadMemoryOperations.length) {
      const remaining = [];
      for (const pending of state.unreadMemoryOperations) {
        try {
          localStorage.setItem(`${unreadOperationPrefix()}${pending.id}`, JSON.stringify(pending));
        } catch {
          remaining.push(pending);
        }
      }
      state.unreadMemoryOperations = remaining;
    }
    const channels = new Set(readUnreadOperations().map((operation) => operation.channel));
    for (const channel of channels) pruneUnreadOperations(channel);
    state.unread = readUnreadState();
  }

  function scheduleUnreadSave() {
    state.unreadWritePending = true;
    if (state.unreadWriteTimer) return;
    state.unreadWriteTimer = setTimeout(() => {
      state.unreadWriteTimer = null;
      flushUnreadState().catch(() => {});
    }, 0);
  }

  function saveUnreadState() {
    scheduleUnreadSave();
  }

  function unreadKey(sid, cid) {
    return `${sid}:${cid}`;
  }

  function messagePosition(row) {
    const ts = Number(row && row.ts);
    return { ts: Number.isFinite(ts) ? ts : 0, id: String((row && row.id) || "") };
  }

  function isAfterMessage(row, marker) {
    const position = messagePosition(row);
    return position.ts > Number(marker && marker.ts || 0) || (position.ts === Number(marker && marker.ts || 0) && position.id > String(marker && marker.id || ""));
  }

  function latestMessage(rows) {
    return (rows || []).reduce((latest, row) => (!latest || isAfterMessage(row, messagePosition(latest)) ? row : latest), null);
  }

  function updateUnreadSnapshot(sid, cid, rows, markRead, effects = true) {
    const key = unreadKey(sid, cid);
    const latest = latestMessage(rows);
    const current = readUnreadState();
    const previous = current.markers[key];
    // Polls commonly return the same bounded history. Do not append an
    // operation when it cannot change the derived state; this keeps the
    // cross-tab log bounded during long-lived sessions.
    if (latest && previous && !isAfterMessage(latest, previous) && !markRead) {
      state.unread = current;
      return;
    }
    const sharedCount = Math.max(0, Math.min(999, Number(current.counts[key] || 0)));
    if (markRead && (!latest || (previous && !isAfterMessage(latest, previous))) && !sharedCount) {
      state.unread = current;
      return;
    }
    const deltaRows = previous ? (rows || []).filter((row) => row && isAfterMessage(row, previous)) : rows;
    const baseline = !previous && !markRead;
    const legacyCount = baseline ? Math.max(0, Number(current.counts[key] || 0)) : 0;
    appendUnreadOperation(key, markRead ? "read" : "observe", deltaRows, latest || previous || messagePosition(null), baseline, legacyCount);
    state.unread = readUnreadState();
    if (effects) {
      renderChannels();
    }
  }

  function unreadCount(sid, cid) {
    return Math.max(0, Math.min(999, Number(state.unread.counts[unreadKey(sid, cid)] || 0)));
  }

  async function mapWithConcurrency(items, limit, worker) {
    const results = new Array(items.length);
    let next = 0;
    async function consume() {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await worker(items[index]);
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => consume()));
    return results;
  }

  async function pollUnreadChannels() {
    if (state.unreadPollBusy) {
      state.unreadPollPending = true;
      return;
    }
    if (!state.session) return;
    state.unreadPollBusy = true;
    try {
      const channels = state.servers.flatMap((server) => (server.channels || []).map((channel) => ({ sid: server.id, cid: channel.id })));
      await mapWithConcurrency(channels, UNREAD_MAX_CONCURRENCY, async ({ sid, cid }) => {
        try {
          const data = await api(`/api/servers/${encodeURIComponent(sid)}/channels/${encodeURIComponent(cid)}/messages?limit=${HISTORY_LIMIT}`);
          updateUnreadSnapshot(
            sid,
            cid,
            data.messages || [],
            document.visibilityState === "visible" && sid === state.currentServerId && cid === state.currentChannelId,
            false
          );
        } catch (error) {
          console.warn("[winetime] unread refresh failed", sid, cid, error && error.message);
        }
      });
      // Avoid N synchronous localStorage writes and N sidebar layouts per poll.
      saveUnreadState();
      renderChannels();
    } finally {
      state.unreadPollBusy = false;
      if (state.unreadPollPending && document.visibilityState === "visible" && state.session) {
        state.unreadPollPending = false;
        pollUnreadChannels().catch(() => {});
      }
    }
  }

  function startUnreadPolling() {
    clearInterval(state.unreadPollTimer);
    state.unreadPollTimer = setInterval(() => pollUnreadChannels().catch(() => {}), UNREAD_POLL_MS);
    pollUnreadChannels().catch(() => {});
  }

  function applyRotated(rotated) {
    if (!rotated || !rotated.token || !rotated.signature) return;
    document.cookie = `__Host-of8_access_token=${encodeURIComponent(rotated.token)}; Max-Age=259200; Path=/; Secure; SameSite=Strict`;
    document.cookie = `__Host-of8_access_signature=${encodeURIComponent(rotated.signature)}; Max-Age=259200; Path=/; Secure; SameSite=Strict`;
  }

  /* --------------------------------------------------------- invite links */

  /** `#invite=<inviteId>.<secretBase64Url>` → { inviteId, secret } (null when absent). */
  function parseInviteFragment(hash) {
    const raw = String(hash || "").replace(/^#/, "");
    if (!raw) return null;
    const match = raw.match(/(?:^|&)invite=([^&]+)/);
    if (!match) return null;
    let value;
    try {
      value = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    const dot = value.indexOf(".");
    if (dot <= 0) return null;
    const inviteId = value.slice(0, dot);
    const secret = value.slice(dot + 1);
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(inviteId)) return null;
    if (!/^[A-Za-z0-9_-]{20,120}$/.test(secret)) return null;
    return { inviteId, secret };
  }

  /**
   * Keep the invite only for this tab until the join finishes, and take the secret out of the
   * address bar so it is not left in the history or a screenshot.
   */
  function stashPendingInvite(found) {
    if (!found) return;
    state.pendingInvite = found;
    try {
      sessionStorage.setItem(KEY_INVITE_PENDING, JSON.stringify(found));
    } catch {
      /* ignore */
    }
    try {
      const url = new URL(location.href);
      url.hash = "";
      history.replaceState(null, "", url.pathname + url.search);
    } catch {
      /* ignore */
    }
  }

  function readPendingInvite() {
    if (state.pendingInvite) return state.pendingInvite;
    try {
      const raw = sessionStorage.getItem(KEY_INVITE_PENDING);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (data && typeof data.inviteId === "string" && typeof data.secret === "string") return data;
    } catch {
      /* ignore */
    }
    return null;
  }

  function clearPendingInvite() {
    state.pendingInvite = null;
    try {
      sessionStorage.removeItem(KEY_INVITE_PENDING);
    } catch {
      /* ignore */
    }
  }

  function inviteLink(inviteId, secret) {
    const base = `${location.origin}${location.pathname}`;
    return `${base}#invite=${inviteId}.${secret}`;
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fall back below */
    }
    try {
      const area = el("textarea", { class: "copy-fallback", readonly: "readonly" });
      area.value = text;
      document.body.appendChild(area);
      area.select();
      const ok = typeof document.execCommand === "function" ? document.execCommand("copy") : false;
      area.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function pubOf(value) {
    if (!value) return null;
    try {
      return typeof value === "string" ? JSON.parse(value) : value;
    } catch {
      return null;
    }
  }

  function samePub(a, b) {
    if (!a || !b) return false;
    return String(a.x) === String(b.x) && String(a.y) === String(b.y);
  }

  /* ---------------------------------------------------------- member keys */

  function rememberMemberKeys(serverId, members) {
    if (!serverId || !members) return;
    const map = state.memberKeys.get(serverId) || new Map();
    const names = state.members.get(serverId) || new Map();
    for (const member of members) {
      if (!member || !member.id) continue;
      const previous = map.get(member.id) || {};
      const name = member.name || previous.name || member.id;
      map.set(member.id, {
        id: member.id,
        name,
        ecdhPub: pubOf(member.ecdhPub) || previous.ecdhPub || null,
        ecdsaPub: pubOf(member.ecdsaPub) || previous.ecdsaPub || null,
        hasKey: member.hasKey === undefined ? previous.hasKey : Boolean(member.hasKey),
      });
      names.set(member.id, name);
    }
    state.memberKeys.set(serverId, map);
    state.members.set(serverId, names);
    if (serverId === state.currentServerId && state.serverKey) mirrorServerKeys(serverId).catch(() => {});
  }

  function memberName(serverId, uid) {
    const names = state.members.get(serverId || state.currentServerId);
    return (names && names.get(uid)) || null;
  }

  /** Members of the open server, as { id, name }, for the @ suggestion list. */
  function currentMembers() {
    const names = state.members.get(state.currentServerId);
    if (!names) return [];
    return [...names.entries()].map(([id, name]) => ({ id, name }));
  }

  function memberKey(serverId, uid) {
    const map = state.memberKeys.get(serverId);
    return (map && map.get(uid)) || null;
  }

  /** Pull every member's public key for a server so signatures verify without asking anyone. */
  async function refreshMemberKeys(serverId) {
    if (!serverId) return [];
    try {
      const data = await api(`/api/servers/${serverId}/members`);
      const members = data.members || [];
      rememberMemberKeys(serverId, members);
      state.memberKeysAt.set(serverId, Date.now());
      return members;
    } catch (error) {
      console.error("[winetime] member key refresh failed", error);
      return [];
    }
  }

  /** Throttled background refresh when a message arrives from an unknown sender. */
  function ensureMemberKeysSoon(serverId) {
    if (!serverId) return;
    const at = state.memberKeysAt.get(serverId) || 0;
    if (Date.now() - at < 15000) return;
    state.memberKeysAt.set(serverId, Date.now());
    refreshMemberKeys(serverId).catch(() => {});
  }

  /* ------------------------------------------ notifications / service worker */

  /**
   * The Service Worker shows notifications with the message text, so it needs the same
   * server key and member public keys this page holds. They go into the worker's own
   * IndexedDB (never anywhere else), and are wiped on sign-out or an account switch.
   */
  function openSwDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("indexedDB unavailable"));
        return;
      }
      const request = window.indexedDB.open(SW_DB, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(SW_STORE)) db.createObjectStore(SW_STORE, { keyPath: "serverId" });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("indexedDB open failed"));
    });
  }

  async function mirrorServerKeys(serverId) {
    if (!serverId || !state.serverKey) return;
    const map = state.memberKeys.get(serverId);
    const members = {};
    if (map) {
      for (const [uid, entry] of map) {
        if (entry && entry.ecdsaPub && entry.ecdsaPub.x && entry.ecdsaPub.y) {
          members[uid] = { x: String(entry.ecdsaPub.x), y: String(entry.ecdsaPub.y) };
        }
      }
    }
    try {
      const db = await openSwDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(SW_STORE, "readwrite");
        tx.objectStore(SW_STORE).put({
          serverId,
          key: state.serverKey.buffer ? state.serverKey.buffer.slice(0) : state.serverKey.slice(0),
          members,
          updatedAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("indexedDB write failed"));
      });
      db.close();
    } catch (error) {
      console.warn("[winetime] notification key mirror failed", (error && error.message) || error);
    }
  }

  /** Wipe every key the Service Worker could use for notifications. */
  async function clearPushKeys() {
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.controller) {
        navigator.serviceWorker.controller.postMessage({ type: "clear-keys" });
      }
    } catch {
      /* ignore */
    }
    try {
      const db = await openSwDb();
      await new Promise((resolve) => {
        const tx = db.transaction(SW_STORE, "readwrite");
        tx.objectStore(SW_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
      db.close();
    } catch {
      /* ignore */
    }
  }

  async function ensureServiceWorker() {
    if (!("serviceWorker" in navigator)) return null;
    if (state.swRegistration) return state.swRegistration;
    try {
      state.swRegistration = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
      return state.swRegistration;
    } catch (error) {
      console.warn("[winetime] service worker registration failed", error);
      return null;
    }
  }

  function pushCapable() {
    return Boolean("serviceWorker" in navigator && "PushManager" in window && "Notification" in window);
  }

  function isIosWithoutInstall() {
    const ua = navigator.userAgent || "";
    const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const standalone =
      navigator.standalone === true || Boolean(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches);
    return ios && !standalone;
  }

  function base64UrlToBytes(value) {
    const text = String(value).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(text + "=".repeat((4 - (text.length % 4)) % 4));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  const NOTIFY_ON_PATH = "M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5S10.5 3.17 10.5 4v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2z";
  const NOTIFY_OFF_PATH =
    "M12 22c1.1 0 2-.9 2-2h-4c0 1.1.9 2 2 2zm6-6v-5c0-3.07-1.63-5.64-4.5-6.32V4c0-.83-.67-1.5-1.5-1.5S10.5 3.17 10.5 4v.68C7.64 5.36 6 7.92 6 11v5l-2 2v1h16v-1l-2-2zm-2 1H8v-6c0-2.48 1.51-4.5 4-4.5s4 2.02 4 4.5v6z";

  function updateNotifyButton() {
    const button = $("btn-notify");
    if (!button) return;
    button.hidden = !state.pushSupported;
    if (!state.pushSupported) return;
    button.setAttribute("aria-pressed", state.pushSubscribed ? "true" : "false");
    button.classList.toggle("is-on", state.pushSubscribed);
    button.title = state.pushSubscribed ? "通知: オン（タップで停止）" : "通知: オフ（タップで有効にする）";
    button.setAttribute("aria-label", button.title);
    const path = $("notify-icon") && $("notify-icon").querySelector("path");
    if (path) path.setAttribute("d", state.pushSubscribed ? NOTIFY_ON_PATH : NOTIFY_OFF_PATH);
  }

  async function syncPushState() {
    state.pushSupported = pushCapable();
    if (!state.pushSupported) {
      updateNotifyButton();
      return;
    }
    try {
      const registration =
        state.swRegistration || (navigator.serviceWorker.getRegistration ? await navigator.serviceWorker.getRegistration("./") : null);
      if (registration) state.swRegistration = registration;
      const subscription = registration && registration.pushManager ? await registration.pushManager.getSubscription() : null;
      state.pushSubscribed = Boolean(subscription);
    } catch {
      state.pushSubscribed = false;
    }
    updateNotifyButton();
  }

  async function enablePush() {
    if (isIosWithoutInstall()) {
      showSnackbar("iOS では「ホーム画面に追加」した Web アプリでのみ通知を受け取れます。Safari の共有メニューから追加してください。");
      return;
    }
    if (!pushCapable()) {
      showSnackbar("このブラウザは Web Push 通知に対応していません。");
      return;
    }
    let permission = Notification.permission;
    if (permission === "default") {
      try {
        permission = await Notification.requestPermission();
      } catch {
        permission = "denied";
      }
    }
    if (permission !== "granted") {
      showSnackbar("通知がブロックされています。ブラウザのサイト設定で通知を許可してから、もう一度お試しください。");
      return;
    }
    const registration = await ensureServiceWorker();
    if (!registration || !registration.pushManager) {
      showSnackbar("通知の準備に失敗しました。再読み込みしてもう一度お試しください。");
      return;
    }
    const keyData = await api("/api/push/vapid-public-key").catch(() => null);
    if (!keyData || !keyData.publicKey) {
      showSnackbar("サーバーの通知用公開鍵を取得できませんでした。時間をおいてお試しください。");
      return;
    }
    const existing = await registration.pushManager.getSubscription();
    const subscription =
      existing ||
      (await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToBytes(keyData.publicKey),
      }));
    const json = typeof subscription.toJSON === "function" ? subscription.toJSON() : null;
    const keys = (json && json.keys) || {};
    await api("/api/push/subscribe", {
      method: "POST",
      body: { endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
    });
    if (state.currentServerId) await mirrorServerKeys(state.currentServerId);
    state.pushSubscribed = true;
    updateNotifyButton();
    showSnackbar("この端末への通知を有効にしました。通知の本文は端末内で復号されます。");
  }

  async function disablePush() {
    const registration = await ensureServiceWorker();
    const subscription = registration && registration.pushManager ? await registration.pushManager.getSubscription() : null;
    if (subscription) {
      try {
        await api("/api/push/subscribe", { method: "DELETE", body: { endpoint: subscription.endpoint } });
      } catch (error) {
        console.warn("[winetime] push unsubscribe failed", error);
      }
      try {
        await subscription.unsubscribe();
      } catch {
        /* already gone */
      }
    }
    state.pushSubscribed = false;
    updateNotifyButton();
    showSnackbar("この端末への通知を停止しました。");
  }

  async function togglePush() {
    if (state.pushBusy) return;
    state.pushBusy = true;
    try {
      if (state.pushSubscribed) await disablePush();
      else await enablePush();
    } catch (error) {
      showSnackbar(`通知の設定に失敗しました: ${error.message || error}`);
    } finally {
      state.pushBusy = false;
    }
  }

  /** A notification tap asks the open window to show that server and channel. */
  function wireServiceWorkerMessages() {
    if (!("serviceWorker" in navigator) || state.swListenerBound) return;
    state.swListenerBound = true;
    navigator.serviceWorker.addEventListener("message", (event) => {
      const data = event.data || {};
      if (data.type !== "navigate") return;
      const server = state.servers.find((s) => s.id === data.serverId);
      if (!server) return;
      (async () => {
        if (state.currentServerId !== server.id) await selectServer(server.id);
        if (data.channelId) await selectChannel(data.channelId);
      })().catch(() => {});
    });
  }

  /* --------------------------------------------------------------- theme */

  function readTheme() {
    try {
      const saved = localStorage.getItem(KEY_THEME);
      if (THEME_MODES.includes(saved)) return saved;
    } catch {
      /* ignore */
    }
    return "system";
  }

  function systemPrefersDark() {
    try {
      return Boolean(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    } catch {
      return false;
    }
  }

  function themeIcon(mode) {
    if (mode === "dark") return "M9 2c-1.05 0-2.05.16-3 .46 4.06 1.27 7 5.06 7 9.54 0 4.48-2.94 8.27-7 9.54.95.3 1.95.46 3 .46 5.52 0 10-4.48 10-10S14.52 2 9 2z";
    if (mode === "light") return "M6.76 4.84l-1.8-1.79-1.41 1.41 1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91l-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7l1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91l1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z";
    return "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm0 18V4c4.42 0 8 3.58 8 8s-3.58 8-8 8z";
  }

  function updateThemeButton(mode) {
    const button = $("btn-theme");
    if (!button) return;
    const path = $("theme-icon") && $("theme-icon").querySelector("path");
    if (path) path.setAttribute("d", themeIcon(mode));
    const labels = { system: "端末の設定", light: "ライト", dark: "ダーク" };
    button.title = `テーマ: ${labels[mode] || mode}`;
    button.setAttribute("aria-label", `テーマを切り替える（現在: ${labels[mode] || mode}）`);
  }

  function applyTheme(mode) {
    const next = THEME_MODES.includes(mode) ? mode : "system";
    state.theme = next;
    const dark = next === "dark" || (next === "system" && systemPrefersDark());
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    document.documentElement.setAttribute("data-theme-mode", next);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", dark ? "#212121" : "#051627");
    try {
      localStorage.setItem(KEY_THEME, next);
    } catch {
      /* ignore */
    }
    updateThemeButton(next);
  }

  function cycleTheme() {
    const next = THEME_MODES[(THEME_MODES.indexOf(state.theme) + 1) % THEME_MODES.length];
    applyTheme(next);
    showSnackbar(`テーマ: ${next === "system" ? "端末の設定" : next === "light" ? "ライト" : "ダーク"}`);
  }

  function watchSystemTheme() {
    try {
      if (!window.matchMedia) return;
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const onChange = () => {
        if (state.theme === "system") applyTheme("system");
      };
      if (mq.addEventListener) mq.addEventListener("change", onChange);
      else if (mq.addListener) mq.addListener(onChange);
    } catch {
      /* ignore */
    }
  }

  /* -------------------------------------------------------------- errors */

  class ApiError extends Error {
    constructor(payload, status) {
      super((payload && payload.error && payload.error.message) || `通信に失敗しました (${status})`);
      this.code = payload && payload.error && payload.error.code;
      this.status = status;
      this.accountId = payload && payload.error && payload.error.accountId;
      this.payload = payload;
    }
  }

  /* ------------------------------------------------------------- session */

  function readSessionCache() {
    try {
      const raw = sessionStorage.getItem(KEY_SESSION);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data || !data.token || !(data.exp > Date.now())) return null;
      return data;
    } catch {
      return null;
    }
  }

  /**
   * Artichoke Account device credentials kept by client-service.js v3 (no 0F8 cookies needed).
   * The SDK reads the same localStorage entry the page's OF8Account uses.
   */
  async function readArtichokeCredentials() {
    try {
      const cfg = window.OF8Account && window.OF8Account.artichokeConfig;
      if (!cfg || !cfg.sdkUrl || !cfg.apiBase) return null;
      const mod = await import(cfg.sdkUrl);
      if (!mod || typeof mod.ArtichokeClient !== "function") return null;
      const art = new mod.ArtichokeClient({ baseUrl: cfg.apiBase, seriesId: cfg.seriesId });
      const creds = art.loadCredentials();
      if (
        creds &&
        typeof creds.id === "string" && creds.id &&
        typeof creds.token_id === "string" && creds.token_id &&
        typeof creds.decrypt_key === "string" && creds.decrypt_key &&
        Number.isFinite(creds.expires_at) && creds.expires_at > Date.now()
      ) {
        return creds;
      }
    } catch (error) {
      console.error("[winetime] Artichoke credentials unavailable", error);
    }
    return null;
  }

  async function postSession(payload) {
    const res = await fetch(`${API_BASE}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
    const data = await res.json().catch(() => null);
    if (data && data.rotated) applyRotated(data.rotated);
    if (!res.ok || !data || data.ok === false) return { error: new ApiError(data || {}, res.status), data: null };
    return { error: null, data };
  }

  async function ensureSession(force) {
    if (!force) {
      const cached = readSessionCache();
      if (cached) {
        state.session = cached.token;
        state.account = cached.account;
        state.isAdmin = Boolean(cached.isAdmin);
        return;
      }
    }
    const token = cookieValue("__Host-of8_access_token") || cookieValue("of8_access_token");
    const signature = cookieValue("__Host-of8_access_signature") || cookieValue("of8_access_signature");
    let data = null;
    let lastError = null;
    if (token && signature) {
      try {
        const result = await postSession({ token, signature });
        if (result.data) data = result.data;
        else lastError = result.error;
      } catch (error) {
        lastError = error;
      }
    }
    if (!data) {
      // client-service.js v3 can be signed in with Artichoke Account only (no 0F8 cookies).
      const creds = await readArtichokeCredentials();
      if (creds) {
        try {
          const result = await postSession({ provider: "artichoke", id: creds.id, token_id: creds.token_id, decrypt_key: creds.decrypt_key });
          if (result.data) data = result.data;
          else lastError = result.error;
        } catch (error) {
          lastError = error;
        }
      }
    }
    if (!data) {
      if (lastError) throw lastError;
      throw new ApiError({ error: { code: "no_session", message: "0F8 にログインしてください。" } }, 401);
    }

    state.session = data.session;
    state.account = data.account;
    state.isAdmin = Boolean(data.isAdmin);
    sessionStorage.setItem(
      KEY_SESSION,
      JSON.stringify({
        token: data.session,
        exp: Date.now() + Math.max(60, (data.expiresIn || 3600) - 120) * 1000,
        account: data.account,
        isAdmin: data.isAdmin,
      })
    );
  }

  async function api(path, options = {}) {
    const init = {
      method: options.method || "GET",
      headers: { Authorization: `Bearer ${state.session || ""}` },
      cache: "no-store",
    };
    if (options.body !== undefined) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(options.body);
    }
    let res = await fetch(`${API_BASE}${path}`, init);
    if (res.status === 401) {
      sessionStorage.removeItem(KEY_SESSION);
      await ensureSession(true);
      init.headers.Authorization = `Bearer ${state.session}`;
      res = await fetch(`${API_BASE}${path}`, init);
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || (data && data.ok === false)) throw new ApiError(data || {}, res.status);
    return data;
  }

  /* ------------------------------------------------------ 0F8 key storage */

  async function readIdentity() {
    const raw = await window.OF8Account.getItem(KEY_IDENTITY);
    if (!raw) return null;
    try {
      const data = JSON.parse(raw);
      if (data && data.v === 1 && data.ecdh && data.ecdsa && data.ecdh.priv && data.ecdsa.priv) return data;
    } catch {
      /* fall through */
    }
    return null;
  }

  async function ensureIdentity() {
    if (state.identity) return state.identity;
    let identity = await readIdentity();
    if (!identity) {
      identity = await window.WinetimeCrypto.generateIdentity();
      await window.OF8Account.setItem(KEY_IDENTITY, JSON.stringify(identity));
    }
    state.identity = identity;
    await api("/api/me/keys", { method: "PUT", body: { ecdhPub: identity.ecdh.pub, ecdsaPub: identity.ecdsa.pub } });
    return identity;
  }

  async function readServerKeyCache() {
    const raw = await window.OF8Account.getItem(KEY_SERVER_KEYS);
    if (!raw) return {};
    try {
      const data = JSON.parse(raw);
      if (data && data.v === 1 && data.keys) return data.keys;
    } catch {
      /* fall through */
    }
    return {};
  }

  async function saveServerKey(serverId, rawKey) {
    const keys = await readServerKeyCache();
    keys[serverId] = window.WinetimeCrypto.toB64(rawKey);
    await window.OF8Account.setItem(KEY_SERVER_KEYS, JSON.stringify({ v: 1, keys }));
  }

  async function loadServerKey(serverId) {
    if (state.serverKey) return state.serverKey;
    const cache = await readServerKeyCache();
    if (cache[serverId]) {
      state.serverKey = window.WinetimeCrypto.fromB64(cache[serverId]);
      mirrorServerKeys(serverId).catch(() => {});
      return state.serverKey;
    }
    const mine = await api(`/api/servers/${serverId}/keys/me`);
    if (!mine.wrapped) return null;
    const members = await api(`/api/servers/${serverId}/members`);
    rememberMemberKeys(serverId, members.members || []);
    const sender = (members.members || []).find((m) => m.id === mine.wrapped.by);
    const senderPub = sender && sender.ecdhPub ? sender.ecdhPub : mine.wrapped.by === state.account.id ? state.identity.ecdh.pub : null;
    if (!senderPub) return null;
    try {
      const raw = await window.WinetimeCrypto.unwrapServerKey(state.identity, senderPub, serverId, mine.wrapped);
      state.serverKey = raw;
      await saveServerKey(serverId, raw);
      await mirrorServerKeys(serverId);
      return raw;
    } catch (error) {
      console.error("[winetime] key unwrap failed", error);
      return null;
    }
  }

  /** Wrap the server key for every member that still has none (and has published a key). */
  async function shareKeysWithPendingMembers(serverId) {
    if (!state.serverKey) return 0;
    let shared = 0;
    try {
      const data = await api(`/api/servers/${serverId}/members`);
      for (const member of data.members || []) {
        if (member.hasKey || !member.ecdhPub) continue;
        if (member.id === state.account.id) continue;
        const marker = `${serverId}:${member.id}`;
        if (state.sharing.has(marker)) continue;
        state.sharing.add(marker);
        try {
          const wrapped = await window.WinetimeCrypto.wrapServerKey(state.identity, member.ecdhPub, serverId, state.serverKey);
          await api(`/api/servers/${serverId}/keys/share`, {
            method: "POST",
            body: { toUserId: member.id, iv: wrapped.iv, data: wrapped.data },
          });
          shared += 1;
        } catch (error) {
          state.sharing.delete(marker);
          console.error("[winetime] key share failed", error);
        }
      }
    } catch (error) {
      console.error("[winetime] member lookup failed", error);
    }
    return shared;
  }

  /* ------------------------------------------------------- rich text (MD) */

  /* No lookbehind here: older Safari cannot parse it and the whole script would fail. */
  const INLINE_RE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(~~[^~\n]+~~)|(\*(?![\s*])[^*\n]+?\*(?![\w*]))|(_(?![\s_])[^_\n]+?_(?![\w_]))|(https?:\/\/[^\s<>"'`]+)|(@[A-Za-z0-9_-]{1,64})/;
  const TRAILING_PUNCT = /[.,;:!?'"“”’)。、…]/;
  const CLOSERS = { ")": "(", "]": "[", "}": "{" };

  function trimUrl(raw) {
    let url = String(raw);
    while (url.length && TRAILING_PUNCT.test(url[url.length - 1])) url = url.slice(0, -1);
    for (;;) {
      const last = url[url.length - 1];
      const opener = CLOSERS[last];
      if (!opener) break;
      const opens = (url.match(new RegExp(`\\${opener}`, "g")) || []).length;
      const closes = (url.match(new RegExp(`\\${last}`, "g")) || []).length;
      if (closes <= opens) break;
      url = url.slice(0, -1);
    }
    return url;
  }

  /** Only http(s) URLs ever become links — javascript: and friends stay plain text. */
  function safeHref(raw) {
    try {
      const parsed = new URL(String(raw));
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return String(raw);
    } catch {
      /* not a URL */
    }
    return null;
  }

  function appendLink(container, raw) {
    const href = safeHref(raw);
    if (!href) {
      container.appendChild(document.createTextNode(raw));
      return;
    }
    container.appendChild(el("a", { class: "md-link", href, target: "_blank", rel: "noopener noreferrer", text: raw }));
  }

  /** Inline markdown: code, bold, italic, strike and links. Every literal is a text node. */
  function appendInline(container, text) {
    let rest = String(text);
    let guard = 0;
    while (rest && guard++ < 800) {
      const match = INLINE_RE.exec(rest);
      if (!match) {
        container.appendChild(document.createTextNode(rest));
        return;
      }
      if (match.index > 0) container.appendChild(document.createTextNode(rest.slice(0, match.index)));
      const token = match[0];
      const prev = match.index > 0 ? rest[match.index - 1] : "";
      if ((token[0] === "*" || token[0] === "_") && prev && (token[0] === "*" ? /[\w*]/ : /[\w_]/).test(prev)) {
        // a*b*c or snake_case: the marker is literal text, not emphasis
        container.appendChild(document.createTextNode(token[0]));
        rest = rest.slice(match.index + 1);
        continue;
      }
      if (token.startsWith("`")) {
        container.appendChild(el("code", { class: "md-code-inline", text: token.slice(1, -1) }));
      } else if (token.startsWith("**")) {
        container.appendChild(el("strong", { class: "md-bold", text: token.slice(2, -2) }));
      } else if (token.startsWith("~~")) {
        container.appendChild(el("del", { class: "md-strike", text: token.slice(2, -2) }));
      } else if (token.startsWith("*")) {
        container.appendChild(el("em", { class: "md-italic", text: token.slice(1, -1) }));
      } else if (token.startsWith("_")) {
        container.appendChild(el("em", { class: "md-italic", text: token.slice(1, -1) }));
      } else if (token.startsWith("@")) {
        const uid = token.slice(1);
        const name = !prev || !/[\w@]/.test(prev) ? memberName(state.currentServerId, uid) : null;
        if (name) {
          const mine = state.account && uid === state.account.id;
          container.appendChild(
            el("span", { class: `mention${mine ? " mention--me" : ""}`, title: uid, dataset: { mentionId: uid }, text: `@${name}` })
          );
        } else {
          container.appendChild(document.createTextNode(token));
        }
      } else {
        const trimmed = trimUrl(token);
        const tail = token.slice(trimmed.length);
        if (trimmed) appendLink(container, trimmed);
        if (tail) container.appendChild(document.createTextNode(tail));
      }
      rest = rest.slice(match.index + token.length);
    }
    if (rest) container.appendChild(document.createTextNode(rest));
  }

  function splitFences(text) {
    const parts = [];
    const fence = /```([A-Za-z0-9+#._-]*)[ \t]*\r?\n?([\s\S]*?)```/g;
    let last = 0;
    let match;
    while ((match = fence.exec(text))) {
      if (match.index > last) parts.push({ type: "text", value: text.slice(last, match.index) });
      parts.push({ type: "code", lang: match[1] || "", value: match[2].replace(/\n$/, "") });
      last = match.index + match[0].length;
    }
    if (last < text.length) parts.push({ type: "text", value: text.slice(last) });
    return parts;
  }

  function renderBlocks(container, text) {
    const lines = String(text).split("\n");
    let index = 0;
    let paragraph = [];
    const flush = () => {
      if (!paragraph.length) return;
      const node = el("div", { class: "md-p" });
      paragraph.forEach((line, i) => {
        if (i) node.appendChild(document.createTextNode("\n"));
        appendInline(node, line);
      });
      container.appendChild(node);
      paragraph = [];
    };
    while (index < lines.length) {
      const line = lines[index];
      if (/^>\s?/.test(line)) {
        flush();
        const quote = el("blockquote", { class: "md-quote" });
        let first = true;
        while (index < lines.length && /^>\s?/.test(lines[index])) {
          if (!first) quote.appendChild(document.createTextNode("\n"));
          appendInline(quote, lines[index].replace(/^>\s?/, ""));
          first = false;
          index += 1;
        }
        container.appendChild(quote);
        continue;
      }
      if (/^[-*•]\s+/.test(line)) {
        flush();
        const list = el("ul", { class: "md-list" });
        while (index < lines.length && /^[-*•]\s+/.test(lines[index])) {
          const item = el("li", null);
          appendInline(item, lines[index].replace(/^[-*•]\s+/, ""));
          list.appendChild(item);
          index += 1;
        }
        container.appendChild(list);
        continue;
      }
      if (/^\d+\.\s+/.test(line)) {
        flush();
        const list = el("ol", { class: "md-list md-list--ordered" });
        while (index < lines.length && /^\d+\.\s+/.test(lines[index])) {
          const item = el("li", null);
          appendInline(item, lines[index].replace(/^\d+\.\s+/, ""));
          list.appendChild(item);
          index += 1;
        }
        container.appendChild(list);
        continue;
      }
      if (line.trim() === "") {
        flush();
        index += 1;
        continue;
      }
      paragraph.push(line);
      index += 1;
    }
    flush();
  }

  /** Render a message body as DOM only — raw HTML in a message never becomes markup. */
  function renderRichText(container, text) {
    for (const part of splitFences(String(text))) {
      if (part.type === "code") {
        const block = el("pre", { class: "md-code" });
        block.appendChild(el("code", { text: part.value }));
        container.appendChild(block);
      } else {
        renderBlocks(container, part.value);
      }
    }
  }

  /* --------------------------------------------------------------- views */

  function renderAccount() {
    $("account-initial").textContent = initialOf(state.account && state.account.name);
  }

  function applyRole() {
    $("btn-create-server").hidden = !state.isAdmin;
    $("btn-invite").hidden = !state.isAdmin;
    $("btn-invite-side").hidden = !state.isAdmin;
    $("btn-more").hidden = !state.isAdmin;
    if (!state.isAdmin) closeMenu();
  }

  function renderServers() {
    const list = $("server-list");
    list.innerHTML = "";
    if (!state.servers.length) {
      list.appendChild(el("li", { class: "nav-empty", text: "サーバーがありません" }));
      return;
    }
    for (const server of state.servers) {
      const selected = server.id === state.currentServerId;
      list.appendChild(
        el("li", null, [
          el(
            "button",
            {
              class: `nav-item${selected ? " is-selected" : ""}`,
              type: "button",
              onclick: () => selectServer(server.id),
              title: server.name,
            },
            [el("span", { class: "server-badge", text: initialOf(server.name) }), el("span", { class: "nav-item__text", text: server.name })]
          ),
        ])
      );
    }
  }

  function renderChannels() {
    const list = $("channel-list");
    list.innerHTML = "";
    const server = state.servers.find((s) => s.id === state.currentServerId);
    const canCreate = Boolean(server);
    $("btn-create-channel").disabled = !canCreate;
    if (!server) {
      list.appendChild(el("li", { class: "nav-empty", text: "サーバーを選択" }));
    } else if (!server.channels.length) {
      list.appendChild(el("li", { class: "nav-empty", text: "チャンネルがありません" }));
    } else {
      for (const channel of server.channels) {
        const selected = channel.id === state.currentChannelId;
        const count = unreadCount(server.id, channel.id);
        list.appendChild(
          el("li", null, [
            el(
              "button",
              {
                class: `nav-item${selected ? " is-selected" : ""}`,
                type: "button",
                onclick: () => selectChannel(channel.id),
              },
              [
                el("span", { class: "nav-item__icon", text: "#" }),
                el("span", { class: "nav-item__text", text: channel.name }),
                count ? el("span", { class: "channel-unread", "aria-label": `未読 ${count} 件` }, [el("span", { class: "channel-unread__dot", "aria-hidden": "true" }), el("span", { class: "channel-unread__count", text: count > 99 ? "99+" : String(count) })]) : null,
              ]
            ),
          ])
        );
      }
    }
    $("appbar-server").textContent = server ? server.name : "";
  }

  function setConnectionState(text) {
    $("sidebar-footer").textContent = text;
  }

  function showKeyBanner(show, text) {
    $("key-banner").hidden = !show;
    if (text) $("key-banner-text").textContent = text;
    $("composer").hidden = show || !state.currentChannelId;
  }

  function showNoServers() {
    state.currentServerId = null;
    state.currentChannelId = null;
    renderServers();
    renderChannels();
    const inner = $("message-inner");
    inner.innerHTML = "";
    const head = el("div", { class: "messages__empty" }, [
      el("p", { text: state.isAdmin ? "サーバーがありません。「サーバーを作成」から始めてください。" : "参加しているサーバーがありません。管理者に招待を依頼してください。" }),
    ]);
    inner.appendChild(head);
    $("channel-name").textContent = "チャンネル未選択";
    $("channel-meta").textContent = "";
    $("composer").hidden = true;
    setConnectionState("サーバーなし");
  }

  /* ------------------------------------------------------------- servers */

  /**
   * Open an invite link after the 0F8 session and identity keys are ready: join the server,
   * unwrap the server key with the link secret, cache it and publish the member public keys.
   * Returns the server id that was joined, or null.
   */
  async function processPendingInvite() {
    const pending = readPendingInvite();
    if (!pending || !state.identity) return null;
    let data;
    try {
      data = await api(`/api/invites/${encodeURIComponent(pending.inviteId)}/join`, { method: "POST" });
    } catch (error) {
      if (error.status === 404 || error.status === 410 || error.code === "invite_expired" || error.code === "invite_revoked" || error.code === "invite_not_found") {
        clearPendingInvite();
        showSnackbar(error.message || "この招待リンクは使えませんでした。");
        return null;
      }
      // Keep the link for a retry (for example before the account got onto the allow list).
      console.error("[winetime] invite join failed", error);
      showSnackbar(`招待リンクで参加できませんでした: ${error.message}`);
      return null;
    }

    const sid = data.server && data.server.id;
    if (!sid || !data.wrapped) {
      clearPendingInvite();
      showSnackbar("招待リンクの中身が足りません。");
      return null;
    }

    let rawKey;
    try {
      rawKey = await window.WinetimeCrypto.unwrapServerKeyFromInvite(
        data.wrapped,
        window.WinetimeCrypto.fromB64Url(pending.secret),
        sid
      );
    } catch (error) {
      console.error("[winetime] invite unwrap failed", error);
      clearPendingInvite();
      showSnackbar("招待リンクの鍵を復号できませんでした。リンクが途中で切れていないか確認してください。");
      return null;
    }

    await saveServerKey(sid, rawKey);
    rememberMemberKeys(sid, data.members);
    // Keep a copy wrapped for ourselves, so another device of ours can restore the key too.
    try {
      const mine = await window.WinetimeCrypto.wrapServerKey(state.identity, state.identity.ecdh.pub, sid, rawKey);
      await api(`/api/servers/${sid}/members/me/key`, { method: "PUT", body: { iv: mine.iv, data: mine.data } });
    } catch (error) {
      console.error("[winetime] storing own wrapped key failed", error);
    }
    clearPendingInvite();
    showSnackbar(
      data.alreadyMember
        ? `「${data.server.name}」の暗号鍵を受け取りました。`
        : `「${data.server.name}」に参加しました。過去のメッセージも読めます。`
    );
    return sid;
  }

  async function refreshServers() {
    const data = await api("/api/servers");
    state.servers = data.servers || [];
    renderServers();
    renderChannels();
  }

  async function selectServer(serverId) {
    if (!serverId) return;
    state.currentServerId = serverId;
    state.serverKey = null;
    renderServers();
    const server = state.servers.find((s) => s.id === serverId);
    const remembered = state.channelMemory[serverId];
    const channelId = (server && (server.channels.find((c) => c.id === remembered) || server.channels[0] || {}).id) || null;
    await selectChannel(channelId, { keepServer: true });
  }

  async function selectChannel(channelId, options = {}) {
    const selectionToken = (state.channelSelectionToken || 0) + 1;
    state.channelSelectionToken = selectionToken;
    clearKeyPoll();
    closeSocket();
    closePicker();
    closeMenu();
    state.currentChannelId = channelId;
    state.messageNodes.clear();
    if (state.currentServerId) state.channelMemory[state.currentServerId] = channelId;
    renderChannels();

    const server = state.servers.find((s) => s.id === state.currentServerId);
    const channel = server && server.channels.find((c) => c.id === channelId);
    $("channel-name").textContent = channel ? channel.name : "チャンネル未選択";
    $("channel-meta").textContent = "";

    const inner = $("message-inner");
    inner.innerHTML = "";
    $("composer").hidden = true;
    state.lastMessage = null;

    if (!channel) {
      inner.appendChild(el("div", { class: "messages__empty", text: "チャンネルを選択してください。" }));
      showKeyBanner(false);
      return;
    }

    inner.appendChild(el("div", { class: "messages__empty", text: "読み込んでいます…" }));

    if (!state.serverKey) {
      state.serverKey = await loadServerKey(state.currentServerId).catch(() => null);
    }
    if (!state.serverKey) {
      showKeyBanner(true, "暗号鍵の共有を待っています。招待者が Winetime を開くと自動で共有されます。");
      inner.innerHTML = "";
      inner.appendChild(el("div", { class: "messages__empty", text: "このサーバーの暗号鍵はまだ共有されていません。" }));
      startKeyPoll();
      return;
    }

    showKeyBanner(false);
    // Members' public keys first, so history verifies against the member list from the start.
    const freshAt = state.memberKeysAt.get(state.currentServerId) || 0;
    if (Date.now() - freshAt > 25000) await refreshMemberKeys(state.currentServerId);
    await mirrorServerKeys(state.currentServerId);
    await shareKeysWithPendingMembers(state.currentServerId);
    await loadHistory(selectionToken);
    if (selectionToken !== state.channelSelectionToken || !state.currentServerId || state.currentChannelId !== channelId) return;
    connectSocket();
  }

  async function loadHistory(selectionToken = state.channelSelectionToken) {
    const sid = state.currentServerId;
    const cid = state.currentChannelId;
    const data = await api(`/api/servers/${sid}/channels/${cid}/messages?limit=${HISTORY_LIMIT}`);
    if (selectionToken !== state.channelSelectionToken || sid !== state.currentServerId || cid !== state.currentChannelId) return;
    const rows = data.messages || [];
    updateUnreadSnapshot(sid, cid, rows, document.visibilityState === "visible" && sid === state.currentServerId && cid === state.currentChannelId);
    const inner = $("message-inner");
    inner.innerHTML = "";
    state.messageNodes.clear();
    if (!rows.length) {
      inner.appendChild(el("div", { class: "messages__empty", text: "まだメッセージはありません。最初の1通を送ってみましょう。" }));
      return;
    }
    let previous = null;
    for (const row of rows) {
      const view = await toMessageView(row);
      if (selectionToken !== state.channelSelectionToken || sid !== state.currentServerId || cid !== state.currentChannelId) return;
      inner.appendChild(renderMessageNode(view, previous));
      previous = view;
    }
    scrollToBottom();
  }

  async function decryptReactionRow(row) {
    if (!state.serverKey || !row) return null;
    let pub = null;
    try {
      pub = typeof row.pub === "string" ? JSON.parse(row.pub) : row.pub;
    } catch {
      pub = null;
    }
    if (!pub) return null;
    const meta = {
      sid: row.sid || state.currentServerId,
      cid: row.cid || state.currentChannelId,
      mid: row.mid,
      id: row.id,
      uid: row.uid,
      ts: row.ts,
      iv: row.iv,
      ct: row.ct,
      sig: row.sig,
    };
    try {
      const opened = await window.WinetimeCrypto.openReaction(pub, state.serverKey, meta);
      if (!opened.ok || !opened.text) return null;
      return { id: row.id, uid: row.uid, emoji: opened.text, mine: row.uid === (state.account && state.account.id) };
    } catch {
      return null;
    }
  }

  async function decryptReactions(rows) {
    const out = [];
    for (const row of rows || []) {
      const reaction = await decryptReactionRow(row);
      if (reaction) out.push(reaction);
    }
    return out;
  }

  async function toMessageView(row) {
    const mentions = Array.isArray(row.mentions) ? row.mentions : [];
    const meta = { sid: state.currentServerId, cid: state.currentChannelId, id: row.id, uid: row.uid, ts: row.ts, iv: row.iv, ct: row.ct, sig: row.sig, mentions };
    const pub = pubOf(row.pub);
    const view = { id: row.id, uid: row.uid, name: row.name || row.uid, ts: row.ts, text: "", verified: false, error: "", reactions: [], mentions };
    // The member list is the authority for who may sign as this uid.
    const known = memberKey(state.currentServerId, row.uid);
    let trusted = known && known.ecdsaPub ? known.ecdsaPub : null;
    if (!trusted && !known) ensureMemberKeysSoon(state.currentServerId);
    return hydrateMessage(view, meta, pub, row, trusted);
  }

  async function hydrateMessage(view, meta, pub, row, trusted) {
    const reactionsPromise = decryptReactions(row && row.reactions);
    if (!state.serverKey) {
      view.error = "鍵がないため復号できません。";
      view.reactions = await reactionsPromise;
      return view;
    }
    if (!pub) {
      view.error = "送信者の公開鍵がありません。";
      view.reactions = await reactionsPromise;
      return view;
    }
    if (trusted && !samePub(pub, trusted)) {
      view.error = "送信者の公開鍵がメンバー記録と一致しません。";
      view.reactions = await reactionsPromise;
      return view;
    }
    if (trusted) view.name = (memberKey(state.currentServerId, view.uid) || {}).name || view.name;
    try {
      const opened = await window.WinetimeCrypto.openMessage(pub, state.serverKey, meta);
      if (opened.ok) {
        view.text = opened.text;
        view.verified = true;
      } else {
        view.error = opened.reason === "signature" ? "署名の検証に失敗しました。" : "復号できませんでした。";
        view.verified = false;
      }
    } catch (error) {
      view.error = "復号できませんでした。";
    }
    view.reactions = await reactionsPromise;
    return view;
  }

  function renderMessageNode(view, previous) {
    const grouped = Boolean(previous && previous.uid === view.uid && Math.abs(view.ts - previous.ts) < 5 * 60 * 1000);
    const mentionsMe = Boolean(state.account && Array.isArray(view.mentions) && view.mentions.includes(state.account.id));
    const avatar = grouped
      ? el("div", { class: "avatar avatar--placeholder" })
      : el("div", { class: "avatar", style: `background:${colorFor(view.uid)}`, text: initialOf(view.name) });

    const body = el("div", { class: "message__body" });
    if (!grouped) {
      const head = el("div", { class: "message__head" }, [
        el("span", { class: "message__name", text: view.name }),
        el("time", { class: "message__time", text: formatTime(view.ts) }),
        mentionsMe ? el("span", { class: "message__mention-flag", text: "あなた宛" }) : null,
        view.verified
          ? el("span", { class: "message__verified", title: "電子署名を検証済み" }, [svgIcon("M12 1 3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm-1.2 15.4L7 12.6l1.4-1.4 2.4 2.4 5.2-5.2 1.4 1.4-6.6 6.6z")])
          : view.error
          ? el("span", { class: "message__time message__time--error", text: "未検証" })
          : null,
      ]);
      body.appendChild(head);
    }

    const textNode = el("div", { class: `message__text${view.error ? " message__text--error" : ""}` });
    if (view.error) textNode.textContent = view.error;
    else renderRichText(textNode, view.text);
    body.appendChild(textNode);

    const reactions = el("div", { class: "message__reactions" });
    body.appendChild(reactions);

    const trigger = el("button", { class: "reaction-trigger", type: "button", title: "リアクションを付ける", "aria-label": "リアクションを付ける" }, [
      svgIcon("M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6z"),
    ]);

    const node = el("div", { class: `message${grouped ? " message--grouped" : ""}${mentionsMe ? " message--mention" : ""}`, dataset: { messageId: view.id } }, [
      avatar,
      body,
      el("div", { class: "message__actions" }, [trigger]),
    ]);
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      openPicker(trigger, view, node);
    });

    state.messageNodes.set(view.id, { view, node });
    paintReactions(node, view);
    return node;
  }

  /* ----------------------------------------------------------- reactions */

  function reactionGroups(view) {
    const groups = new Map();
    for (const reaction of view.reactions || []) {
      if (!reaction.emoji) continue;
      const group = groups.get(reaction.emoji) || { emoji: reaction.emoji, count: 0, mine: false, mineId: null };
      group.count += 1;
      if (reaction.mine) {
        group.mine = true;
        group.mineId = reaction.id;
      }
      groups.set(reaction.emoji, group);
    }
    return [...groups.values()];
  }

  function paintReactions(node, view) {
    const bar = node.querySelector(".message__reactions");
    if (!bar) return;
    bar.innerHTML = "";
    const groups = reactionGroups(view);
    bar.hidden = !groups.length;
    for (const group of groups) {
      const chip = el("button", {
        class: `reaction-chip${group.mine ? " is-mine" : ""}`,
        type: "button",
        title: group.mine ? "自分のリアクションを取り消す" : "リアクションを付ける",
      });
      chip.appendChild(el("span", { class: "reaction-chip__emoji", text: group.emoji }));
      chip.appendChild(el("span", { class: "reaction-chip__count", text: String(group.count) }));
      chip.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleReaction(view, group.emoji, node);
      });
      bar.appendChild(chip);
    }
  }

  async function toggleReaction(view, emoji, node) {
    const key = `${view.id}:${emoji}`;
    if (state.busyReactions.has(key)) return;
    if (!state.serverKey) {
      showSnackbar("暗号鍵がないためリアクションできません。");
      return;
    }
    state.busyReactions.add(key);
    try {
      const mine = (view.reactions || []).find((r) => r.mine && r.emoji === emoji);
      if (mine) {
        await api(`/api/servers/${state.currentServerId}/channels/${state.currentChannelId}/messages/${view.id}/reactions/${mine.id}`, { method: "DELETE" });
        view.reactions = view.reactions.filter((r) => r.id !== mine.id);
        paintReactions(node, view);
        return;
      }
      const id = newId();
      const ts = Date.now();
      const meta = { sid: state.currentServerId, cid: state.currentChannelId, mid: view.id, id, uid: state.account.id, ts };
      const sealed = await window.WinetimeCrypto.sealReaction(state.identity, state.serverKey, meta, emoji);
      await api(`/api/servers/${state.currentServerId}/channels/${state.currentChannelId}/messages/${view.id}/reactions`, {
        method: "POST",
        body: { id, ts, iv: sealed.iv, ct: sealed.ct, sig: sealed.sig, pub: state.identity.ecdsa.pub },
      });
      if (!view.reactions.some((r) => r.id === id)) {
        view.reactions.push({ id, uid: state.account.id, emoji, mine: true });
      }
      paintReactions(node, view);
    } catch (error) {
      showSnackbar(`リアクションできませんでした: ${error.message}`);
    } finally {
      state.busyReactions.delete(key);
    }
  }

  /* ----------------------------------------------------------- picker/menu */

  function openPicker(anchor, view, node) {
    const picker = $("emoji-picker");
    state.pickerTarget = { view, node };
    picker.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const width = 232;
    const left = Math.max(8, Math.min(rect.right - width, (window.innerWidth || 1024) - width - 8));
    const top = Math.min((rect.bottom || 0) + 6, ((window.innerHeight || 768) - 210));
    picker.style.left = `${Math.round(left)}px`;
    picker.style.top = `${Math.round(Math.max(8, top))}px`;
    const grid = $("emoji-grid");
    grid.innerHTML = "";
    const mineEmoji = new Set((view.reactions || []).filter((r) => r.mine).map((r) => r.emoji));
    for (const emoji of QUICK_EMOJI) {
      const button = el("button", {
        class: `picker__emoji${mineEmoji.has(emoji) ? " is-mine" : ""}`,
        type: "button",
        text: emoji,
        "aria-label": `リアクション ${emoji}`,
      });
      button.addEventListener("click", () => {
        closePicker();
        toggleReaction(view, emoji, node);
      });
      grid.appendChild(button);
    }
  }

  function closePicker() {
    const picker = $("emoji-picker");
    if (picker) picker.hidden = true;
    state.pickerTarget = null;
  }

  function openMenu(anchor, items) {
    const menu = $("app-menu");
    menu.innerHTML = "";
    for (const item of items) {
      const button = el("button", { class: `menu__item${item.danger ? " menu__item--danger" : ""}`, type: "button", role: "menuitem", text: item.label });
      button.addEventListener("click", () => {
        closeMenu();
        item.onClick();
      });
      menu.appendChild(button);
    }
    menu.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const width = 200;
    const left = Math.max(8, Math.min(rect.right - width, (window.innerWidth || 1024) - width - 8));
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round((rect.bottom || 0) + 4)}px`;
  }

  function closeMenu() {
    const menu = $("app-menu");
    if (menu) menu.hidden = true;
  }

  function scrollToBottom() {
    const list = $("message-list");
    list.scrollTop = list.scrollHeight;
  }

  /* --------------------------------------------------------- key waiting */

  function startKeyPoll() {
    clearKeyPoll();
    state.keyPollCount = 0;
    state.keyPollTimer = setInterval(async () => {
      state.keyPollCount += 1;
      if (state.keyPollCount > 15) {
        clearKeyPoll();
        return;
      }
      const key = await loadServerKey(state.currentServerId).catch(() => null);
      if (key) {
        clearKeyPoll();
        await selectChannel(state.currentChannelId);
      }
    }, 8000);
  }

  function clearKeyPoll() {
    if (state.keyPollTimer) clearInterval(state.keyPollTimer);
    state.keyPollTimer = null;
  }

  /* -------------------------------------------------------------- socket */

  function connectSocket() {
    const sid = state.currentServerId;
    const cid = state.currentChannelId;
    if (!sid || !cid || !state.serverKey) return;
    closeSocket();
    const generation = ++state.socketGeneration;
    setConnectionState("接続中…");
    api(`/api/servers/${sid}/channels/${cid}/ticket`, { method: "POST" })
      .then((data) => {
        if (generation !== state.socketGeneration || state.currentServerId !== sid || state.currentChannelId !== cid) return;
        const url = `wss://${API_HOST}/api/ws?sid=${encodeURIComponent(sid)}&cid=${encodeURIComponent(cid)}&ticket=${encodeURIComponent(data.ticket)}`;
        const ws = new WebSocket(url);
        state.socket = ws;
        state.socketRoom = `${sid}:${cid}`;
        ws.onopen = () => {
          state.socketRetry = 0;
          setConnectionState("接続済み（リアルタイム）");
        };
        ws.onmessage = (event) => {
          handleSocketData(event.data, sid, cid, generation);
        };
        ws.onclose = () => {
          if (state.socket === ws) {
            state.socket = null;
            setConnectionState("切断されました（再接続します）");
            scheduleReconnect(sid, cid);
          }
        };
        ws.onerror = () => {
          /* onclose follows */
        };
      })
      .catch((error) => {
        console.error("[winetime] ticket failed", error);
        if (error && error.status === 404) {
          onChannelDeleted({ cid, sid, name: "" });
          return;
        }
        setConnectionState("接続できませんでした");
        scheduleReconnect(sid, cid);
      });
  }

  function scheduleReconnect(sid, cid) {
    clearTimeout(state.socketTimer);
    state.socketRetry += 1;
    const delay = Math.min(20000, 1500 * Math.pow(1.7, state.socketRetry));
    state.socketTimer = setTimeout(() => {
      if (state.currentServerId === sid && state.currentChannelId === cid) connectSocket();
    }, delay);
  }

  function closeSocket() {
    clearTimeout(state.socketTimer);
    state.socketTimer = null;
    state.socketGeneration += 1;
    if (state.socket) {
      try {
        state.socket.onclose = null;
        state.socket.close();
      } catch {
        /* ignore */
      }
      state.socket = null;
    }
  }

  async function handleSocketData(raw, sid, cid, generation = state.socketGeneration) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!data || typeof data.type !== "string") return;
    if (generation !== state.socketGeneration || `${sid}:${cid}` !== state.socketRoom) return;

    if (data.type === "message" && data.message) {
      const selectionToken = state.channelSelectionToken;
      const sidForMessage = state.currentServerId;
      updateUnreadSnapshot(sid, cid, [data.message], document.visibilityState === "visible" && sid === state.currentServerId && cid === state.currentChannelId, false);
      // An unknown sender may have just joined: fetch their key before verifying.
      if (!memberKey(sidForMessage, data.message.uid)) await refreshMemberKeys(sidForMessage);
      if (selectionToken !== state.channelSelectionToken || sid !== state.currentServerId || cid !== state.currentChannelId) return;
      const view = await toMessageView(data.message);
      if (generation !== state.socketGeneration || selectionToken !== state.channelSelectionToken || sid !== state.currentServerId || cid !== state.currentChannelId) return;
      const inner = $("message-inner");
      const empty = inner.querySelector(".messages__empty");
      if (empty) inner.innerHTML = "";
      const node = renderMessageNode(view, state.lastMessage);
      inner.appendChild(node);
      state.lastMessage = view;
      scrollToBottom();
      return;
    }

    if (data.type === "member-joined" && data.member) {
      const member = data.member;
      rememberMemberKeys(data.sid || state.currentServerId, [member]);
      const mine = state.account && member.id === state.account.id;
      if (!mine) {
        showSnackbar(`新しいメンバーが参加しました: ${member.name || member.id}`);
        // The newcomer may still be waiting for the server key (invited by ID, not by link).
        if (!member.hasKey) shareKeysWithPendingMembers(data.sid || state.currentServerId).catch(() => {});
      }
      return;
    }

    if (data.type === "reaction" && data.reaction) {
      const entry = state.messageNodes.get(data.reaction.mid);
      if (!entry) return;
      const reaction = await decryptReactionRow(data.reaction);
      if (generation !== state.socketGeneration || `${sid}:${cid}` !== state.socketRoom || sid !== state.currentServerId || cid !== state.currentChannelId) return;
      if (!reaction) return;
      if (entry.view.reactions.some((r) => r.id === reaction.id)) return;
      entry.view.reactions.push(reaction);
      paintReactions(entry.node, entry.view);
      return;
    }

    if (data.type === "reaction-remove" && data.reaction) {
      const entry = state.messageNodes.get(data.reaction.mid);
      if (!entry) return;
      const before = entry.view.reactions.length;
      entry.view.reactions = entry.view.reactions.filter((r) => r.id !== data.reaction.id);
      if (entry.view.reactions.length !== before) paintReactions(entry.node, entry.view);
      return;
    }

    if (data.type === "channel-deleted") {
      onChannelDeleted(data);
      return;
    }

    if (data.type === "server-deleted") {
      onServerDeleted(data);
    }
  }

  async function onChannelDeleted(data) {
    closeSocket();
    state.currentChannelId = null;
    showSnackbar(data && data.name ? `チャンネル「${data.name}」が削除されました。` : "チャンネルが削除されました。");
    try {
      await refreshServers();
    } catch (error) {
      console.error("[winetime] refresh after channel delete failed", error);
      return;
    }
    const server = state.servers.find((s) => s.id === state.currentServerId);
    if (!server) {
      await onServerGone();
      return;
    }
    const next = server.channels[0];
    if (next) await selectChannel(next.id);
    else await selectChannel(null);
  }

  async function onServerDeleted(data) {
    closeSocket();
    showSnackbar(data && data.name ? `サーバー「${data.name}」が削除されました。` : "サーバーが削除されました。");
    try {
      await refreshServers();
    } catch (error) {
      console.error("[winetime] refresh after server delete failed", error);
      return;
    }
    await onServerGone();
  }

  async function onServerGone() {
    if (!state.servers.length) {
      showNoServers();
      return;
    }
    if (!state.servers.some((s) => s.id === state.currentServerId)) {
      await selectServer(state.servers[0].id);
    }
  }

  /* ------------------------------------------------------------- dialogs */

  function openDialog(options) {
    $("dialog-title").textContent = options.title;
    const body = $("dialog-body");
    body.innerHTML = "";
    if (options.build) options.build(body);
    const actions = $("dialog-actions");
    actions.innerHTML = "";
    for (const action of options.actions || []) {
      const classes = action.primary
        ? `contained-button${action.danger ? " contained-button--danger" : ""}`
        : `flat-button${action.danger ? " flat-button--danger" : ""}`;
      const button = el("button", { type: "button", class: classes, text: action.label });
      button.addEventListener("click", () => {
        Promise.resolve(action.onClick ? action.onClick({ close: closeDialog, button }) : closeDialog()).catch((error) => {
          showSnackbar(error.message || String(error));
        });
      });
      actions.appendChild(button);
    }
    $("dialog-scrim").hidden = false;
    const field = body.querySelector("input, textarea");
    if (field) {
      field.focus();
      field.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          const primary = actions.querySelector(".contained-button");
          if (primary) primary.click();
        }
      });
    }
  }

  function closeDialog() {
    $("dialog-scrim").hidden = true;
    $("dialog-body").innerHTML = "";
  }

  function textField(label, placeholder, id) {
    const input = el("input", { class: "field__input", type: "text", placeholder: placeholder || "", id: id || "" });
    const wrap = el("label", { class: "field" }, [el("span", { class: "field__label", text: label }), input]);
    return { wrap, input };
  }

  function currentServer() {
    return state.servers.find((s) => s.id === state.currentServerId) || null;
  }

  function currentChannel() {
    const server = currentServer();
    return (server && server.channels.find((c) => c.id === state.currentChannelId)) || null;
  }

  /* ------------------------------------------------------------ dialogs  */

  function dialogCreateServer() {
    if (!state.isAdmin) return;
    const field = textField("サーバー名", "例: プロジェクトA");
    openDialog({
      title: "サーバーを作成",
      build: (body) => {
        body.appendChild(el("p", { text: "サーバーを作ると、ランダムな AES-GCM 鍵を作り、あなたの ECDH 公開鍵で包んで保存します。" }));
        body.appendChild(field.wrap);
      },
      actions: [
        { label: "キャンセル" },
        {
          label: "作成",
          primary: true,
          onClick: async ({ close }) => {
            const name = field.input.value.trim();
            if (!name) {
              showSnackbar("サーバー名を入力してください。");
              return;
            }
            const serverId = newId();
            const rawKey = window.WinetimeCrypto.randomBytes(32);
            const wrapped = await window.WinetimeCrypto.wrapServerKey(state.identity, state.identity.ecdh.pub, serverId, rawKey);
            await api("/api/servers", { method: "POST", body: { id: serverId, name, iv: wrapped.iv, data: wrapped.data } });
            await saveServerKey(serverId, rawKey);
            close();
            await refreshServers();
            await selectServer(serverId);
          },
        },
      ],
    });
  }

  function dialogCreateChannel() {
    if (!state.currentServerId) return;
    const field = textField("チャンネル名", "例: general");
    openDialog({
      title: "チャンネルを作成",
      build: (body) => body.appendChild(field.wrap),
      actions: [
        { label: "キャンセル" },
        {
          label: "作成",
          primary: true,
          onClick: async ({ close }) => {
            const name = field.input.value.trim();
            if (!name) return;
            const data = await api(`/api/servers/${state.currentServerId}/channels`, { method: "POST", body: { name } });
            close();
            await refreshServers();
            await selectChannel(data.channel.id);
          },
        },
      ],
    });
  }

  function dialogDeleteChannel() {
    const channel = currentChannel();
    if (!channel || !state.isAdmin) return;
    openDialog({
      title: "チャンネルを削除",
      build: (body) => {
        body.appendChild(el("p", { text: `「#${channel.name}」と、その中のメッセージ・リアクションをすべて削除します。元に戻せません。` }));
        body.appendChild(el("p", { text: "開いているメンバーの画面にもすぐに反映されます。" }));
      },
      actions: [
        { label: "キャンセル" },
        {
          label: "削除",
          primary: true,
          danger: true,
          onClick: async ({ close }) => {
            await api(`/api/servers/${state.currentServerId}/channels/${channel.id}`, { method: "DELETE" });
            close();
            await onChannelDeleted({ sid: state.currentServerId, cid: channel.id, name: channel.name });
          },
        },
      ],
    });
  }

  function dialogDeleteServer() {
    const server = currentServer();
    if (!server || !state.isAdmin) return;
    openDialog({
      title: "サーバーを削除",
      build: (body) => {
        body.appendChild(el("p", { text: `「${server.name}」と、その中のチャンネル・メッセージ・リアクション・メンバー・暗号鍵をすべて削除します。元に戻せません。` }));
        body.appendChild(el("p", { text: "開いているメンバーの画面にもすぐに反映されます。" }));
      },
      actions: [
        { label: "キャンセル" },
        {
          label: "削除",
          primary: true,
          danger: true,
          onClick: async ({ close }) => {
            await api(`/api/servers/${server.id}`, { method: "DELETE" });
            close();
            await onServerDeleted({ sid: server.id, name: server.name });
          },
        },
      ],
    });
  }

  function expiryText(ts) {
    if (!ts) return "無期限";
    const date = new Date(Number(ts));
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())} まで`;
  }

  function dialogInvite() {
    if (!state.currentServerId || !state.isAdmin) return;
    const sid = state.currentServerId;
    const status = el("p", { class: "status-line" });
    const linkBox = el("div", { class: "invite-link" });
    linkBox.hidden = true;
    const list = el("ul", { class: "dialog__list" });
    const idField = textField("0F8 アカウントID", "例: sentaro");
    const idStatus = el("p", { class: "status-line" });

    const expiry = el("select", { class: "field__select", id: "invite-expiry", "aria-label": "共有リンクの有効期限" });
    for (const option of [
      { value: "86400000", label: "24時間" },
      { value: "604800000", label: "7日間" },
      { value: "2592000000", label: "30日間" },
      { value: "", label: "無期限" },
    ]) {
      expiry.appendChild(el("option", { value: option.value, text: option.label }));
    }

    const createButton = el("button", { class: "contained-button", type: "button", text: "共有リンクを発行" });
    const copyRow = (link, invite) => {
      linkBox.innerHTML = "";
      const input = el("input", { class: "field__input invite-link__input", type: "text", readonly: "readonly", "aria-label": "共有リンク" });
      input.value = link;
      const copyButton = el("button", { class: "contained-button", type: "button", text: "コピー" });
      copyButton.addEventListener("click", async () => {
        const ok = await copyText(input.value);
        if (ok) {
          copyButton.textContent = "コピーしました";
          status.textContent = "共有リンクをコピーしました。相手に送ってください。";
          status.dataset.kind = "success";
          setTimeout(() => {
            copyButton.textContent = "コピー";
          }, 2400);
        } else {
          input.focus();
          input.select();
          showSnackbar("選択されたリンクをコピーしてください。");
        }
      });
      linkBox.appendChild(el("div", { class: "invite-link__label", text: "このリンクを共有します（この画面を閉じると再表示できません）" }));
      linkBox.appendChild(el("div", { class: "invite-link__row" }, [input, copyButton]));
      linkBox.appendChild(el("div", { class: "invite-link__meta", text: `有効期限: ${expiryText(invite && invite.expiresAt)}` }));
      linkBox.hidden = false;
    };

    const loadInvites = async () => {
      try {
        const data = await api(`/api/servers/${sid}/invites`);
        list.innerHTML = "";
        const invites = data.invites || [];
        if (!invites.length) {
          list.appendChild(el("li", { class: "dialog__row", text: "有効なリンクはありません。" }));
          return;
        }
        for (const invite of invites) {
          const row = el("li", { class: "dialog__row" }, [
            el("div", { class: "dialog__row-main" }, [
              el("div", { class: "dialog__row-name", text: `共有リンク ${invite.id.slice(0, 6)}…` }),
              el("div", { class: "dialog__row-sub", text: `有効期限: ${expiryText(invite.expiresAt)} ・ 参加 ${invite.uses || 0}回` }),
            ]),
          ]);
          row.appendChild(
            el("button", {
              class: "flat-button flat-button--danger",
              type: "button",
              text: "無効化",
              onclick: async () => {
                try {
                  await api(`/api/servers/${sid}/invites/${invite.id}`, { method: "DELETE" });
                  row.remove();
                  status.textContent = "共有リンクを無効化しました。";
                  status.dataset.kind = "success";
                } catch (error) {
                  status.textContent = error.message;
                  status.dataset.kind = "error";
                }
              },
            })
          );
          list.appendChild(row);
        }
      } catch (error) {
        list.innerHTML = "";
        list.appendChild(el("li", { class: "dialog__row", text: "有効なリンクを読み込めませんでした。" }));
      }
    };

    createButton.addEventListener("click", async () => {
      if (state.inviteBusy) return;
      state.inviteBusy = true;
      createButton.disabled = true;
      status.textContent = "共有リンクを発行しています…";
      delete status.dataset.kind;
      try {
        const key = state.serverKey || (await loadServerKey(sid));
        if (!key) {
          status.textContent = "このサーバーの暗号鍵が手元にないため、リンクを作れません。一度チャンネルを開いて鍵を読み込んでください。";
          status.dataset.kind = "error";
          return;
        }
        const secret = window.WinetimeCrypto.newInviteSecret();
        const wrapped = await window.WinetimeCrypto.wrapServerKeyForInvite(key, secret, sid);
        const ttl = expiry.value ? Number(expiry.value) : null;
        const data = await api(`/api/servers/${sid}/invites`, {
          method: "POST",
          body: { iv: wrapped.iv, data: wrapped.data, expiresAt: ttl ? Date.now() + ttl : null },
        });
        copyRow(inviteLink(data.invite.id, secret), data.invite);
        status.textContent = "共有リンクを発行しました。コピーして相手に送ってください。";
        status.dataset.kind = "success";
        await loadInvites();
      } catch (error) {
        status.textContent = error.message || "共有リンクを発行できませんでした。";
        status.dataset.kind = "error";
      } finally {
        state.inviteBusy = false;
        createButton.disabled = false;
      }
    });

    openDialog({
      title: "招待 / 共有リンク",
      build: (body) => {
        body.appendChild(
          el("p", {
            class: "dialog__note",
            text: "リンクを開いた人は、あなたがオンラインでなくても、その場でこのサーバーの鍵を受け取って過去のメッセージまで読めます。サーバーには鍵は渡らず、リンクの中だけに鍵の復号情報が入ります。",
          })
        );
        body.appendChild(el("div", { class: "dialog__section-title", text: "共有リンク" }));
        const expiryRow = el("div", { class: "invite-expiry" }, [el("span", { class: "field__label", text: "有効期限" }), expiry]);
        body.appendChild(expiryRow);
        body.appendChild(el("div", { class: "invite-actions" }, [createButton]));
        body.appendChild(linkBox);
        body.appendChild(status);
        body.appendChild(el("div", { class: "dialog__section-title", text: "有効なリンク" }));
        body.appendChild(list);
        body.appendChild(el("div", { class: "dialog__section-title", text: "0F8 アカウントIDで直接追加（補助）" }));
        body.appendChild(el("p", { class: "dialog__note", text: "許可リストに入っているアカウントなら、IDを指定しても追加できます。鍵は相手が初回ログインしたあと、あなたが次に Winetime を開いたときに自動で共有されます。" }));
        body.appendChild(idField.wrap);
        const idButton = el("button", { class: "flat-button", type: "button", text: "IDで追加" });
        idButton.addEventListener("click", async () => {
          const userId = idField.input.value.trim();
          if (!userId) return;
          idButton.disabled = true;
          idStatus.textContent = "追加しています…";
          delete idStatus.dataset.kind;
          try {
            const data = await api(`/api/servers/${sid}/members`, { method: "POST", body: { userId } });
            if (data.member && data.member.ecdhPub && state.serverKey) {
              const wrapped = await window.WinetimeCrypto.wrapServerKey(state.identity, data.member.ecdhPub, sid, state.serverKey);
              await api(`/api/servers/${sid}/keys/share`, {
                method: "POST",
                body: { toUserId: userId, iv: wrapped.iv, data: wrapped.data },
              });
              idStatus.textContent = "追加しました。過去のメッセージも含めて鍵を共有しました。";
            } else {
              idStatus.textContent = "追加しました。相手が初回ログインすると、あなたが次に Winetime を開いたときに鍵が自動共有されます。";
            }
            idStatus.dataset.kind = "success";
            idField.input.value = "";
            rememberMemberKeys(sid, [data.member]);
            await refreshServers();
          } catch (error) {
            idStatus.textContent = error.message;
            idStatus.dataset.kind = "error";
          } finally {
            idButton.disabled = false;
          }
        });
        body.appendChild(el("div", { class: "invite-actions" }, [idButton]));
        body.appendChild(idStatus);
      },
      actions: [{ label: "閉じる" }],
    });
    loadInvites();
  }

  function dialogMembers() {
    if (!state.currentServerId) return;
    const list = el("ul", { class: "dialog__list" });
    const status = el("p", { class: "status-line" });
    const server = currentServer();
    openDialog({
      title: "メンバー",
      build: (body) => {
        body.appendChild(list);
        body.appendChild(status);
      },
      actions: [{ label: "閉じる" }],
    });
    api(`/api/servers/${state.currentServerId}/members`)
      .then((data) => {
        list.innerHTML = "";
        for (const member of data.members || []) {
          const row = el("li", { class: "dialog__row" }, [
            el("div", { class: "avatar avatar--small", style: `background:${colorFor(member.id)}`, text: initialOf(member.name) }),
            el("div", { class: "dialog__row-main" }, [
              el("div", { class: "dialog__row-name", text: member.name }),
              el("div", { class: "dialog__row-sub", text: `${member.id} ・ ${member.hasKey ? "鍵共有済み" : "鍵待ち"}` }),
            ]),
          ]);
          if (state.isAdmin && server && member.id !== server.ownerId) {
            row.appendChild(
              el("button", {
                class: "flat-button flat-button--danger",
                type: "button",
                text: "外す",
                onclick: async () => {
                  try {
                    await api(`/api/servers/${state.currentServerId}/members/${member.id}`, { method: "DELETE" });
                    row.remove();
                  } catch (error) {
                    status.textContent = error.message;
                    status.dataset.kind = "error";
                  }
                },
              })
            );
          }
          list.appendChild(row);
        }
        if (!(data.members || []).length) list.appendChild(el("li", { class: "dialog__row", text: "メンバーがいません。" }));
      })
      .catch((error) => {
        status.textContent = error.message;
        status.dataset.kind = "error";
      });
  }

  function notificationRow(member, status) {
    const serverId = state.currentServerId;
    const channelId = state.currentChannelId;
    const input = el("input", { type: "checkbox", class: "switch__input", "aria-label": `${member.name} の通知` });
    input.checked = member.enabled !== false;
    const label = el("label", { class: "switch" }, [input, el("span", { class: "switch__track" }, [el("span", { class: "switch__thumb" })])]);
    input.addEventListener("change", async () => {
      const enabled = input.checked;
      input.disabled = true;
      try {
        await api(`/api/servers/${serverId}/channels/${channelId}/notifications/${encodeURIComponent(member.id)}`, {
          method: "PUT",
          body: { enabled },
        });
        member.enabled = enabled;
        status.textContent = `${member.name} の通知を${enabled ? "ON" : "OFF"}にしました。`;
        status.dataset.kind = "success";
      } catch (error) {
        input.checked = !enabled;
        status.textContent = error.message;
        status.dataset.kind = "error";
      } finally {
        input.disabled = false;
      }
    });
    const me = state.account && member.id === state.account.id;
    return el("li", { class: "dialog__row", dataset: { memberId: member.id } }, [
      el("div", { class: "avatar avatar--small", style: `background:${colorFor(member.id)}`, text: initialOf(member.name) }),
      el("div", { class: "dialog__row-main" }, [
        el("div", { class: "dialog__row-name", text: member.name }),
        el("div", { class: "dialog__row-sub", text: `${member.id}${me ? " ・ 自分" : ""}` }),
      ]),
      label,
    ]);
  }

  /**
   * Admin only: switch channel notifications on or off for one member at a time.
   * A mention always notifies, whatever this switch says.
   */
  function dialogChannelNotifications() {
    if (!state.isAdmin || !state.currentServerId || !state.currentChannelId) return;
    const channel = currentChannel();
    const list = el("ul", { class: "dialog__list" });
    const status = el("p", { class: "status-line" });
    openDialog({
      title: `通知設定${channel ? ` — #${channel.name}` : ""}`,
      build: (body) => {
        body.appendChild(el("p", { class: "dialog__note", text: "メンションされた場合は設定に関わらず強制通知されます。" }));
        body.appendChild(list);
        body.appendChild(status);
      },
      actions: [{ label: "閉じる" }],
    });
    api(`/api/servers/${state.currentServerId}/channels/${state.currentChannelId}/notifications`)
      .then((data) => {
        list.innerHTML = "";
        for (const member of data.members || []) list.appendChild(notificationRow(member, status));
        if (!(data.members || []).length) list.appendChild(el("li", { class: "dialog__row", text: "メンバーがいません。" }));
      })
      .catch((error) => {
        status.textContent = error.message;
        status.dataset.kind = "error";
      });
  }

  function dialogAllowed() {
    if (!state.isAdmin) return;
    const list = el("ul", { class: "dialog__list" });
    const field = textField("追加する 0F8 アカウントID", "");
    const status = el("p", { class: "status-line" });
    openDialog({
      title: "許可ユーザー",
      build: (body) => {
        body.appendChild(el("p", { text: "Winetime にログインできる 0F8 アカウントの一覧です。管理者だけが追加・削除できます。" }));
        body.appendChild(list);
        body.appendChild(field.wrap);
        body.appendChild(status);
      },
      actions: [
        { label: "閉じる" },
        {
          label: "追加",
          primary: true,
          onClick: async () => {
            const id = field.input.value.trim();
            if (!id) return;
            try {
              await api("/api/admin/allowed", { method: "POST", body: { id, name: id } });
              field.input.value = "";
              status.textContent = `${id} を追加しました。`;
              status.dataset.kind = "success";
              await loadAllowed(list, status);
            } catch (error) {
              status.textContent = error.message;
              status.dataset.kind = "error";
            }
          },
        },
      ],
    });
    loadAllowed(list, status);
  }

  async function loadAllowed(list, status) {
    try {
      const data = await api("/api/admin/allowed");
      list.innerHTML = "";
      for (const row of data.allowed || []) {
        const item = el("li", { class: "dialog__row" }, [
          el("div", { class: "dialog__row-main" }, [
            el("div", { class: "dialog__row-name", text: row.name || row.id }),
            el("div", { class: "dialog__row-sub", text: `${row.id}${row.is_admin ? " ・ 管理者" : ""}` }),
          ]),
        ]);
        if (row.id !== state.account.id) {
          item.appendChild(
            el("button", {
              class: "flat-button flat-button--danger",
              type: "button",
              text: "削除",
              onclick: async () => {
                try {
                  await api(`/api/admin/allowed/${row.id}`, { method: "DELETE" });
                  item.remove();
                } catch (error) {
                  status.textContent = error.message;
                  status.dataset.kind = "error";
                }
              },
            })
          );
        }
        list.appendChild(item);
      }
    } catch (error) {
      status.textContent = error.message;
      status.dataset.kind = "error";
    }
  }

  function dialogAccount() {
    const themeRow = el("div", { class: "theme-row" });
    const options = [
      { mode: "system", label: "端末" },
      { mode: "light", label: "ライト" },
      { mode: "dark", label: "ダーク" },
    ];
    for (const option of options) {
      const button = el("button", {
        type: "button",
        class: `flat-button${state.theme === option.mode ? " is-active" : ""}`,
        text: option.label,
      });
      button.addEventListener("click", () => {
        applyTheme(option.mode);
        for (const node of themeRow.querySelectorAll("button")) node.classList.remove("is-active");
        button.classList.add("is-active");
      });
      themeRow.appendChild(button);
    }

    openDialog({
      title: "アカウント",
      build: (body) => {
        body.appendChild(el("p", { text: `0F8 アカウント: ${state.account.name}` }));
        body.appendChild(el("p", null, ["ID: ", el("span", { class: "mono", text: state.account.id })]));
        body.appendChild(el("p", { text: state.isAdmin ? "権限: 管理者（サーバー作成・削除、招待、許可ユーザーの管理ができます）" : "権限: 一般（メッセージ送信・チャンネル作成・リアクションができます）" }));
        body.appendChild(el("div", { class: "dialog__label", text: "テーマ" }));
        body.appendChild(themeRow);
        body.appendChild(el("p", { class: "dialog__note", text: "暗号鍵は 0F8 アカウントに保存されています。別の端末でログインしても同じ鍵が復元されます。" }));
      },
      actions: [
        state.isAdmin ? { label: "許可ユーザー", onClick: () => dialogAllowed() } : null,
        {
          label: "サインアウト",
          danger: true,
          onClick: signOut,
        },
        { label: "閉じる" },
      ].filter(Boolean),
    });
  }

  /* -------------------------------------------------------------- mentions */

  function closeMentionPopup() {
    state.mention.open = false;
    state.mention.items = [];
    state.mention.index = 0;
    state.mention.start = -1;
    state.mention.end = -1;
    const popup = $("mention-popup");
    if (popup) {
      popup.hidden = true;
      popup.innerHTML = "";
    }
  }

  /** Where the `@query` under the caret starts, or null when the caret is not in one. */
  function mentionQuery() {
    const input = $("composer-input");
    if (!input) return null;
    const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
    const before = input.value.slice(0, caret);
    const match = /(^|[\s(（])@([A-Za-z0-9_-]*)$/.exec(before);
    if (!match) return null;
    return { start: caret - match[2].length - 1, end: caret, query: match[2] };
  }

  function renderMentionPopup() {
    const popup = $("mention-popup");
    if (!popup) return;
    popup.innerHTML = "";
    if (!state.mention.open || !state.mention.items.length) {
      popup.hidden = true;
      return;
    }
    state.mention.items.forEach((member, index) => {
      const active = index === state.mention.index;
      const item = el(
        "button",
        {
          class: `mention-popup__item${active ? " is-active" : ""}`,
          type: "button",
          role: "option",
          "aria-selected": active ? "true" : "false",
          dataset: { mentionId: member.id },
        },
        [
          el("span", { class: "avatar avatar--small", style: `background:${colorFor(member.id)}`, text: initialOf(member.name) }),
          el("span", { class: "mention-popup__main" }, [
            el("span", { class: "mention-popup__name", text: member.name }),
            el("span", { class: "mention-popup__id", text: member.id }),
          ]),
        ]
      );
      item.addEventListener("mousedown", (event) => {
        event.preventDefault();
        insertMention(member);
      });
      popup.appendChild(item);
    });
    popup.hidden = false;
  }

  function updateMentionPopup() {
    const range = mentionQuery();
    if (!range) {
      closeMentionPopup();
      return;
    }
    const query = range.query.toLowerCase();
    const me = state.account && state.account.id;
    const items = currentMembers()
      .filter((member) => member.id !== me)
      .filter((member) => !query || member.id.toLowerCase().startsWith(query) || String(member.name || "").toLowerCase().includes(query))
      .slice(0, 8);
    if (!items.length) {
      closeMentionPopup();
      return;
    }
    state.mention.open = true;
    state.mention.items = items;
    state.mention.start = range.start;
    state.mention.end = range.end;
    if (state.mention.index >= items.length || state.mention.index < 0) state.mention.index = 0;
    renderMentionPopup();
  }

  /** Replace the half-typed `@query` with `@<userId> `, which the worker and peers resolve. */
  function insertMention(member) {
    const input = $("composer-input");
    if (!input || !member) return;
    const caret = input.selectionStart == null ? input.value.length : input.selectionStart;
    const start = state.mention.start >= 0 ? state.mention.start : caret;
    const end = state.mention.end >= 0 ? state.mention.end : caret;
    const inserted = `@${member.id} `;
    input.value = `${input.value.slice(0, start)}${inserted}${input.value.slice(end)}`;
    const next = start + inserted.length;
    try {
      input.setSelectionRange(next, next);
    } catch {
      /* ignore */
    }
    closeMentionPopup();
    autoGrow();
    input.focus();
  }

  function onComposerKeydown(event) {
    if (state.mention.open) {
      const items = state.mention.items;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        state.mention.index = (state.mention.index + delta + items.length) % items.length;
        renderMentionPopup();
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.isComposing && items[state.mention.index]) {
        event.preventDefault();
        insertMention(items[state.mention.index]);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMentionPopup();
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage();
    }
  }

  /* ---------------------------------------------------------------- send */

  function autoGrow() {
    const input = $("composer-input");
    input.style.height = "auto";
    input.style.height = `${Math.min(132, input.scrollHeight)}px`;
  }

  async function sendMessage() {
    const input = $("composer-input");
    const text = input.value.replace(/\s+$/, "");
    if (!text.trim() || !state.serverKey || state.busy) return;
    const sid = state.currentServerId;
    const cid = state.currentChannelId;
    state.busy = true;
    $("btn-send").disabled = true;
    closeMentionPopup();
    const id = newId();
    const ts = Date.now();
    const known = new Set(currentMembers().map((member) => member.id));
    const mentions = window.WinetimeCrypto.extractMentions(text).filter((uid) => known.has(uid));
    const meta = { sid, cid, id, uid: state.account.id, ts, mentions };
    try {
      const sealed = await window.WinetimeCrypto.sealMessage(state.identity, state.serverKey, meta, text);
      const data = await api(`/api/servers/${sid}/channels/${cid}/messages`, {
        method: "POST",
        body: { id, ts, iv: sealed.iv, ct: sealed.ct, sig: sealed.sig, pub: state.identity.ecdsa.pub, mentions },
      });
      input.value = "";
      autoGrow();
      const wsOpen = state.socket && state.socket.readyState === WebSocket.OPEN;
      if (!wsOpen && data && data.message) {
        const view = await toMessageView(data.message);
        const inner = $("message-inner");
        const empty = inner.querySelector(".messages__empty");
        if (empty) inner.innerHTML = "";
        inner.appendChild(renderMessageNode(view, state.lastMessage));
        state.lastMessage = view;
        scrollToBottom();
      }
    } catch (error) {
      if (error && error.status === 404) {
        onChannelDeleted({ cid, sid, name: "" });
        return;
      }
      showSnackbar(`送信できませんでした: ${error.message}`);
    } finally {
      state.busy = false;
      $("btn-send").disabled = false;
      input.focus();
    }
  }

  /* ---------------------------------------------------------------- boot */

  async function signOut() {
    // The Service Worker must not keep a usable server key after the account leaves.
    await clearPushKeys().catch(() => {});
    try {
      await window.OF8Account.logout();
    } catch (error) {
      console.error("[winetime] logout failed", error);
    }
    try {
      sessionStorage.removeItem(KEY_SESSION);
      localStorage.removeItem(KEY_ACCOUNT);
    } catch {
      /* ignore */
    }
    location.reload();
  }

  async function login() {
    setStatus("login-status", "0F8 のログイン画面を開いています…");
    try {
      await window.OF8Account.login();
      setStatus("login-status", "ログインしました。", "success");
      await enterApp();
    } catch (error) {
      setStatus("login-status", error.message || String(error), "error");
    }
  }

  function showDenied(message, accountId) {
    $("denied-message").textContent = message || "この 0F8 アカウントは Winetime の招待リストに入っていません。";
    $("denied-account").textContent = accountId || "-";
    showView("denied");
  }

  async function enterApp() {
    setStatus("login-status", "");
    try {
      await ensureSession();
    } catch (error) {
      if (error.code === "not_invited") {
        showDenied(error.message, error.accountId);
        return;
      }
      if (error.code === "no_session" || error.status === 401) {
        showView("login");
        setStatus("login-status", error.message, "error");
        return;
      }
      throw error;
    }
    renderAccount();
    state.unread = readUnreadState();
    applyRole();
    await ensureIdentity();
    await refreshServers();
    showView("app");
    applyRole();

    // Notification keys belong to one account: a different account wipes them first.
    try {
      const lastId = localStorage.getItem(KEY_ACCOUNT);
      if (lastId && lastId !== state.account.id) await clearPushKeys();
      localStorage.setItem(KEY_ACCOUNT, state.account.id);
    } catch {
      /* storage unavailable */
    }
    wireServiceWorkerMessages();
    await ensureServiceWorker();
    await syncPushState();

    const joinedSid = await processPendingInvite();
    if (joinedSid) {
      await refreshServers();
      await selectServer(joinedSid);
    } else {
      const first = state.servers[0];
      if (first) {
        await selectServer(first.id);
      } else {
        showNoServers();
      }
    }
    await applyDeepLink();
    startUnreadPolling();
  }

  /** `?sid=...&cid=...` — where a notification tap lands. */
  function readDeepLink() {
    try {
      const params = new URLSearchParams(location.search);
      const sid = params.get("sid");
      if (!sid) return null;
      return { sid, cid: params.get("cid") };
    } catch {
      return null;
    }
  }

  async function applyDeepLink() {
    const link = readDeepLink();
    if (!link) return false;
    const server = state.servers.find((s) => s.id === link.sid);
    if (!server) return false;
    try {
      const url = new URL(location.href);
      url.searchParams.delete("sid");
      url.searchParams.delete("cid");
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      /* ignore */
    }
    if (state.currentServerId !== server.id) await selectServer(server.id);
    if (link.cid && server.channels.some((channel) => channel.id === link.cid)) await selectChannel(link.cid);
    return true;
  }

  function bindEvents() {
    window.addEventListener("storage", (event) => {
      if (!event.key || (!event.key.startsWith(unreadOperationPrefix()) && event.key !== unreadStorageKey())) return;
      state.unread = readUnreadState();
      renderChannels();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") pollUnreadChannels().catch(() => {});
    });
    $("btn-login").addEventListener("click", login);
    $("btn-denied-retry").addEventListener("click", () => enterApp().catch((error) => fatal(error.message)));
    $("btn-denied-logout").addEventListener("click", signOut);
    $("btn-theme").addEventListener("click", cycleTheme);
    $("btn-notify").addEventListener("click", togglePush);
    $("btn-create-server").addEventListener("click", dialogCreateServer);
    $("btn-create-channel").addEventListener("click", dialogCreateChannel);
    $("btn-invite").addEventListener("click", dialogInvite);
    $("btn-invite-side").addEventListener("click", dialogInvite);
    $("btn-members").addEventListener("click", dialogMembers);
    $("btn-account").addEventListener("click", dialogAccount);
    $("btn-more").addEventListener("click", (event) => {
      event.stopPropagation();
      if (!state.isAdmin) return;
      const menu = $("app-menu");
      if (!menu.hidden) {
        closeMenu();
        return;
      }
      openMenu($("btn-more"), [
        { label: "通知設定", onClick: dialogChannelNotifications },
        { label: "チャンネルを削除", onClick: dialogDeleteChannel },
        { label: "サーバーを削除", danger: true, onClick: dialogDeleteServer },
        { label: "許可ユーザー", onClick: dialogAllowed },
      ]);
    });
    $("btn-key-retry").addEventListener("click", async () => {
      state.serverKey = null;
      await selectChannel(state.currentChannelId);
    });
    $("btn-menu").addEventListener("click", () => $("sidebar").classList.toggle("is-open"));
    $("composer").addEventListener("submit", (event) => {
      event.preventDefault();
      sendMessage();
    });
    $("composer-input").addEventListener("input", () => {
      autoGrow();
      updateMentionPopup();
    });
    $("composer-input").addEventListener("click", () => {
      if (state.mention.open) updateMentionPopup();
    });
    $("composer-input").addEventListener("keydown", onComposerKeydown);
    $("emoji-custom-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = $("emoji-custom-input");
      const value = input.value.trim();
      const target = state.pickerTarget;
      if (!value) {
        showSnackbar("絵文字を入力してください。");
        return;
      }
      if ([...value].length > 4 || value.length > 8) {
        showSnackbar("絵文字は1文字で入力してください。");
        return;
      }
      input.value = "";
      if (!target) return;
      closePicker();
      toggleReaction(target.view, value, target.node);
    });
    $("dialog-scrim").addEventListener("click", (event) => {
      if (event.target === $("dialog-scrim")) closeDialog();
    });
    document.addEventListener("click", (event) => {
      const target = event.target;
      const menu = $("app-menu");
      if (!menu.hidden && !menu.contains(target) && !(target.closest && target.closest("#btn-more"))) closeMenu();
      const picker = $("emoji-picker");
      if (!picker.hidden && !picker.contains(target) && !(target.closest && target.closest(".reaction-trigger"))) closePicker();
      if (state.mention.open && !(target.closest && target.closest(".composer"))) closeMentionPopup();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      if (!$("dialog-scrim").hidden) closeDialog();
      else if (state.mention.open) closeMentionPopup();
      else if (!$("app-menu").hidden) closeMenu();
      else if (!$("emoji-picker").hidden) closePicker();
    });
    window.addEventListener("error", (event) => {
      console.error("[winetime] uncaught", event.message);
    });
    window.addEventListener("beforeunload", () => closeSocket());
  }

  async function start() {
    applyTheme(readTheme());
    watchSystemTheme();
    bindEvents();
    const foundInvite = parseInviteFragment(location.hash);
    if (foundInvite) stashPendingInvite(foundInvite);
    if (!window.OF8Account) {
      fatal("0F8 の client-service.js を読み込めませんでした。時間をおいて再読み込みしてください。");
      return;
    }
    if (!window.WinetimeCrypto) {
      fatal("暗号化モジュールを読み込めませんでした。");
      return;
    }
    let loggedIn = false;
    try {
      loggedIn = await window.OF8Account.isLoggedIn();
    } catch (error) {
      console.error("[winetime] session check failed", error);
    }
    if (!loggedIn) {
      showView("login");
      return;
    }
    await enterApp();
  }

  try {
    start().catch((error) => {
      console.error("[winetime] start failed", error);
      fatal(`起動できませんでした: ${error.message || error}`);
    });
  } catch (error) {
    fatal(`起動できませんでした: ${error.message || error}`);
  }
})();
