// ポップアップのエントリ: 取得→ゲーム別集計→描画、キャッシュ/更新制御
import { fetchHistory, NotLoggedInError, RateLimitError } from "./src/steamHistory.js";
import { summarize, groupByAppid } from "./src/profit.js";
import { resolveAppNames } from "./src/appInfo.js";

const TX_KEY = "marketTransactions"; // 取得済み取引(差分取得の基準、全ゲーム分)
const LEGACY_TX_KEY = "tbhTransactions"; // 旧バージョン(TBH専用)の保存キー(移行用)
const LEGACY_TBH_APPID = 3678970; // 旧バージョンが唯一対象にしていたappid(移行時のタグ付け用)
// 全ゲームを対象にした全件走査が完了したか。
// v2: 履歴APIの移行(myhistory/render → market/actions)で取引IDの形式が変わったため、
// 旧IDの保存データと二重計上しないよう、新形式で全件取得し直す。
const SCANNED_KEY = "marketHistoryFullyScanned_v2";
const META_KEY = "marketMeta"; // { updatedAt }
const SELECTED_KEY = "selectedAppid"; // セレクトボックスで最後に選択したゲーム
const AUTO_REFRESH_MIN_INTERVAL_MS = 5 * 60 * 1000; // ポップアップを開いた時の自動更新の最小間隔(5分)

// 小数を持たない通貨（記号で簡易判定）
const ZERO_DECIMAL = ["¥", "円", "₩", "원"];

const $ = (id) => document.getElementById(id);
const els = {
  refresh: $("refresh"),
  openMarket: $("open-market"),
  openInventory: $("open-inventory"),
  openGameMarket: $("open-game-market"),
  progress: $("progress"),
  progressFill: $("progress-fill"),
  progressText: $("progress-text"),
  error: $("error"),
  errorText: $("error-text"),
  empty: $("empty"),
  gameSelect: $("game-select"),
  gameDetail: $("game-detail"),
  detailName: $("detail-name"),
  netProfit: $("net-profit-value"),
  buyTotal: $("buy-total"),
  sellNet: $("sell-net"),
  counts: $("counts"),
  calcNote: $("calc-note"),
  updatedAt: $("updated-at"),
};
// 現在表示中のデータ(選択切替時に再取得せずここから再描画する)
let currentGrouped = new Map();
let currentNames = {};
let selectedAppid = null;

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
  els.gameSelect.classList.toggle("hidden", state !== "summary");
  els.gameDetail.classList.toggle("hidden", state !== "summary");
  els.calcNote.classList.toggle("hidden", state !== "summary");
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

function gameLabel(appid) {
  return currentNames[appid] || `App ${appid}`;
}

// 選択中ゲームの詳細(収支/内訳)を描画する
function renderDetail(appid) {
  const txs = currentGrouped.get(appid) || [];
  const summary = summarize(txs);

  els.detailName.textContent = gameLabel(appid);
  els.netProfit.textContent = formatMoney(summary.netProfit, summary.currency, { signed: true });
  applyProfitClass(els.netProfit, summary.netProfit);
  els.buyTotal.textContent = formatMoney(summary.buyTotal, summary.currency);
  els.sellNet.textContent = formatMoney(summary.sellNet, summary.currency);
  els.counts.textContent = `${summary.buyCount} / ${summary.sellCount}`;
}

function selectGame(appid) {
  selectedAppid = appid;
  renderDetail(appid);
  chrome.storage.local.set({ [SELECTED_KEY]: appid }).catch(() => {
    /* 保存失敗は致命的でない */
  });
}

function optionLabel(appid) {
  const summary = summarize(currentGrouped.get(appid));
  const net = formatMoney(summary.netProfit, summary.currency, { signed: true });
  return `${gameLabel(appid)}  ${net}`;
}

// ゲーム選択セレクトボックスを描画する(appids: 取引件数の多い順)
function renderGameSelect(appids) {
  els.gameSelect.innerHTML = "";
  for (const appid of appids) {
    const option = document.createElement("option");
    option.value = String(appid);
    option.textContent = optionLabel(appid);
    els.gameSelect.appendChild(option);
  }
  els.gameSelect.value = String(selectedAppid);
}

// 取引のあった全ゲームを描画し、裏でゲーム名を解決して差し替える
async function renderGames(transactions, updatedAt) {
  if (transactions.length === 0) {
    show("empty");
    return;
  }

  currentGrouped = groupByAppid(transactions);
  // 取引件数が多い順(最も活発なゲームを上に)
  const appids = [...currentGrouped.keys()].sort((a, b) => currentGrouped.get(b).length - currentGrouped.get(a).length);

  // 前回選択していたゲームが今回も存在すればそれを維持、なければ先頭を選択
  if (!appids.includes(selectedAppid)) {
    selectedAppid = appids[0];
  }

  renderGameSelect(appids);
  renderDetail(selectedAppid);

  if (updatedAt) {
    const d = new Date(updatedAt);
    els.updatedAt.textContent = `最終更新: ${d.toLocaleString("ja-JP")}`;
  }

  show("summary");

  try {
    currentNames = await resolveAppNames(appids);
    renderGameSelect(appids);
    renderDetail(selectedAppid);
  } catch {
    /* 名前解決の失敗は致命的でない(App <appid> のまま表示) */
  }
}

