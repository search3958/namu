const DATA_DIR = 'data';
const HISTORY_KEY = 'viewHistory';
const HISTORY_MAX = 10;

// index.yaml を読み込み、id順の配列にして返す
async function loadProducts() {
  const res = await fetch(`${DATA_DIR}/index.yaml`);
  if (!res.ok) throw new Error(`index.yaml の読み込みに失敗 (${res.status})`);

  const obj = jsyaml.load(await res.text()) || {};

  return Object.entries(obj)
    .filter(([, v]) => v)                       // 空エントリを除外
    .map(([id, v]) => ({
      id: String(id),
      name: v.name ?? '',
      summary: v.summary ?? '',
      price: v.price ?? 0,
      image: v.image,
      imageUrl: `${DATA_DIR}/${id}/${v.image}`,
    }))
    .sort((a, b) => Number(a.id) - Number(b.id));
}

// 閲覧履歴（新しい順）
function getHistory() {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY)) || [];
  } catch {
    return [];
  }
}

function addHistory(id) {
  const history = getHistory().filter(x => x !== id);
  history.unshift(id);
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, HISTORY_MAX)));
}

// 商品カードのHTML
function cardHTML(p) {
  return `
    <a class="card" href="details.html?id=${encodeURIComponent(p.id)}">
      <div class="card-image"><img src="${escapeHTML(p.imageUrl)}" alt="${escapeHTML(p.name)}" loading="lazy"></div>
      <div class="card-body">
        <p class="card-name">${escapeHTML(p.name)}</p>
        <p class="card-price">${formatPrice(p.price)}</p>
      </div>
    </a>`;
}

function formatPrice(price) {
  return `¥${Number(price).toLocaleString('ja-JP')}`;
}

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function escapeHTML(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}