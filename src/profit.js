// 通貨文字列のパース・手数料(グロス)推定・収支集計

// Steam マーケット手数料の概算係数。売り手受取額(ネット) × FEE_MULTIPLIER ≒ 買い手支払額(グロス)。
// Steam 10% + パブリッシャー 5% を想定（実際は丸め・最低控除があるため推定値）。
// マーケット履歴は売り＝売り手の実受取(ネット)、買い＝実支出(手数料込み)を表示するため、
// ネット収支は実額で確定し、グロス(買い手支払額)のみ本係数で概算する。
export const FEE_MULTIPLIER = 1.15;

// TBH: Task Bar Hero の Steam appid
export const TBH_APPID = 3678970;

/**
 * ローカライズされた通貨文字列から数値と通貨記号を抽出する。
 * 例: "¥ 123" -> { value: 123, currency: "¥" }
 *     "$1.23" -> { value: 1.23, currency: "$" }
 *     "1,23 €" -> { value: 1.23, currency: "€" }
 * パースできない場合は null を返す。
 */
export function parseAmount(str) {
  if (str == null) return null;
  const text = String(str).trim();
  if (!text) return null;

  // 通貨記号: 数字・区切り・空白以外の連続部分（先頭/末尾どちらでも）
  const symbolMatch = text.match(/[^\d.,\s+-]+/);
  const currency = symbolMatch ? symbolMatch[0].trim() : "";

  // 数値部分のみ抽出（数字・カンマ・ピリオド・マイナス）
  const numMatch = text.match(/-?[\d.,]+/);
  if (!numMatch) return null;
  let num = numMatch[0];

  const hasDot = num.includes(".");
  const hasComma = num.includes(",");
  let normalized;

  if (hasDot && hasComma) {
    // 両方ある場合、最後に現れた方を小数点とみなす
    const lastDot = num.lastIndexOf(".");
    const lastComma = num.lastIndexOf(",");
    const decimalSep = lastDot > lastComma ? "." : ",";
    const thousandsSep = decimalSep === "." ? "," : ".";
    normalized = num.split(thousandsSep).join("").replace(decimalSep, ".");
  } else if (hasComma) {
    // カンマのみ。末尾グループが1〜2桁なら小数点、それ以外は桁区切り
    const parts = num.split(",");
    const last = parts[parts.length - 1];
    if (parts.length === 2 && last.length >= 1 && last.length <= 2) {
      normalized = parts[0] + "." + last;
    } else {
      normalized = parts.join("");
    }
  } else if (hasDot) {
    const parts = num.split(".");
    const last = parts[parts.length - 1];
    if (parts.length === 2 && last.length >= 1 && last.length <= 2) {
      normalized = num; // すでに小数点
    } else {
      normalized = parts.join(""); // 桁区切りのドット
    }
  } else {
    normalized = num;
  }

  const value = parseFloat(normalized);
  if (!isFinite(value)) return null;
  return { value, currency };
}

/**
 * 売り手のネット受取額から買い手の支払額(グロス)を推定する（概算）。
 */
export function estimateGross(net) {
  if (!isFinite(net) || net <= 0) return 0;
  return Math.round(net * FEE_MULTIPLIER * 100) / 100;
}

/**
 * 取引配列を集計する。
 * transactions: [{ type: "buy"|"sell", amount: number, currency: string, name?: string }]
 */
export function summarize(transactions) {
  let buyTotal = 0;
  let sellGross = 0;
  let sellNet = 0;
  let buyCount = 0;
  let sellCount = 0;
  let currency = "";

  for (const tx of transactions) {
    if (tx.currency && !currency) currency = tx.currency;
    if (tx.type === "buy") {
      // 買い: 表示額は手数料込みの実支出
      buyTotal += tx.amount;
      buyCount += 1;
    } else if (tx.type === "sell") {
      // 売り: 表示額は売り手の実受取(ネット)。グロス(買い手支払額)は推定
      sellNet += tx.amount;
      sellGross += estimateGross(tx.amount);
      sellCount += 1;
    }
  }

  const round2 = (n) => Math.round(n * 100) / 100;
  buyTotal = round2(buyTotal);
  sellGross = round2(sellGross);
  sellNet = round2(sellNet);

  return {
    currency,
    buyTotal,
    sellGross,
    sellNet,
    buyCount,
    sellCount,
    netProfit: round2(sellNet - buyTotal),
    grossProfit: round2(sellGross - buyTotal),
  };
}