function showError(message) {
  els.errorText.textContent = message;
  show("error");
}

async function loadMeta() {
  try {
    const data = await chrome.storage.local.get(META_KEY);
    return data[META_KEY] || null;
  } catch {
    return null;
  }
}

async function loadScanned() {
  try {
    const data = await chrome.storage.local.get(SCANNED_KEY);
    return !!data[SCANNED_KEY];
  } catch {
    return false;
  }
}

async function loadSelected() {
  try {
    const data = await chrome.storage.local.get(SELECTED_KEY);
    return typeof data[SELECTED_KEY] === "number" ? data[SELECTED_KEY] : null;
  } catch {
    return null;
  }
}

// 保存済み取引(新しい順)を読み込む。旧バージョン(TBH専用)のデータがあれば新形式に移行する。
async function loadTransactions() {
  try {
    const data = await chrome.storage.local.get([TX_KEY, LEGACY_TX_KEY]);
    if (Array.isArray(data[TX_KEY])) return data[TX_KEY];

    if (Array.isArray(data[LEGACY_TX_KEY])) {
      // 旧バージョンはTBHのみを抽出していたため、appidを補って引き継ぐ
      const migrated = data[LEGACY_TX_KEY].map((tx) => ({ ...tx, appid: LEGACY_TBH_APPID }));
      await chrome.storage.local.set({ [TX_KEY]: migrated });
      await chrome.storage.local.remove(LEGACY_TX_KEY);
      return migrated;
    }
  } catch {
    /* 読み込み失敗時は空扱い */
  }
  return [];
}

async function saveState(transactions, scanned) {
  const meta = { updatedAt: Date.now() };
  try {
    await chrome.storage.local.set({ [TX_KEY]: transactions, [META_KEY]: meta, [SCANNED_KEY]: scanned });
  } catch {
    /* 保存失敗は致命的でない */
  }
  return meta;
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
    const known = await loadTransactions();
    const scanned = await loadScanned();

    // 未走査(初回、または旧バージョンからの移行直後で他ゲーム分が未取得)なら
    // knownIds を空にして全件取得し、取りこぼしを防ぐ
    const knownIds = scanned ? new Set(known.map((tx) => tx.id).filter(Boolean)) : new Set();
    const { transactions: fresh } = await fetchHistory({ knownIds, onProgress: setProgress });

    // 全件走査時は fresh が全ゲーム分の完全なデータなのでそのまま採用
    const merged = scanned
      ? fresh.concat(known.filter((tx) => !fresh.some((f) => f.id && f.id === tx.id)))
      : fresh;

    const { updatedAt } = await saveState(merged, true);
    await renderGames(merged, updatedAt);
  } catch (e) {
    if (e instanceof NotLoggedInError || e instanceof RateLimitError) {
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
  const [cachedTx, meta, scanned, selected] = await Promise.all([
    loadTransactions(),
    loadMeta(),
    loadScanned(),
    loadSelected(),
  ]);
  selectedAppid = selected;

  if (cachedTx.length > 0) {
    // キャッシュを即時表示し、裏で最新を取得
    await renderGames(cachedTx, meta?.updatedAt);
    // 走査済みで直近に更新していれば、自動更新はスキップしてリクエストを節約する(手動「更新」は常に実行可能)
    const fresh = scanned && meta?.updatedAt && Date.now() - meta.updatedAt < AUTO_REFRESH_MIN_INTERVAL_MS;
    if (fresh) return;
    // 未走査(旧バージョンからの移行直後等)は全件取得になり時間がかかるため進捗を表示する
    refresh({ showProgress: !scanned });
  } else {
    refresh({ showProgress: true });
  }
}

// ログイン中ユーザー自身の Steam ID が不明でも "/my/" が自分のプロフィールへ解決してくれる
function inventoryUrl(appid) {
  return `https://steamcommunity.com/my/inventory/#${appid}`;
}

function gameMarketUrl(appid) {
  return `https://steamcommunity.com/market/search?appid=${appid}`;
}

els.refresh.addEventListener("click", () => refresh({ showProgress: true }));
els.gameSelect.addEventListener("change", () => selectGame(Number(els.gameSelect.value)));
els.openMarket.addEventListener("click", () => {
  chrome.tabs.create({ url: "https://steamcommunity.com/market/" });
});
els.openInventory.addEventListener("click", () => {
  if (selectedAppid == null) return;
  chrome.tabs.create({ url: inventoryUrl(selectedAppid) });
});
els.openGameMarket.addEventListener("click", () => {
  if (selectedAppid == null) return;
  chrome.tabs.create({ url: gameMarketUrl(selectedAppid) });
});
// module スクリプトは defer 実行され DOM 解析後に走るため直接初期化
init();
