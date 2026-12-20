// Zhibox 系列（Zhibox 要約・ZhiSight 統計）だけの「二重ログイン」。
//
// 方針（2026-12-10 依頼）
//   - SK Hub Systems アカウントでのログイン（いまのログイン）と、0F8 アカウントでのログインを、
//     それぞれ独立して使えるようにする。どちらでも同じアプリを使える。
//   - SK Hub Systems が落ちている・未ログイン・連携していないときでも、0F8 で独立して動くこと。
//     0F8 の依存は切らない（既存の 0F8 の Cookie をそのまま使う）。
//   - 0F8 の仕様は Sentaro さんのサポート欄の 0F8 Account Client Service v2 に準拠する:
//       クライアント: https://search3958.github.io/frameworks/client-service.js
//                     （原本は search3958/support の accounts/client-service.js）
//       ログイン画面: https://search3958.github.io/support/accounts/account-login.html
//       Cookie: __Host-of8_access_token / __Host-of8_access_signature（旧 of8_access_token / of8_access_signature）
//       画面から API へ: Authorization: Bearer <0F8 のトークン> ＋ X-OF8-Signature: <署名>
//   - このファイルは Zhibox 系列だけが読み込む。記録メモ・SaeTab など他のアプリは読み込まないので、
//     0F8 のログインボタンはそちらには出ない（共通部品 sk-store.js は変更しない）。
//
// 使い方（Zhibox のページ）:
//   import { zhiboxAuth } from "../auth.js";
//   const auth = zhiboxAuth("zhiboxsummary");   // アプリ名は SK Hub Systems の連携の名前
//   await auth.ready();                          // 両方の読み込みが終わるまで待つ（失敗しても返る）
//   auth.available                               // { sk: true/false, of8: true/false }
//   const s = await auth.session();              // { kind: "sk"|"of8", account, ... } | null
//   const h = await auth.headers();              // API に付けるヘッダー（未ログインなら {}）
//   await auth.login("sk" | "of8");
//   await auth.logout();
//   const store = await auth.store();            // いまのログイン先の保存庫（getItem / setItem）

const SK_ASSET_BASE = "https://sk-hub.jp/assets/hub/";
const OF8_CLIENT_URL = "https://search3958.github.io/frameworks/client-service.js";
const PREF_KEY = "zhibox-auth-kind"; // 最後に使ったログイン先（"sk" / "of8"）
const LOAD_TIMEOUT = 8000;           // 片方が落ちていても、もう片方で開けるように、待ちすぎない

function warn() {
  console.warn.apply(console, ["[zhibox-auth]"].concat([].slice.call(arguments)));
}

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function withTimeout(promise, ms) {
  return new Promise(function (resolve, reject) {
    const timer = setTimeout(function () {
      reject(fail("zhibox-auth/timeout", "読み込みがタイムアウトしました"));
    }, ms);
    promise.then(
      function (v) { clearTimeout(timer); resolve(v); },
      function (e) { clearTimeout(timer); reject(e); }
    );
  });
}

function loadScript(src) {
  return new Promise(function (resolve, reject) {
    const s = document.createElement("script");
    s.src = src;
    s.async = true;
    s.onload = function () { resolve(); };
    s.onerror = function () {
      reject(fail("zhibox-auth/script", "スクリプトを読み込めませんでした：" + src));
    };
    document.head.appendChild(s);
  });
}

function readCookie(name) {
  const prefix = encodeURIComponent(name) + "=";
  const parts = document.cookie.split(";");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i].trim();
    if (p.indexOf(prefix) !== 0) continue;
    try {
      return decodeURIComponent(p.slice(prefix.length));
    } catch (e) {
      return "";
    }
  }
  return "";
}

