/*
 * Winetime client
 *   - sign in with 0F8, then talk to the Worker with its own short-lived session token
 *   - identity keys live in the 0F8 account (not localStorage)
 *   - channels: history over REST, live updates over Durable Object WebSocket
 */
(function () {
  "use strict";

  const API_BASE = "https://winetime.takesen2278.workers.dev";
  const API_HOST = "winetime.takesen2278.workers.dev";
  const KEY_IDENTITY = "winetime.identity.v1";
  const KEY_SERVER_KEYS = "winetime.serverkeys.v1";
  const KEY_SESSION = "winetime.session.v1";
  const HISTORY_LIMIT = 60;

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
    keyPollTimer: null,
    keyPollCount: 0,
    sharing: new Set(),
    lastMessage: null,
    channelMemory: {},
    busy: false,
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

  function applyRotated(rotated) {
    if (!rotated || !rotated.token || !rotated.signature) return;
    document.cookie = `__Host-of8_access_token=${encodeURIComponent(rotated.token)}; Max-Age=259200; Path=/; Secure; SameSite=Strict`;
    document.cookie = `__Host-of8_access_signature=${encodeURIComponent(rotated.signature)}; Max-Age=259200; Path=/; Secure; SameSite=Strict`;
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
    if (!token || !signature) throw new ApiError({ error: { code: "no_session", message: "0F8 にログインしてください。" } }, 401);

    const res = await fetch(`${API_BASE}/api/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, signature }),
      cache: "no-store",
    });
    const data = await res.json().catch(() => null);
    if (data && data.rotated) applyRotated(data.rotated);
    if (!res.ok || !data || data.ok === false) throw new ApiError(data || {}, res.status);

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
      return state.serverKey;
    }
    const mine = await api(`/api/servers/${serverId}/keys/me`);
    if (!mine.wrapped) return null;
    const members = await api(`/api/servers/${serverId}/members`);
    const sender = (members.members || []).find((m) => m.id === mine.wrapped.by);
    const senderPub = sender && sender.ecdhPub ? sender.ecdhPub : mine.wrapped.by === state.account.id ? state.identity.ecdh.pub : null;
    if (!senderPub) return null;
    try {
      const raw = await window.WinetimeCrypto.unwrapServerKey(state.identity, senderPub, serverId, mine.wrapped);
      state.serverKey = raw;
      await saveServerKey(serverId, raw);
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

  /* --------------------------------------------------------------- views */

  function renderAccount() {
    $("account-initial").textContent = initialOf(state.account && state.account.name);
  }

  function renderServers() {
    const list = $("server-list");
    list.innerHTML = "";
    if (!state.servers.length) {
      list.appendChild(el("li", { class: "nav-item", style: "color:var(--text-secondary);cursor:default" }, ["サーバーがありません"]));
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
    if (!server) {
      list.appendChild(el("li", { class: "nav-item", style: "color:var(--text-secondary);cursor:default" }, ["サーバーを選択"]));
    } else if (!server.channels.length) {
      list.appendChild(el("li", { class: "nav-item", style: "color:var(--text-secondary);cursor:default" }, ["チャンネルがありません"]));
    } else {
      for (const channel of server.channels) {
        const selected = channel.id === state.currentChannelId;
        list.appendChild(
          el("li", null, [
            el(
              "button",
              {
                class: `nav-item${selected ? " is-selected" : ""}`,
                type: "button",
                onclick: () => selectChannel(channel.id),
              },
              [el("span", { class: "nav-item__icon", text: "#" }), el("span", { class: "nav-item__text", text: channel.name })]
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

  /* ------------------------------------------------------------- servers */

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
    clearKeyPoll();
    closeSocket();
    state.currentChannelId = channelId;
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
    await shareKeysWithPendingMembers(state.currentServerId);
    await loadHistory();
    connectSocket();
  }

  async function loadHistory() {
    const sid = state.currentServerId;
    const cid = state.currentChannelId;
    const data = await api(`/api/servers/${sid}/channels/${cid}/messages?limit=${HISTORY_LIMIT}`);
    const rows = data.messages || [];
    const inner = $("message-inner");
    inner.innerHTML = "";
    if (!rows.length) {
      inner.appendChild(el("div", { class: "messages__empty", text: "まだメッセージはありません。最初の1通を送ってみましょう。" }));
      return;
    }
    let previous = null;
    for (const row of rows) {
      const view = await toMessageView(row);
      inner.appendChild(renderMessageNode(view, previous));
      previous = view;
    }
    scrollToBottom();
  }

  async function toMessageView(row) {
    const meta = { sid: state.currentServerId, cid: state.currentChannelId, id: row.id, uid: row.uid, ts: row.ts, iv: row.iv, ct: row.ct, sig: row.sig };
    let pub = null;
    try {
      pub = typeof row.pub === "string" ? JSON.parse(row.pub) : row.pub;
    } catch {
      pub = null;
    }
    const view = { id: row.id, uid: row.uid, name: row.name || row.uid, ts: row.ts, text: "", verified: false, error: "" };
    if (!state.serverKey) {
      view.error = "鍵がないため復号できません。";
      return view;
    }
    if (!pub) {
      view.error = "送信者の公開鍵がありません。";
      return view;
    }
    const opened = await window.WinetimeCrypto.openMessage(pub, state.serverKey, meta);
    if (opened.ok) {
      view.text = opened.text;
      view.verified = true;
    } else {
      view.error = opened.reason === "signature" ? "署名の検証に失敗しました。" : "復号できませんでした。";
      view.verified = false;
    }
    return view;
  }

  function renderMessageNode(view, previous) {
    const grouped = Boolean(previous && previous.uid === view.uid && Math.abs(view.ts - previous.ts) < 5 * 60 * 1000);
    const avatar = grouped
      ? el("div", { class: "avatar avatar--placeholder" })
      : el("div", { class: "avatar", style: `background:${colorFor(view.uid)}`, text: initialOf(view.name) });

    const body = el("div", { class: "message__body" });
    if (!grouped) {
      const head = el("div", { class: "message__head" }, [
        el("span", { class: "message__name", text: view.name }),
        el("time", { class: "message__time", text: formatTime(view.ts) }),
        view.verified
          ? el("span", { class: "message__verified", title: "電子署名を検証済み" }, [shieldIcon()])
          : view.error
          ? el("span", { class: "message__time", style: "color:var(--error)", text: "未検証" })
          : null,
      ]);
      body.appendChild(head);
    }
    body.appendChild(
      view.error
        ? el("div", { class: "message__text message__text--error", text: view.error })
        : el("div", { class: "message__text", text: view.text })
    );
    return el("div", { class: `message${grouped ? " message--grouped" : ""}`, title: grouped ? formatTime(view.ts) : null }, [avatar, body]);
  }

  function shieldIcon() {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M12 1 3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm-1.2 15.4L7 12.6l1.4-1.4 2.4 2.4 5.2-5.2 1.4 1.4-6.6 6.6z");
    svg.appendChild(path);
    return svg;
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
        setStatus("login-status", "");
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
    setConnectionState("接続中…");
    api(`/api/servers/${sid}/channels/${cid}/ticket`, { method: "POST" })
      .then((data) => {
        if (state.currentServerId !== sid || state.currentChannelId !== cid) return;
        const url = `wss://${API_HOST}/api/ws?sid=${encodeURIComponent(sid)}&cid=${encodeURIComponent(cid)}&ticket=${encodeURIComponent(data.ticket)}`;
        const ws = new WebSocket(url);
        state.socket = ws;
        state.socketRoom = `${sid}:${cid}`;
        ws.onopen = () => {
          state.socketRetry = 0;
          setConnectionState("接続済み（リアルタイム）");
        };
        ws.onmessage = (event) => {
          handleSocketData(event.data, sid, cid);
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

  async function handleSocketData(raw, sid, cid) {
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    if (!data || data.type !== "message" || !data.message) return;
    if (`${sid}:${cid}` !== state.socketRoom) return;
    const view = await toMessageView(data.message);
    const inner = $("message-inner");
    const empty = inner.querySelector(".messages__empty");
    if (empty) inner.innerHTML = "";
    const node = renderMessageNode(view, state.lastMessage);
    inner.appendChild(node);
    state.lastMessage = view;
    scrollToBottom();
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
      const button = el("button", {
        type: "button",
        class: action.primary ? "contained-button" : `text-button${action.danger ? " text-button--danger" : ""}`,
        text: action.label,
      });
      button.addEventListener("click", () => {
        Promise.resolve(action.onClick ? action.onClick({ close: closeDialog, button }) : closeDialog()).catch((error) => {
          setStatus("login-status", error.message || String(error), "error");
        });
      });
      actions.appendChild(button);
    }
    $("dialog-scrim").hidden = false;
    const field = body.querySelector("input, textarea");
    if (field) {
      field.focus();
      field.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && !event.shiftKey) {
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

  /* ------------------------------------------------------------ dialogs  */

  function dialogCreateServer() {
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
            if (!name) return setStatus("login-status", "サーバー名を入力してください。", "error");
            const serverId = crypto.randomUUID().replace(/-/g, "");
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

  function dialogInvite() {
    if (!state.currentServerId) return;
    const field = textField("0F8 アカウントID", "例: sentaro");
    const status = el("p", { class: "status-line" });
    openDialog({
      title: "メンバーを招待",
      build: (body) => {
        body.appendChild(el("p", { text: "招待できるのは、Winetime の許可リストに入っている 0F8 アカウントだけです。" }));
        body.appendChild(field.wrap);
        body.appendChild(status);
      },
      actions: [
        { label: "閉じる" },
        {
          label: "招待",
          primary: true,
          onClick: async ({ close, button }) => {
            const userId = field.input.value.trim();
            if (!userId) return;
            button.disabled = true;
            status.textContent = "招待しています…";
            try {
              const data = await api(`/api/servers/${state.currentServerId}/members`, { method: "POST", body: { userId } });
              if (data.member && data.member.ecdhPub && state.serverKey) {
                const wrapped = await window.WinetimeCrypto.wrapServerKey(state.identity, data.member.ecdhPub, state.currentServerId, state.serverKey);
                await api(`/api/servers/${state.currentServerId}/keys/share`, {
                  method: "POST",
                  body: { toUserId: userId, iv: wrapped.iv, data: wrapped.data },
                });
                status.textContent = "招待しました。過去のメッセージも含めて鍵を共有しました。";
              } else {
                status.textContent = "招待しました。相手が初回ログインすると、あなたが次に Winetime を開いたときに鍵が自動共有されます。";
              }
              status.dataset.kind = "success";
              await refreshServers();
            } catch (error) {
              status.textContent = error.message;
              status.dataset.kind = "error";
            } finally {
              button.disabled = false;
            }
          },
        },
      ],
    });
  }

  function dialogMembers() {
    if (!state.currentServerId) return;
    const list = el("ul", { class: "dialog__list" });
    const status = el("p", { class: "status-line" });
    const server = state.servers.find((s) => s.id === state.currentServerId);
    const isOwner = server && server.ownerId === state.account.id;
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
            el("div", { class: "avatar", style: `background:${colorFor(member.id)};width:28px;height:28px;flex:0 0 28px;font-size:12px`, text: initialOf(member.name) }),
            el("div", { class: "dialog__row-main" }, [
              el("div", { class: "dialog__row-name", text: member.name }),
              el("div", { class: "dialog__row-sub", text: `${member.id} ・ ${member.hasKey ? "鍵共有済み" : "鍵待ち"}` }),
            ]),
          ]);
          if (isOwner && member.id !== server.ownerId) {
            row.appendChild(
              el("button", {
                class: "text-button text-button--danger",
                type: "button",
                text: "外す",
                onclick: async () => {
                  await api(`/api/servers/${state.currentServerId}/members/${member.id}`, { method: "DELETE" });
                  row.remove();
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

  function dialogAllowed() {
    const list = el("ul", { class: "dialog__list" });
    const field = textField("追加する 0F8 アカウントID", "");
    const status = el("p", { class: "status-line" });
    openDialog({
      title: "許可ユーザー",
      build: (body) => {
        body.appendChild(el("p", { text: "Winetime にログインできる 0F8 アカウントの一覧です。" }));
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
              class: "text-button text-button--danger",
              type: "button",
              text: "削除",
              onclick: async () => {
                await api(`/api/admin/allowed/${row.id}`, { method: "DELETE" });
                item.remove();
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
    openDialog({
      title: "アカウント",
      build: (body) => {
        body.appendChild(el("p", { text: `0F8 アカウント: ${state.account.name}` }));
        body.appendChild(el("p", null, ["ID: ", el("span", { class: "mono", text: state.account.id })]));
        body.appendChild(el("p", { text: "暗号鍵は 0F8 アカウントに保存されています。別の端末でログインしても同じ鍵が復元されます。" }));
      },
      actions: [
        state.isAdmin ? { label: "許可ユーザー", onClick: () => dialogAllowed() } : null,
        {
          label: "サインアウト",
          danger: true,
          onClick: async () => {
            try {
              await window.OF8Account.logout();
            } catch (error) {
              console.error("[winetime] logout failed", error);
            }
            sessionStorage.removeItem(KEY_SESSION);
            location.reload();
          },
        },
        { label: "閉じる" },
      ].filter(Boolean),
    });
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
    const id = crypto.randomUUID().replace(/-/g, "");
    const ts = Date.now();
    const meta = { sid, cid, id, uid: state.account.id, ts };
    try {
      const sealed = await window.WinetimeCrypto.sealMessage(state.identity, state.serverKey, meta, text);
      const data = await api(`/api/servers/${sid}/channels/${cid}/messages`, {
        method: "POST",
        body: { id, ts, iv: sealed.iv, ct: sealed.ct, sig: sealed.sig, pub: state.identity.ecdsa.pub },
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
      setStatus("login-status", `送信できませんでした: ${error.message}`, "error");
    } finally {
      state.busy = false;
      $("btn-send").disabled = false;
      input.focus();
    }
  }

  /* ---------------------------------------------------------------- boot */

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
    await ensureIdentity();
    await refreshServers();
    showView("app");
    const first = state.servers[0];
    if (first) {
      await selectServer(first.id);
    } else {
      renderChannels();
      $("message-inner").innerHTML = "";
      $("message-inner").appendChild(el("div", { class: "messages__empty", text: "サーバーがありません。「サーバーを作成」から始めてください。" }));
      setConnectionState("サーバー未作成");
    }
  }

  function bindEvents() {
    $("btn-login").addEventListener("click", login);
    $("btn-denied-retry").addEventListener("click", () => enterApp().catch((error) => fatal(error.message)));
    $("btn-denied-logout").addEventListener("click", async () => {
      try {
        await window.OF8Account.logout();
      } catch {
        /* ignore */
      }
      sessionStorage.removeItem(KEY_SESSION);
      location.reload();
    });
    $("btn-create-server").addEventListener("click", dialogCreateServer);
    $("btn-create-channel").addEventListener("click", dialogCreateChannel);
    $("btn-invite").addEventListener("click", dialogInvite);
    $("btn-members").addEventListener("click", dialogMembers);
    $("btn-account").addEventListener("click", dialogAccount);
    $("btn-key-retry").addEventListener("click", async () => {
      state.serverKey = null;
      await selectChannel(state.currentChannelId);
    });
    $("btn-menu").addEventListener("click", () => $("sidebar").classList.toggle("is-open"));
    $("composer").addEventListener("submit", (event) => {
      event.preventDefault();
      sendMessage();
    });
    $("composer-input").addEventListener("input", autoGrow);
    $("composer-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        sendMessage();
      }
    });
    $("dialog-scrim").addEventListener("click", (event) => {
      if (event.target === $("dialog-scrim")) closeDialog();
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !$("dialog-scrim").hidden) closeDialog();
    });
    window.addEventListener("error", (event) => {
      console.error("[winetime] uncaught", event.message);
    });
    window.addEventListener("beforeunload", () => closeSocket());
  }

  async function start() {
    bindEvents();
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
