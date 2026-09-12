// appid からゲーム名を解決する(Steam ストア公開API + ローカルキャッシュ)
// 認証不要のパブリックAPIのため credentials は付与しない。

const NAME_CACHE_KEY = "appNameCache";
const APPDETAILS_URL = "https://store.steampowered.com/api/appdetails";
const REQUEST_INTERVAL_MS = 300; // 連続呼び出し時のレート制限対策

async function loadCache() {
  try {
    const data = await chrome.storage.local.get(NAME_CACHE_KEY);
    return data[NAME_CACHE_KEY] || {};
  } catch {
    return {};
  }
}

async function saveCache(cache) {
  try {
    await chrome.storage.local.set({ [NAME_CACHE_KEY]: cache });
  } catch {
    /* 保存失敗は致命的でない */
  }
}

async function fetchAppName(appid) {
  try {
    const res = await fetch(`${APPDETAILS_URL}?appids=${appid}&l=japanese`);
    if (!res.ok) return null;
    const json = await res.json();
    const entry = json && json[appid];
    if (entry && entry.success && entry.data && entry.data.name) {
      return entry.data.name;
    }
  } catch {
    /* ネットワークエラー時は呼び出し元でフォールバック名を使う */
  }
  return null;
}

/**
 * appid の一覧に対応するゲーム名を解決する。
 * キャッシュ済みの appid は API を呼ばず、未知の appid のみ順次取得する。
 * 取得に失敗した appid には `App <appid>` をフォールバック名として返す。
 * 戻り値: { [appid]: name }
 */
export async function resolveAppNames(appids) {
  const cache = await loadCache();
  const result = {};
  let updated = false;

  for (const appid of appids) {
    if (cache[appid]) {
      result[appid] = cache[appid];
      continue;
    }
    const name = await fetchAppName(appid);
    result[appid] = name || `App ${appid}`;
    if (name) {
      cache[appid] = name;
      updated = true;
    }
    await new Promise((r) => setTimeout(r, REQUEST_INTERVAL_MS));
  }

  if (updated) await saveCache(cache);
  return result;
}