export function zhiboxAuth(appId) {
  let sk = null;           // { login, store }  SK Hub Systems（sk-hub.jp のモジュール）
  let skStorePromise = null;
  let of8 = null;          // window.OF8Account（0F8 のクライアント）
  const available = { sk: false, of8: false };
  let readyPromise = null;
  let readyDone = false;
  let of8Info = null;      // 0F8 のアカウント情報（短い間だけ覚えておく。API を呼ぶたびに問い合わせない）
  const OF8_INFO_TTL = 5 * 60 * 1000;

  let pref = "";
  try {
    pref = localStorage.getItem(PREF_KEY) || "";
  } catch (e) {
    pref = "";
  }

  function setPref(kind) {
    pref = kind || "";
    try {
      if (pref) localStorage.setItem(PREF_KEY, pref);
      else localStorage.removeItem(PREF_KEY);
    } catch (e) {
      /* 保存できなくても動く */
    }
  }

  function emit() {
    try {
      window.dispatchEvent(new CustomEvent("zhibox-auth-change", { detail: { available: available } }));
    } catch (e) {
      /* 古いブラウザでは黙って進む */
    }
  }

  // SK Hub Systems（sk-hub.jp）のモジュール。落ちていれば null のまま
  async function loadSk() {
    try {
      const mods = await withTimeout(
        Promise.all([import(SK_ASSET_BASE + "sk-login.js"), import(SK_ASSET_BASE + "sk-store.js")]),
        LOAD_TIMEOUT
      );
      sk = { login: mods[0], store: mods[1] };
      available.sk = true;
    } catch (e) {
      sk = null;
      available.sk = false;
      warn("SK Hub Systems を読み込めませんでした。0F8 だけで動きます。", e);
    }
  }

  // 0F8 のクライアント（search3958.github.io の client-service.js）。落ちていれば null のまま
  async function loadOf8() {
    if (!window.OF8Account) {
      try {
        await withTimeout(loadScript(OF8_CLIENT_URL), LOAD_TIMEOUT);
      } catch (e) {
        warn("0F8 を読み込めませんでした。SK Hub Systems だけで動きます。", e);
      }
    }
    of8 = window.OF8Account || null;
    available.of8 = !!of8;
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = Promise.all([loadSk(), loadOf8()]).then(function () {
        readyDone = true;
        emit();
        return { sk: available.sk, of8: available.of8 };
      });
    }
    return readyPromise;
  }

  function skStore() {
    if (!sk) return Promise.reject(fail("zhibox-auth/no-sk", "SK Hub Systems を使えません"));
    if (!skStorePromise) skStorePromise = Promise.resolve(sk.store.of8Compat(appId));
    return skStorePromise;
  }

  // ---- SK Hub Systems のログイン状態 ----
  async function skSession() {
    if (!sk) return null;
    const auth = sk.login.auth;
    try {
      if (auth.authStateReady) await auth.authStateReady();
    } catch (e) {
      /* 復元できなくても未ログインとして扱う */
    }
    const user = auth.currentUser;
    if (!user) return null;
    let token = "";
    try {
      token = await user.getIdToken();
    } catch (e) {
      warn("SK Hub Systems の ID トークンを取れませんでした", e);
      return null;
    }
    if (!token) return null;
    return {
      kind: "sk",
      token: token,
      account: {
        name: user.displayName || "",
        email: user.email || "",
        photoURL: user.photoURL || ""
      }
    };
  }

  // ---- 0F8 のログイン状態 ----
  // これまでは client-service.js が保存した 0F8 の Cookie を読むだけだった。
  // Artichoke Account 統合後は、Artichoke ログインだけで 0F8 系の client-service.js が
  // 有効になることがある（0F8 Cookie は無い）ため、Cookie が無いときは client-service.js に
  // ログイン状態を尋ねる（通信は client-service.js 側が短時間キャッシュする）。
  async function of8Session() {
    if (!of8) return null;
    const c = of8.constants || {};
    const token =
      readCookie(c.cookieToken || "__Host-of8_access_token") ||
      readCookie(c.legacyCookieToken || "of8_access_token");
    const signature =
      readCookie(c.cookieSignature || "__Host-of8_access_signature") ||
      readCookie(c.legacyCookieSignature || "of8_access_signature");
    if (token && signature) return { kind: "of8", token: token, signature: signature, account: null, raw: null };
    try {
      if (typeof of8.isLoggedIn === "function" && (await of8.isLoggedIn())) {
        return { kind: "of8", token: "", signature: "", account: null, raw: null, artichoke: true };
      }
    } catch (e) {
      warn("0F8 のログイン状態を確認できませんでした", e);
    }
    return null;
  }

  // 0F8 のアカウント情報（名前など）。API を呼ぶたびに問い合わせないよう、少しの間だけ覚えておく
  async function of8Profile() {
    if (!of8) return { account: null, raw: null };
    const now = Date.now();
    if (of8Info && now - of8Info.at < OF8_INFO_TTL) return of8Info.value;
    try {
      const raw = await of8.accountInfo();
      const value = { account: (raw && raw.account) || null, raw: raw || null };
      of8Info = { at: now, value: value };
      return value;
    } catch (e) {
      warn("0F8 のアカウント情報を取れませんでした（ログインはそのまま使います）", e);
      return { account: null, raw: null };
    }
  }

  function sessionOf(kind) {
    if (kind === "sk") return skSession();
    if (kind === "of8") return of8Session();
    return Promise.resolve(null);
  }

  // いまのログイン（最後に使ったほうを優先。なければ SK Hub Systems → 0F8 の順）
  async function session() {
    await ready();
    const order = pref === "of8" ? ["of8", "sk"] : ["sk", "of8"];
    for (let i = 0; i < order.length; i++) {
      const s = await sessionOf(order[i]);
      if (s) return s;
    }
    return null;
  }

  // API に付けるヘッダー。SK Hub Systems は Firebase の ID トークン、0F8 はトークン＋署名
  function headersFor(s) {
    if (!s) return {};
    if (s.kind === "sk") return { Authorization: "Bearer " + s.token, "X-SK-Auth": "firebase" };
    return { Authorization: "Bearer " + s.token, "X-OF8-Signature": s.signature };
  }

  async function headers() {
    return headersFor(await session());
  }

  // アカウントの表示用（名前など）。SK Hub Systems はログインの情報から、0F8 は 0F8 に問い合わせる
  async function profile() {
    const s = await session();
    if (!s) return { kind: null, account: null, raw: null };
    if (s.kind === "sk") return { kind: "sk", account: s.account, raw: null };
    const p = await of8Profile();
    return { kind: "of8", account: p.account, raw: p.raw };
  }

  async function login(kind) {
    // 読み込みが終わっていれば待たない（ポップアップがブロックされないように、クリックの中で開く）
    if (!readyDone) await ready();
    if (kind === "sk") {
      if (!sk) throw fail("zhibox-auth/no-sk", "SK Hub Systems を使えません。0F8 でログインしてください。");
      await sk.login.skLogin({ service: appId });
      setPref("sk");
      emit();
      return session();
    }
    if (kind === "of8") {
      if (!of8) throw fail("zhibox-auth/no-of8", "0F8 を使えません。SK Hub Systems でログインしてください。");
      await of8.login();
      setPref("of8");
      emit();
      return session();
    }
    throw fail("zhibox-auth/kind", "ログイン先の指定が正しくありません");
  }

  async function logout() {
    of8Info = null;
    const s = await session();
    const kind = s ? s.kind : pref;
    if (kind === "sk" && sk) {
      try {
        await sk.login.skLogout();
      } catch (e) {
        warn("SK Hub Systems のログアウトに失敗しました", e);
      }
    }
    if (kind === "of8" && of8) {
      try {
        await of8.logout();
      } catch (e) {
        warn("0F8 のログアウトに失敗しました", e);
      }
    }
    setPref("");
    emit();
    return kind;
  }

  // いまのログイン先が使えないとき（401・通信失敗）に、もう片方へ切り替える
  async function fallback() {
    const s = await session();
    if (!s) return null;
    const other = s.kind === "sk" ? "of8" : "sk";
    const alt = await sessionOf(other);
    if (!alt) return null;
    setPref(other);
    emit();
    return alt;
  }

  // いまのログイン先の保存庫（SK Hub Systems は Firestore、0F8 は 0F8 のデータ）
  async function store() {
    const s = await session();
    if (!s) return null;
    return s.kind === "sk" ? skStore() : of8;
  }

  return {
    appId: appId,
    available: available,
    ready: ready,
    session: session,
    profile: profile,
    headers: headers,
    headersFor: headersFor,
    login: login,
    logout: logout,
    fallback: fallback,
    store: store,
    onChange: function (callback) {
      const handler = function () { callback(); };
      window.addEventListener("zhibox-auth-change", handler);
      return function () { window.removeEventListener("zhibox-auth-change", handler); };
    }
  };
}
