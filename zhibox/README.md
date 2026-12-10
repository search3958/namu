# Zhibox 系列のログイン（SK Hub Systems ＋ 0F8 の二重・独立）

Zhibox 系列のうち、Web でアカウントを使う 2 つが対象です。

- Zhibox 要約（`zhibox/summary/`）
- ZhiSight 統計（`zhibox/sight/`）

## 方針

1. **SK Hub Systems アカウントでログイン**（これまでのログイン）と、
   **0F8 アカウントでログイン**を、それぞれ独立して使えるようにする。
   ログインの画面・アカウントの表示に、両方のボタンが出る。
2. **どちらかが落ちていても、もう片方で動くこと。**
   - SK Hub Systems（sk-hub.jp）につながらない → 0F8 のボタンだけでログインできる。
   - 0F8 につながらない → SK Hub Systems のボタンだけでログインできる。
   - ログイン済みの側で API が 401・通信失敗になったら、もう片方のログインで一度だけ試す。
3. **既存の 0F8 の依存は切らない。** 0F8 の Cookie・データ（アプリ一覧 `zs1_apps` など）をそのまま使う。
4. **Zhibox 系列だけ。** 記録メモ・SaeTab など他のアプリは、これまでどおり SK Hub Systems のログインだけ。
   共通部品（`https://sk-hub.jp/assets/hub/sk-store.js` など）は変更しない。

## 仕組み

`zhibox/auth.js` が両方のログインをまとめます。Zhibox の 2 ページだけがこのファイルを読み込みます。

```
zhiboxAuth(appId)   // appId は SK Hub Systems の連携の名前（zhiboxsummary / zhisight）
  .ready()          // 両方の読み込みが終わるまで待つ（片方が落ちていても返る。最大 8 秒）
  .available        // { sk: true/false, of8: true/false }
  .session()        // { kind: "sk" | "of8", token, ... } | null（通信しない）
  .profile()        // { kind, account, raw }（表示用の名前など。0F8 は 5 分だけ覚える）
  .headers()        // API に付けるヘッダー
  .login("sk" | "of8") / .logout()
  .fallback()       // いまのログイン先が使えないときに、もう片方へ切り替える
  .store()          // いまのログイン先の保存庫（getItem / setItem）
```

| ログイン先 | 読み込むもの | API に付けるヘッダー |
| --- | --- | --- |
| SK Hub Systems | `https://sk-hub.jp/assets/hub/sk-login.js`・`sk-store.js`（Firebase の ID トークン） | `Authorization: Bearer <ID トークン>` ＋ `X-SK-Auth: firebase` |
| 0F8 | `https://search3958.github.io/frameworks/client-service.js`（0F8 の Cookie） | `Authorization: Bearer <0F8 のトークン>` ＋ `X-OF8-Signature: <署名>` |

## 0F8 の仕様（準拠先）

Sentaro さんのサポート欄の **0F8 Account Client Service v2** にそのまま準拠しています（独自実装はしない）。

- クライアント: `https://search3958.github.io/frameworks/client-service.js`
  （原本は `search3958/support` の `accounts/client-service.js`）
- ログイン画面: `https://search3958.github.io/support/accounts/account-login.html`
  （`?origin=<呼び出し元>&state=<乱数>` を開き、`OF8_AUTH_RESULT` / version 2 を postMessage で受け取る）
- 受け取るもの: `accessToken`・`signature`・`dataAccessKey`・`account`
- 保存先: Cookie `__Host-of8_access_token` / `__Host-of8_access_signature`
  （旧 `of8_access_token` / `of8_access_signature` も読む）
- API: `https://sentaro-0f8-accounts.takesen2278.workers.dev`（`/v1/account/info` など）

## サーバー側（Worker）で必要なこと

Zhibox 要約の Worker（`zhibao-summary.takesen2278.workers.dev`）は、画面から次のヘッダーを受け取ります。

- 0F8: `Authorization`・`X-OF8-Signature` — これまでどおり。
- SK Hub Systems: `Authorization`・`X-SK-Auth` — `X-SK-Auth: firebase` のときは Firebase（`y-filter-systems`）の ID トークンを確かめ、
  `accounts/{uid}.services.zhiboxsummary` の連携を確認する（`zhibox/summary/WORKER.md`）。
  **CORS の `Access-Control-Allow-Headers` に `X-SK-Auth` を足す**必要があります（いまの本番は未反映で、
  ブラウザーの事前確認（preflight）で止まります。その場合も 0F8 のログインは通ります）。

ZhiSight 統計の Worker（`zhisight.takesen2278.workers.dev`）はアプリごとのアクセスキーで認証するため、
ログイン先（SK Hub Systems / 0F8）を変えてもサーバー側の変更は要りません。アプリ一覧の保存先だけが変わります。
