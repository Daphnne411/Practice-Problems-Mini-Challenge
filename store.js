// 本地存储（IndexedDB `stxp`，版本 2）。
// - `kv`：旧版单设备数据，原样保留不读取（用户已确认旧数据无需迁移）。
// - `state`：新版键值存储 —— data（可同步的公开数据快照）、secrets（仅本机的 AI 配置，永不同步）、
//   device（设备 ID）、sync（账号归属与上次同步时间）。
// - `outbox`：离线写入队列，键为实体键，值为 { key, kind, row, seq }。
// 会话令牌不进 IndexedDB，保存在 localStorage（见 app.js / sync.js）。

export const DB_NAME = 'stxp';
export const DB_VERSION = 2;

export const DEFAULT_DATA = {
  banks: [],
  progress: {},
  wrong: [],
  settings: { theme: 'auto', sound: true, shuffleOptions: true },
  settingsUpdatedAt: 0
};

export const DEFAULT_SECRETS = {
  ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: '' }
};

export function normalizeData(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const settings = source.settings && typeof source.settings === 'object' ? source.settings : {};
  const plain = value => JSON.parse(JSON.stringify(value));
  return {
    banks: Array.isArray(source.banks) ? plain(source.banks) : [],
    progress: source.progress && typeof source.progress === 'object' ? plain(source.progress) : {},
    wrong: Array.isArray(source.wrong) ? plain(source.wrong) : [],
    settings: { theme: ['auto', 'light', 'dark'].includes(settings.theme) ? settings.theme : 'auto', sound: settings.sound !== false, shuffleOptions: settings.shuffleOptions !== false },
    settingsUpdatedAt: Number(source.settingsUpdatedAt) || 0
  };
}

export function normalizeSecrets(raw) {
  let ai = raw?.ai && typeof raw.ai === 'object' ? raw.ai : {};
  // 兼容旧版本保存时误套娃的形状：{ ai: { ai: { endpoint, model, apiKey } } }
  if (ai.ai && typeof ai.ai === 'object') ai = ai.ai;
  return {
    ai: {
      endpoint: String(ai.endpoint || DEFAULT_SECRETS.ai.endpoint),
      model: String(ai.model || DEFAULT_SECRETS.ai.model),
      apiKey: String(ai.apiKey || '')
    }
  };
}

export function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('state')) db.createObjectStore('state');
      if (!db.objectStoreNames.contains('outbox')) db.createObjectStore('outbox', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('本地数据库事务被中止'));
  });
}

function reqValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// 读取整份本地状态。首次运行时生成 deviceId（由调用方决定是否持久化）。
export async function readState() {
  const db = await openDb();
  try {
    const tx = db.transaction(['state', 'outbox'], 'readonly');
    const state = tx.objectStore('state');
    const [data, secrets, device, sync, outboxRows] = await Promise.all([
      reqValue(state.get('data')),
      reqValue(state.get('secrets')),
      reqValue(state.get('device')),
      reqValue(state.get('sync')),
      reqValue(tx.objectStore('outbox').getAll())
    ]);
    let deviceRecord = device;
    const isNewDevice = !deviceRecord?.deviceId;
    if (isNewDevice) {
      deviceRecord = { deviceId: `dev_${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`}`, createdAt: Date.now() };
    }
    const outbox = {};
    for (const entry of outboxRows || []) if (entry?.key) outbox[entry.key] = entry;
    return {
      data: normalizeData(data),
      secrets: normalizeSecrets(secrets),
      device: deviceRecord,
      isNewDevice,
      sync: sync && typeof sync === 'object' ? sync : { ownerId: 'local', email: '', lastSyncedAt: 0 },
      outbox,
      maxSeq: Object.values(outbox).reduce((max, entry) => Math.max(max, Number(entry.seq) || 0), 0)
    };
  } finally { db.close(); }
}

export async function saveDevice(device) {
  const db = await openDb();
  try {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put(device, 'device');
    await txDone(tx);
  } finally { db.close(); }
}

export async function saveData(data) {
  const db = await openDb();
  try {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put(data, 'data');
    await txDone(tx);
    try { await navigator.storage?.persist?.(); } catch { /* 尽力而为 */ }
  } finally { db.close(); }
}

export async function saveSecrets(secrets) {
  const db = await openDb();
  try {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put(secrets, 'secrets');
    await txDone(tx);
  } finally { db.close(); }
}

export async function saveSyncMeta(sync) {
  const db = await openDb();
  try {
    const tx = db.transaction('state', 'readwrite');
    tx.objectStore('state').put(sync, 'sync');
    await txDone(tx);
  } finally { db.close(); }
}

export async function putOutboxEntries(entries) {
  const list = Object.values(entries || {});
  if (!list.length) return;
  const db = await openDb();
  try {
    const tx = db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const entry of list) store.put(entry);
    await txDone(tx);
  } finally { db.close(); }
}

export async function deleteOutboxKeys(keys) {
  if (!keys?.length) return;
  const db = await openDb();
  try {
    const tx = db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const key of keys) store.delete(key);
    await txDone(tx);
  } finally { db.close(); }
}

// 退出登录：清除账号数据快照、离线队列与同步归属；保留 deviceId 与本机 AI 秘密配置。
export async function clearAccountLocal() {
  const db = await openDb();
  try {
    const tx = db.transaction(['state', 'outbox'], 'readwrite');
    const state = tx.objectStore('state');
    state.put(normalizeData(DEFAULT_DATA), 'data');
    state.put({ ownerId: 'local', email: '', lastSyncedAt: 0 }, 'sync');
    tx.objectStore('outbox').clear();
    await txDone(tx);
  } finally { db.close(); }
}
