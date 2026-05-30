// ポップアップのエントリ: 取得→集計→描画、キャッシュ/更新制御
import { fetchAllHistory, NotLoggedInError } from "./src/steamHistory.js";
import { summarize } from "./src/profit.js";

const CACHE_KEY = "tbhSummary";

// 小数を持たない通貨（記号で簡易判定）
const ZERO_DECIMAL = ["¥", "円", "₩", "원"];

const $ = (id) => document.getElementById(id);
const els = {
  refresh: $("refresh"),
  progress: $("progress"),
  progressFill: $("progress-fill"),
  progressText: $("progress-text"),
  error: $("error"),
  errorText: $("error-text"),
  empty: $("empty"),
  summary: $("summary"),
  netProfit: $("net-profit-value"),
  buyTotal: $("buy-total"),
  sellGross: $("sell-gross"),
  sellNet: $("sell-net"),
  grossProfit: $("gross-profit"),
  counts: $("counts"),
  note: document.querySelector(".note"),
  updatedAt: $("updated-at"),
};

function formatMoney(value, currency, { signed = false } = {}) {
  const zeroDec = ZERO_DECIMAL.some((c) => (currency || "").includes(c));
  const abs = Math.abs(value);
  const num = zeroDec
    ? Math.round(abs).toLocaleString("ja-JP")
    : abs.toLocaleString("ja-JP", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = signed ? (value > 0 ? "+" : value < 0 ? "-" : "") : value < 0 ? "-" : "";
  const sym = currency || "";
  return `${sign}${sym}${num}`;
}

function show(state) {
  // state: "progress" | "error" | "empty" | "summary" | null
  els.progress.classList.toggle("hidden", state !== "progress");
  els.error.classList.toggle("hidden", state !== "error");
  els.empty.classList.toggle("hidden", state !== "empty");
  els.summary.classList.toggle("hidden", state !== "summary");
}

function setProgress(loaded, total) {
  const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
  els.progressFill.style.width = `${pct}%`;
  els.progressText.textContent = `履歴を取得中… ${loaded} / ${total || "?"} 件`;
}

function applyProfitClass(el, value) {
  el.classList.remove("pos", "neg");
  if (value > 0) el.classList.add("pos");
  else if (value < 0) el.classList.add("neg");
}

function renderSummary(summary, updatedAt) {
  const cur = summary.currency;
  if (summary.buyCount === 0 && summary.sellCount === 0) {
    show("empty");
    return;
  }

  els.netProfit.textContent = formatMoney(summary.netProfit, cur, { signed: true });
  applyProfitClass(els.netProfit, summary.netProfit);

  els.buyTotal.textContent = formatMoney(summary.buyTotal, cur);
  els.sellGross.textContent = formatMoney(summary.sellGross, cur);
  els.sellNet.textContent = formatMoney(summary.sellNet, cur);

  els.grossProfit.textContent = formatMoney(summary.grossProfit, cur, { signed: true });
  applyProfitClass(els.grossProfit, summary.grossProfit);

  els.counts.textContent = `${summary.buyCount} / ${summary.sellCount}`;

  if (updatedAt) {
    const d = new Date(updatedAt);
    els.updatedAt.textContent = `最終更新: ${d.toLocaleString("ja-JP")}`;
  }

  show("summary");
}

function showError(message) {
  els.errorText.textContent = message;
  show("error");
}

async function loadCache() {
  try {
    const data = await chrome.storage.local.get(CACHE_KEY);
    return data[CACHE_KEY] || null;
  } catch {
    return null;
  }
}

async function saveCache(summary) {
  const payload = { summary, updatedAt: Date.now() };
  try {
    await chrome.storage.local.set({ [CACHE_KEY]: payload });
  } catch {
    /* 保存失敗は致命的でない */
  }
  return payload;
}

let isFetching = false;

async function refresh({ showProgress }) {
  if (isFetching) return;
  isFetching = true;
  els.refresh.disabled = true;
  if (showProgress) {
    show("progress");
    setProgress(0, 0);
  }

  try {
    const { transactions } = await fetchAllHistory({ onProgress: setProgress });
    const summary = summarize(transactions);
    const { updatedAt } = await saveCache(summary);
    renderSummary(summary, updatedAt);
  } catch (e) {
    if (e instanceof NotLoggedInError) {
      showError(e.message);
    } else {
      console.error(e);
      showError(`エラーが発生しました: ${e.message || e}`);
    }
  } finally {
    isFetching = false;
    els.refresh.disabled = false;
  }
}

async function init() {
  const cached = await loadCache();
  if (cached && cached.summary) {
    // キャッシュを即時表示し、裏で最新を取得
    renderSummary(cached.summary, cached.updatedAt);
    refresh({ showProgress: false });
  } else {
    refresh({ showProgress: true });
  }
}

els.refresh.addEventListener("click", () => refresh({ showProgress: true }));
// module スクリプトは defer 実行され DOM 解析後に走るため直接初期化
init();
