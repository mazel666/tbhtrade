// Steam マーケット履歴(render API)の取得と results_html のパース
import { parseAmount, TBH_APPID } from "./profit.js";

const RENDER_URL = "https://steamcommunity.com/market/myhistory/render/";
const PAGE_COUNT = 500; // 1ページあたり取得件数（実際に返る pagesize で前進するためクランプされても安全）
const PAGE_DELAY_MS = 350; // レート制限対策のページ間ディレイ

export class NotLoggedInError extends Error {
  constructor(message = "Steam にログインしていないか、履歴を取得できませんでした。") {
    super(message);
    this.name = "NotLoggedInError";
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(start, count) {
  const url = `${RENDER_URL}?query=&start=${start}&count=${count}&norender=0`;
  const res = await fetch(url, {
    credentials: "include",
    headers: { Accept: "application/json, text/javascript, */*; q=0.01" },
  });
  if (!res.ok) {
    throw new NotLoggedInError(`履歴の取得に失敗しました (HTTP ${res.status})。`);
  }
  let json;
  try {
    json = await res.json();
  } catch (e) {
    // ログインページ等、JSON でない応答
    throw new NotLoggedInError();
  }
  if (!json || json.success !== true) {
    throw new NotLoggedInError();
  }
  return json;
}

// hover バインドから container要素id -> appid のマップを作る
function buildAppidMap(json) {
  const map = new Map();
  const re = /CreateItemHoverFromContainer\(\s*[\w$]+\s*,\s*'([^']+)'\s*,\s*(\d+)\s*,\s*'(\d+)'\s*,\s*'(\d+)'/g;
  const sources = [];
  if (typeof json.hovers === "string") sources.push(json.hovers);
  if (typeof json.results_html === "string") sources.push(json.results_html);
  for (const src of sources) {
    let m;
    while ((m = re.exec(src)) !== null) {
      map.set(m[1], parseInt(m[2], 10)); // containerId -> appid
    }
  }
  return map;
}

/**
 * 1ページ分の results_html をパースし、TBH の売買取引を抽出する。
 * 戻り値: { transactions: [...], rowCount: number }
 */
export function parsePage(json) {
  const appidMap = buildAppidMap(json);
  const doc = new DOMParser().parseFromString(json.results_html || "", "text/html");
  const rows = doc.querySelectorAll(".market_listing_row");
  const transactions = [];

  for (const row of rows) {
    // この行のアイテムの appid を特定
    let appid = null;
    const imgEl = row.querySelector('[id$="_image"]');
    if (imgEl && appidMap.has(imgEl.id)) {
      appid = appidMap.get(imgEl.id);
    } else if (row.id && appidMap.has(`${row.id}_image`)) {
      appid = appidMap.get(`${row.id}_image`);
    }
    if (appid !== TBH_APPID) continue;

    // 取得(+)=購入 / 放出(-)=売却。空(リスティング/キャンセル等)は除外
    const glText = (row.querySelector(".market_listing_gainorloss")?.textContent || "").trim();
    let type = null;
    if (glText.includes("+")) type = "buy";
    else if (glText.includes("-")) type = "sell";
    if (!type) continue;

    // 価格(空の行は売買ではないので除外)
    const priceText = (row.querySelector(".market_listing_price")?.textContent || "").trim();
    const parsed = parseAmount(priceText);
    if (!parsed || parsed.value <= 0) continue;

    const name = (row.querySelector(".market_listing_item_name")?.textContent || "").trim();
    transactions.push({ type, amount: parsed.value, currency: parsed.currency, name });
  }

  return { transactions, rowCount: rows.length };
}

/**
 * 全履歴をページングで取得し、TBH の売買取引を集約する。
 * onProgress(loaded, total) で進捗通知。
 * 戻り値: { transactions: [...], totalRows: number }
 */
export async function fetchAllHistory({ onProgress } = {}) {
  let start = 0;
  let totalRows = 0;
  const transactions = [];

  // 最初のページで total_count を把握
  // 安全のため最大ページ数に上限を設ける(無限ループ防止)
  const MAX_PAGES = 1000;
  for (let page = 0; page < MAX_PAGES; page++) {
    const json = await fetchPage(start, PAGE_COUNT);
    totalRows = json.total_count || 0;

    const { transactions: txs, rowCount } = parsePage(json);
    transactions.push(...txs);

    // 実際に返ってきた件数で前進(count がクランプされても取りこぼさない)
    const advanced = json.pagesize > 0 ? json.pagesize : rowCount;
    start += advanced;

    if (typeof onProgress === "function") {
      onProgress(Math.min(start, totalRows), totalRows);
    }

    if (advanced <= 0) break;
    if (start >= totalRows) break;
    await delay(PAGE_DELAY_MS);
  }

  return { transactions, totalRows };
}
