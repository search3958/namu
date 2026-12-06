# Worker（zhibao-summary）の変更: SK Hub Systems アカウントでの認証

画面（app.js）は、0F8 のトークンの代わりに、次のヘッダーを送ります。

```
Authorization: Bearer <Firebase の ID トークン>
X-SK-Auth: firebase
```

Worker 側で、`X-SK-Auth: firebase` のときは、次の 2 つを確かめてください（0F8 の確認は今までどおり残せます）。

1. ID トークンの検証（Firebase プロジェクト `y-filter-systems`）
2. このアプリと連携しているか（`accounts/{uid}.services.zhiboxsummary` があるか）

利用回数（月 10 回）は、`uid` ごとに数えてください（0F8 の ID とは別の ID になります）。

```js
const PROJECT = "y-filter-systems";
const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// 検証に通れば { uid }、だめなら null
async function verifyFirebase(idToken) {
  const [h, p, s] = idToken.split(".");
  if (!s) return null;
  const header = JSON.parse(new TextDecoder().decode(b64(h)));
  const claims = JSON.parse(new TextDecoder().decode(b64(p)));
  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== "RS256" || claims.aud !== PROJECT || claims.iss !== "https://securetoken.google.com/" + PROJECT
      || !claims.sub || claims.exp <= now || claims.iat > now + 60) return null;
  const jwk = (await (await fetch(JWKS_URL, { cf: { cacheTtl: 3600 } })).json()).keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64(s), new TextEncoder().encode(h + "." + p));
  return ok ? { uid: claims.sub } : null;
}

// 本人の ID トークンで、本人のアカウントの連携を読む（Firestore のルールで、本人だけが読める）
async function isConnected(idToken, uid) {
  const res = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/accounts/${uid}`, {
    headers: { Authorization: "Bearer " + idToken }
  });
  if (!res.ok) return false;
  return !!(await res.json()).fields?.services?.mapValue?.fields?.zhiboxsummary;
}
```

CORS の `Access-Control-Allow-Headers` に `X-SK-Auth` を足してください。
