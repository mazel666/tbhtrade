// Steam マーケット履歴(/market/actions?q=QueryMyHistory)の取得と売買イベントの抽出
//
// 旧 `market/myhistory/render/` は廃止(404)され、履歴ページは `/market/history` に移行した。
// 新ページは `/market/actions?q=QueryMyHistory&qp=[start,count]` から JSON を取得する。
// 応答は { data: { eResult, rgItems, cTotal } }（2026-12-04 時点では { rgEvents, bMore } だったため両方に対応）。
// ページングの制約(2026-12-06 時点で確認): count は 50 か 100 のみ、start は count の倍数(ページ境界)のみ有効。
// それ以外(例: [0,25] や [50,100] や [1423,50])は HTTP 400 になる。この仕様は Steam 側で変わりうる。
const ACTIONS_URL = "https://steamcommunity.com/market/actions";
const PAGE_COUNTS = [100, 50]; // 優先は100件。400で拒否されたら50件へフォールバック
const PAGE_DELAY_MS = 1000; // レート制限対策のページ間ディレイ
const MAX_RETRIES = 4; // 429/一時エラー時の最大リトライ回数
const BASE_BACKOFF_MS = 2000; // 指数バックオフの基準値

// イベント種別: 3=売却(売り手の実受取) / 4=購入(手数料込みの実支出)。1/2(出品・取消)等は売買ではないので除外
const EVENT_SELL = 3;
const EVENT_BUY = 4;

// Steam の通貨ID(2000+コード)から表示用の記号へ。未知の通貨はコード名で表示する
const CURRENCY_SYMBOLS = { 1: "$", 2: "£", 3: "€", 8: "¥", 16: "₩" };
const CURRENCY_CODES = {
  4: "CHF", 5: "RUB", 6: "PLN", 7: "BRL", 9: "NOK", 10: "IDR", 11: "MYR", 12: "PHP", 13: "SGD",
  14: "THB", 15: "VND", 17: "TRY", 18: "UAH", 19: "MXN", 20: "CAD", 21: "AUD", 22: "NZD", 23: "CNY",
  24: "INR", 25: "CLP", 26: "PEN", 27: "COP", 28: "ZAR", 29: "HKD", 30: "TWD", 31: "SAR", 32: "AED",
};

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

// ページングのパラメータ(start/count)が Steam に拒否された(HTTP 400)ことを示す
class PagingRejectedError extends Error {
  constructor(message) {
    super(message);
    this.name = "PagingRejectedError";
  }
}

// 応答からイベント配列を取り出す(新: rgItems / 旧: rgEvents)
function eventsOf(data) {
  if (data && Array.isArray(data.rgItems)) return data.rgItems;
  if (data && Array.isArray(data.rgEvents)) return data.rgEvents;
  return null;
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (attempt) => BASE_BACKOFF_MS * 2 ** (attempt - 1);

function currencySymbol(currencyId) {
  const id = parseInt(currencyId, 10);
  if (!isFinite(id)) return "";
  const code = id >= 2000 ? id - 2000 : id;
  return CURRENCY_SYMBOLS[code] || CURRENCY_CODES[code] || "";
}

async function fetchPage(start, count) {
  const url = `${ACTIONS_URL}?q=QueryMyHistory&qp=${encodeURIComponent(JSON.stringify([start, count]))}`;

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

    // 400 でも本文は JSON({ data: { eResult, ... } })なので、まず本文を読んで判定する
    let json;
    try {
      json = await res.json();
    } catch (e) {
      // ログインページ等、JSON でない応答
      if (!res.ok) throw new NotLoggedInError(`履歴の取得に失敗しました (HTTP ${res.status})。`);
      throw new NotLoggedInError();
    }

    const data = json && json.data;
    const er = data && data.eResult != null ? `, eResult ${data.eResult}` : "";
    // 401 / eResult 21(NotLoggedOn): Steam がこのリクエストのログイン状態を認識していない。
    // ブラウザ側のセッション(Cookie)が失効・未更新のことが多く、steamcommunity.com を開き直すと解消する
    if (res.status === 401 || (data && data.eResult === 21)) {
      throw new NotLoggedInError(
        `Steam のログイン状態を確認できませんでした (HTTP ${res.status}${er})。` +
          "steamcommunity.com の履歴ページを一度開き(ログインし直し)、ポップアップの「更新」を押してください。"
      );
    }
    if (res.status === 400) {
      throw new PagingRejectedError(`履歴の取得に失敗しました (HTTP 400${er}, start=${start}, count=${count})。`);
    }
    if (!res.ok || !data || data.eResult !== 1 || !eventsOf(data)) {
      // 応答の形が想定外のときは、原因調査のためキー名も添える
      const keys = data ? `, keys: ${Object.keys(data).join("/")}` : "";
      throw new NotLoggedInError(`履歴の取得に失敗しました (HTTP ${res.status}${er}${keys})。`);
    }
    return data;
  }
}

