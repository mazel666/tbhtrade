// Steam マーケット履歴(render API)の取得と results_html のパース
import { parseAmount } from "./profit.js";

const RENDER_URL = "https://steamcommunity.com/market/myhistory/render/";
const PAGE_COUNT = 100; // 1ページあたり取得件数（控えめにしてレート制限を避ける）
const PAGE_DELAY_MS = 1000; // レート制限対策のページ間ディレイ
const MAX_RETRIES = 4; // 429/一時エラー時の最大リトライ回数
const BASE_BACKOFF_MS = 2000; // 指数バックオフの基準値

export class NotLoggedInError extends Error {
  constructor(message = "Steam にログインしていないか、履歴を取得できませんでした。") {
    super(message);
    this.name = "NotLoggedInError";
  }
}

export class RateLimitError extends Error {
  constructor(message = "Steam のレート制限に達しました。しばらく待ってから再試行してください。") {
    super(message);
    this.name = "RateLimitError";
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt) => BASE_BACKOFF_MS * 2 ** (attempt - 1);

async function fetchPage(start, count) {
  const url = `${RENDER_URL}?query=&start=${start}&count=${count}&norender=0`;

  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetch(url, {
        credentials: "include",
        headers: { Accept: "application/json, text/javascript, */*; q=0.01" },
      });
    } catch (e) {
      // ネットワークエラーはリトライ対象
      if (attempt < MAX_RETRIES) {
        await delay(backoff(attempt + 1));
        continue;
      }
      throw e;
    }

    // レート制限/一時的なサーバ過負荷はバックオフして再試行
    if (res.status === 429 || res.status === 503) {
      if (attempt < MAX_RETRIES) {
        const retryAfter = parseInt(res.headers.get("Retry-After"), 10);
        const wait = isFinite(retryAfter) ? retryAfter * 1000 : backoff(attempt + 1);
        await delay(wait);
        continue;
      }
      throw new RateLimitError();
    }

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
 * 1ページ分の results_html をパースし、売買取引をゲーム(appid)を問わず抽出する。
 * 各取引には行の安定 id（差分取得の重複判定に使用）と appid（ゲーム別集計に使用）を付与する。
 * 戻り値: { transactions: [...], rowCount: number }
 */
export function parsePage(json) {
  const appidMap = buildAppidMap(json);
  const doc = new DOMParser().parseFromString(json.results_html || "", "text/html");
  const rows = doc.querySelectorAll(".market_listing_row");
  const transactions = [];

  for (const row of rows) {
    // この行のアイテムの appid を特定(特定できない行はゲーム別集計ができないため除外)
    let appid = null;
    const imgEl = row.querySelector('[id$="_image"]');
    if (imgEl && appidMap.has(imgEl.id)) {
      appid = appidMap.get(imgEl.id);
    } else if (row.id && appidMap.has(`${row.id}_image`)) {
      appid = appidMap.get(`${row.id}_image`);
    }
    if (appid == null) continue;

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
    transactions.push({ id: row.id, appid, type, amount: parsed.value, currency: parsed.currency, name });
  }

  return { transactions, rowCount: rows.length };
}

/**
 * 履歴をページングで取得し、ゲームを問わず売買取引を抽出する。
 * knownIds に含まれる取引 id に到達した時点で停止する（差分取得）。
 * 履歴は新しい順に返るため、既知の取引に当たれば以降はすべて保存済み。
 * knownIds が空なら全件取得。
 * onProgress(loaded, total) で進捗通知。
 * 戻り値: { transactions: [...](新しい順, 新規分のみ), totalRows: number }
 */
export async function fetchHistory({ knownIds = new Set(), onProgress } = {}) {
  let start = 0;
  let totalRows = 0;
  const transactions = [];

  // 安全のため最大ページ数に上限を設ける(無限ループ防止)
  const MAX_PAGES = 1000;
  for (let page = 0; page < MAX_PAGES; page++) {
    const json = await fetchPage(start, PAGE_COUNT);
    totalRows = json.total_count || 0;

    const { transactions: txs, rowCount } = parsePage(json);

    // 既知の取引に到達したら、その行以降(=より古い)は保存済みなので打ち切る
    let reachedKnown = false;
    for (const tx of txs) {
      if (tx.id && knownIds.has(tx.id)) {
        reachedKnown = true;
        break;
      }
      transactions.push(tx);
    }

    // 実際に返ってきた件数で前進(count がクランプされても取りこぼさない)
    const advanced = json.pagesize > 0 ? json.pagesize : rowCount;
    start += advanced;

    if (typeof onProgress === "function") {
      onProgress(Math.min(start, totalRows), totalRows);
    }

    if (reachedKnown) break;
    if (advanced <= 0) break;
    if (start >= totalRows) break;
    await delay(PAGE_DELAY_MS);
  }

  return { transactions, totalRows };
}
