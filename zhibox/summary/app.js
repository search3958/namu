(function () {
  "use strict";

  // Worker の URL（ローカル検証時は wrangler dev の http://localhost:8787 に変更）
  var API_BASE = "https://zhibao-summary.takesen2278.workers.dev";

  var MONTHLY_LIMIT = 10;
  var MAX_INPUT_CHARS = 18000;

  // SK Hub Systems アカウントと 0F8 アカウントの二重ログイン（Zhibox 系列だけ）。
  // sk-hub.jp が落ちていても 0F8 で、0F8 が落ちていても SK Hub Systems で、それぞれ独立して使える。
  // アプリ名 "zhiboxsummary"（SK Hub Systems の連携の確認が出る名前）
  var AUTH = null;
  var AUTH_READY = import("../auth.js")
    .then(function (m) {
      AUTH = m.zhiboxAuth("zhiboxsummary");
      return AUTH.ready();
    })
    .catch(function (e) {
      console.warn("[zhibox-summary] ログイン機能を読み込めませんでした", e);
      return null;
    });

  var mode = "text";
  var lastMarkdown = "";
  var loggedIn = false;
  var lastUsage = null;
  var loginInProgress = false;
  var authKind = ""; // いま使っているログイン先（"sk" | "of8"）

  function $(sel) {
    return document.querySelector(sel);
  }

  var els = {
    loginBtn: $("#login-btn"),
    of8LoginBtn: $("#of8-login-btn"),
    skAccount: $("#sk-account"),
    of8Account: $("#of8-account"),
    of8AccountName: $("#of8-account-name"),
    of8Logout: $("#of8-logout"),
    authNote: $("#auth-note"),
    usage: $("#usage"),
    tabs: document.querySelectorAll(".mode-tab"),
    urlInput: $("#url-input"),
    textInput: $("#text-input"),
    counter: $("#char-counter"),
    sendBtn: $("#send-btn"),
    status: $("#status"),
    error: $("#error"),
    result: $("#result"),
    resultBody: $("#result-body"),
    resultNotice: $("#result-notice"),
    copyBtn: $("#copy-btn"),
    downloadBtn: $("#download-btn")
  };

  if (window.DOMPurify) {
    DOMPurify.addHook("afterSanitizeAttributes", function (node) {
      if (node.tagName === "A") {
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");
      }
    });
  }

  /* ---------------- 認証（SK Hub Systems または 0F8 の ID を Worker へ送る） ---------------- */

  function isAuthError(err) {
    return !!err && (err.status === 401 || err.status === 403 || err.network === true);
  }

  function send(path, body, headers) {
    var isPost = body !== undefined;
    var h = Object.assign({}, headers || {});
    h["Accept"] = "application/json";
    if (isPost) h["Content-Type"] = "application/json";
    return fetch(API_BASE + path, {
      method: isPost ? "POST" : "GET",
      headers: h,
      body: isPost ? JSON.stringify(body) : undefined,
      credentials: "omit",
      mode: "cors"
    }).then(
      function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            if (!res.ok) {
              var err = new Error(data.error || "通信エラー（" + res.status + "）");
              err.status = res.status;
              throw err;
            }
            return data;
          });
      },
      function (e) {
        var err = new Error("サーバーに接続できません");
        err.network = true;
        err.cause = e;
        throw err;
      }
    );
  }

  /* ---------------- API（Worker へクロスオリジン通信） ---------------- */

  // いまのログイン先（SK Hub Systems / 0F8）で送る。401・通信失敗なら、もう片方のログイン先で一度だけ試す
  function api(path, body) {
    if (!AUTH) return Promise.reject(new Error("ログイン機能を読み込めませんでした"));
    return AUTH.headers()
      .then(function (headers) {
        return send(path, body, headers);
      })
      .catch(function (err) {
        if (!isAuthError(err)) throw err;
        return AUTH.fallback().then(function (alt) {
          if (!alt) throw err;
          authKind = alt.kind;
          return send(path, body, AUTH.headersFor(alt));
        });
      });
  }

  /* ---------------- 文字数・表示 ---------------- */

  function charLen(s) {
    return Array.from(s).length;
  }

  function fmt(n) {
    return n.toLocaleString("ja-JP");
  }

  function setError(msg) {
    els.error.textContent = msg || "";
  }

  function setStatus(msg) {
    els.status.textContent = msg || "";
  }

  function setBusy(busy, msg) {
    els.sendBtn.disabled = busy;
    setStatus(msg);
  }

  // 利用回数の表示（プログレスバー）
  function renderUsage() {
    if (!loggedIn) {
      els.usage.textContent = "ログインすると月" + MONTHLY_LIMIT + "回まで要約できます（SK Hub Systems ・ 0F8 のどちらでも）";
      els.usage.classList.remove("has-bar");
      return;
    }
    if (lastUsage) {
      var limit = lastUsage.limit || MONTHLY_LIMIT;
      var used = Math.max(0, limit - lastUsage.remaining);
      var pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
      els.usage.classList.add("has-bar");
      els.usage.innerHTML = "";
      var bar = document.createElement("div");
      bar.className = "usage-bar";
      var fill = document.createElement("div");
      fill.className = "usage-bar-fill";
      fill.style.width = pct + "%";
      bar.appendChild(fill);
      var label = document.createElement("span");
      label.textContent = "今月の残り " + lastUsage.remaining + " / " + limit + " 回";
      els.usage.appendChild(label);
      els.usage.appendChild(bar);
    } else {
      els.usage.classList.remove("has-bar");
      els.usage.textContent = "";
    }
  }

  function setLoggedIn(me, kind) {
    loggedIn = true;
    authKind = kind;
    lastUsage = me.usage || null;
    els.skAccount.hidden = kind !== "sk";
    els.of8Account.hidden = kind !== "of8";
    if (kind === "sk") updateAccountUI();
    if (kind === "of8") updateOf8AccountUI();
    renderAuthUI();
    renderUsage();
  }

  function setLoggedOut() {
    loggedIn = false;
    authKind = "";
    lastUsage = null;
    els.skAccount.hidden = true;
    els.skAccount.account = null;
    els.of8Account.hidden = true;
    renderAuthUI();
    renderUsage();
  }

  // ログインのボタン（使えるログイン先だけ出す。片方が落ちていれば、その旨を出す）
  function renderAuthUI() {
    if (!AUTH) {
      els.loginBtn.hidden = true;
      els.of8LoginBtn.hidden = true;
      els.authNote.hidden = true;
      return;
    }
    els.loginBtn.hidden = loggedIn || !AUTH.available.sk;
    els.of8LoginBtn.hidden = loggedIn || !AUTH.available.of8;

    var notes = [];
    if (!AUTH.available.sk && AUTH.available.of8) notes.push("SK Hub Systems に接続できないため、0F8 でログインできます。");
    if (!AUTH.available.of8 && AUTH.available.sk) notes.push("0F8 に接続できないため、SK Hub Systems でログインしてください。");
    if (!AUTH.available.sk && !AUTH.available.of8) notes.push("ログインできません（SK Hub Systems・0F8 のどちらにも接続できませんでした）。");

    els.authNote.textContent = loggedIn ? "" : notes.join(" ");
    els.authNote.hidden = loggedIn || notes.length === 0;
  }

  /* ---------------- アカウントのカード ---------------- */

  function updateAccountUI() {
    if (!AUTH) return;
    AUTH.session()
      .then(function (s) {
        var a = s && s.account;
        var name = (a && (a.name || a.email)) || "アカウント";
        els.skAccount.account = a ? { name: name, email: a.email || "", photo: a.photoURL || "", letter: name.charAt(0).toUpperCase(), services: ["zhiboxsummary"] } : null;
      })
      .catch(function () {
        els.skAccount.account = { name: "アカウント", letter: "A", services: ["zhiboxsummary"] };
      });
  }

  // 0F8 でログインしているときの名前（SK Hub Systems のカードとは別に出す）
  function updateOf8AccountUI() {
    els.of8AccountName.textContent = "0F8 アカウント";
    if (!AUTH) return;
    AUTH.profile()
      .then(function (p) {
        var a = p && p.account;
        var name = (a && (a.name || a.id)) || "";
        if (name) els.of8AccountName.textContent = name;
      })
      .catch(function () {});
  }

  /* ---------------- 起動時の状態判定 ---------------- */

  // fromLogin: ログイン直後の確認なら、失敗理由を画面に出す
  function boot(fromLogin) {
    return AUTH_READY.then(function () {
      if (!AUTH) {
        setLoggedOut();
        setError("ログイン機能を読み込めませんでした");
        return;
      }
      return AUTH.session().then(async function (s) {
        if (!s) {
          setLoggedOut();
          if (fromLogin) setError("ログインを確認できませんでした");
          return;
        }
        authKind = s.kind;
        // 0F8 のトークンは、必要なら client-service.js がこの通信のなかで更新する（有効期限が近いとき）
        if (s.kind === "of8") await AUTH.profile();
        return api("/api/me").then(
          function (me) {
            setLoggedIn(me, authKind);
          },
          function (err) {
            setLoggedOut();
            if (err.status === 401) {
              if (fromLogin) {
                setError(
                  "ログインを確認できませんでした：" + err.message +
                    (AUTH.available.of8 ? "（0F8 でもログインできます）" : "")
                );
              }
            } else {
              setError("サーバーに接続できません：" + err.message);
            }
          }
        );
      });
    });
  }

  /* ---------------- ログイン / ログアウト（SK Hub Systems アカウント と 0F8） ---------------- */

  function doLogin(kind) {
    setError("");
    if (loginInProgress || !AUTH) return;

    loginInProgress = true;
    els.loginBtn.disabled = true;
    els.of8LoginBtn.disabled = true;

    // クリックの中で直接呼ぶ（ポップアップブロック対策）
    AUTH.login(kind)
      .then(function () {
        return boot(true);
      })
      .catch(function (err) {
        if (err && err.code === "sk/rp-cancelled") return;
        if (err && err.code === "sk/rp-blocked") {
          setError("ログインのウィンドウを開けませんでした。ポップアップを許可してください。");
          return;
        }
        setError(err && err.message ? err.message : "ログインに失敗しました");
      })
      .then(function () {
        loginInProgress = false;
        els.loginBtn.disabled = false;
        els.of8LoginBtn.disabled = false;
      });
  }

  els.loginBtn.addEventListener("click", function () {
    doLogin("sk");
  });

  els.of8LoginBtn.addEventListener("click", function () {
    doLogin("of8");
  });

  function logout() {
    var finish = function () {
      lastMarkdown = "";
      els.result.hidden = true;
      setError("");
      setLoggedOut();
    };
    // 片方からログアウトしても、もう片方のログインが残っていれば、そのまま使えるようにする
    (AUTH ? AUTH.logout() : Promise.resolve()).then(finish, finish).then(function () { return boot(); });
  }

  els.skAccount.addEventListener("sk-account-logout", logout);
  els.of8Logout.addEventListener("click", logout);

  /* ---------------- 入力UI ---------------- */

  els.tabs.forEach(function (btn) {
    btn.addEventListener("click", function () {
      mode = btn.getAttribute("data-mode");

      els.tabs.forEach(function (b) {
        var on = b === btn;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
      });

      var isText = mode === "text";
      els.urlInput.hidden = isText;
      els.textInput.hidden = !isText;
      els.counter.hidden = !isText;
      setError("");
      if (isText) {
        els.textInput.focus();
      } else {
        els.urlInput.focus();
      }
    });
  });

  function updateCounter() {
    var n = charLen(els.textInput.value);
    els.counter.textContent = fmt(n) + " / " + fmt(MAX_INPUT_CHARS);
    els.counter.classList.toggle("over", n > MAX_INPUT_CHARS);
  }

  els.textInput.addEventListener("input", updateCounter);

  els.urlInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter") summarize();
  });

  els.textInput.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) summarize();
  });

  /* ---------------- 要約 ---------------- */

  function summarize() {
    if (els.sendBtn.disabled) return;
    setError("");

    var payload;

    if (mode === "url") {
      var url = els.urlInput.value.trim();
      if (!url) {
        setError("URLを入力してください");
        return;
      }
      payload = { mode: "url", url: url };
    } else {
      var text = els.textInput.value;
      if (!text.trim()) {
        setError("文章を入力してください");
        return;
      }
      if (charLen(text) > MAX_INPUT_CHARS) {
        setError(fmt(MAX_INPUT_CHARS) + "文字以内で入力してください");
        return;
      }
      payload = { mode: "text", text: text };
    }

    setBusy(true, mode === "url" ? "ページを取得して要約中…" : "要約中…");

    api("/api/summarize", payload)
      .then(function (data) {
        renderResult(data);
        if (data.usage) {
          lastUsage = data.usage;
          renderUsage();
        }
      })
      .catch(function (err) {
        if (err.status === 401) {
          setLoggedOut();
          setError("要約するにはログインしてください");
        } else if (err.status === 429) {
          lastUsage = { remaining: 0, limit: MONTHLY_LIMIT };
          renderUsage();
          setError(err.message);
        } else {
          setError(err.message);
        }
      })
      .then(function () {
        setBusy(false, "");
      });
  }

  els.sendBtn.addEventListener("click", summarize);

  /* ---------------- 結果描画 ---------------- */

  function renderResult(data) {
    lastMarkdown = data.summary;

    // Markdown → HTML → サニタイズ（LLM出力・取得ページ由来の内容は信頼しない）
    var html = marked.parse(data.summary, { gfm: true, breaks: true });

    els.resultBody.innerHTML = DOMPurify.sanitize(html, {
      ADD_TAGS: ["input"],
      ADD_ATTR: ["checked", "disabled", "type"]
    });

    // コードハイライト
    els.resultBody.querySelectorAll("pre code").forEach(function (block) {
      hljs.highlightElement(block);
    });

    // 数式（KaTeX）
    renderMathInElement(els.resultBody, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "$", right: "$", display: false }
      ],
      throwOnError: false,
      ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code"]
    });

    var notes = [];
    if (data.truncated) {
      notes.push("本文が1.8万文字を超えたため、先頭部分のみを要約しています。");
    }
    if (data.finishReason === "length") {
      notes.push("出力が上限に達したため、途中で切れている可能性があります。");
    }
    els.resultNotice.textContent = notes.join(" ");
    els.resultNotice.hidden = notes.length === 0;

    els.result.hidden = false;
    els.result.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /* ---------------- コピー / 保存 ---------------- */

  function flash(btn, text) {
    var orig = btn.textContent;
    btn.textContent = text;
    setTimeout(function () {
      btn.textContent = orig;
    }, 1500);
  }

  els.copyBtn.addEventListener("click", function () {
    if (!navigator.clipboard) {
      flash(els.copyBtn, "コピー非対応");
      return;
    }
    navigator.clipboard.writeText(lastMarkdown).then(
      function () {
        flash(els.copyBtn, "コピーしました");
      },
      function () {
        flash(els.copyBtn, "コピー失敗");
      }
    );
  });

  els.downloadBtn.addEventListener("click", function () {
    var blob = new Blob([lastMarkdown], { type: "text/markdown;charset=utf-8" });
    var a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "summary-" + new Date().toISOString().slice(0, 10) + ".md";
    a.click();
    setTimeout(function () {
      URL.revokeObjectURL(a.href);
    }, 1000);
  });

  /* ---------------- 初期化 ---------------- */

  updateCounter();
  renderUsage();
  boot();
})();