/**
 * 1ページ分の rgEvents から売買取引をゲーム(appid)を問わず抽出する。
 * 各取引には安定 id（差分取得の重複判定に使用）と appid（ゲーム別集計に使用）を付与する。
 * 金額は最小通貨単位(1/100)で返ってくるため 100 で割る。
 *  - 売却: purchase.received_amount（売り手の実受取）
 *  - 購入: purchase.paid_amount + paid_fee + added_tax（手数料込みの実支出）
 * 戻り値: { transactions: [...], rowCount: number }
 */
export function parsePage(data) {
  const events = eventsOf(data) || [];
  const transactions = [];

  for (const ev of events) {
    const type = ev.event_type === EVENT_SELL ? "sell" : ev.event_type === EVENT_BUY ? "buy" : null;
    if (!type) continue;

    const appid = ev.description && ev.description.appid;
    if (appid == null) continue; // ゲーム別集計ができないため除外

    const p = ev.purchase;
    if (!p) continue;
    let minor;
    let currencyId;
    if (type === "sell") {
      minor = parseInt(p.received_amount, 10);
      currencyId = p.received_currencyid;
    } else {
      minor = (parseInt(p.paid_amount, 10) || 0) + (parseInt(p.paid_fee, 10) || 0) + (parseInt(p.added_tax, 10) || 0);
      currencyId = p.currencyid;
    }
    if (!isFinite(minor) || minor <= 0) continue;

    const listingid = ev.listing && ev.listing.listingid;
    const d = ev.description;
    transactions.push({
      id: `${listingid}_${ev.event_type}_${ev.time_event}`,
      appid,
      type,
      amount: minor / 100,
      currency: currencySymbol(currencyId),
      name: d.market_name || d.name || "",
    });
  }

  return { transactions, rowCount: events.length };
}

/**
 * 履歴をページングで取得し、ゲームを問わず売買取引を抽出する。
 * knownIds に含まれる取引 id に到達した時点で停止する（差分取得）。
 * 履歴は新しい順に返るため、既知の取引に当たれば以降はすべて保存済み。
 * knownIds が空なら全件取得。
 * onProgress(loaded, total) で進捗通知（total は応答の cTotal。無ければ 0）。
 * 戻り値: { transactions: [...](新しい順, 新規分のみ), totalRows: number }
 */
export async function fetchHistory({ knownIds = new Set(), onProgress } = {}) {
  let start = 0; // 常に count の倍数(ページ境界)に保つ。そうでないと 400 になる
  let countIdx = 0;
  let totalRows = 0;
  const transactions = [];

  // 安全のため最大ページ数に上限を設ける(無限ループ防止)
  const MAX_PAGES = 2000;
  for (let page = 0; page < MAX_PAGES; page++) {
    let count = PAGE_COUNTS[countIdx];
    let data;
    try {
      data = await fetchPage(start, count);
    } catch (e) {
      // 拒否されたら小さい count に切り替えて同じ位置から再試行(start は両方の倍数なので有効)
      if (e instanceof PagingRejectedError && countIdx < PAGE_COUNTS.length - 1) {
        countIdx++;
        page--;
        continue;
      }
      throw e;
    }
    if (typeof data.cTotal === "number") totalRows = data.cTotal;
    const { transactions: txs, rowCount } = parsePage(data);

    // 既知の取引に到達したら、その行以降(=より古い)は保存済みなので打ち切る
    let reachedKnown = false;
    for (const tx of txs) {
      if (tx.id && knownIds.has(tx.id)) {
        reachedKnown = true;
        break;
      }
      transactions.push(tx);
    }

    // ページ境界(count の倍数)で前進
    start += count;

    if (typeof onProgress === "function") onProgress(Math.min(start, totalRows || start), totalRows);

    if (reachedKnown) break;
    if (rowCount <= 0) break;
    if (rowCount < count) break; // 最終ページ
    if (totalRows > 0 && start >= totalRows) break;
    if (data.bMore === false) break; // 旧形式(rgEvents)の終端
    await delay(PAGE_DELAY_MS);
  }

  return { transactions, totalRows: totalRows || start };
}
