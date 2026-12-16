const DB_NAME = 'stxp';
const DB_VERSION = 1;
const KEYS = ['banks', 'progress', 'wrong', 'settings'];
const DEFAULTS = { banks: [], progress: {}, wrong: [], settings: { theme: 'auto', sound: true, ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: '' } } };

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv'); };
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
}

export async function readAll() {
  const db = await openDb();
  try {
    const tx = db.transaction('kv', 'readonly'), store = tx.objectStore('kv');
    const values = await Promise.all(KEYS.map(key => new Promise((resolve, reject) => {
      const req = store.get(key); req.onsuccess = () => resolve(req.result ?? structuredClone(DEFAULTS[key])); req.onerror = () => reject(req.error);
    })));
    const result = Object.fromEntries(KEYS.map((key, i) => [key, values[i]]));
    result.settings = { ...structuredClone(DEFAULTS.settings), ...(result.settings || {}), ai: { ...structuredClone(DEFAULTS.settings.ai), ...(result.settings?.ai || {}) } };
    if (result.settings.ai.endpoint === 'https://api.openai.com/v1/chat/completions' && !result.settings.ai.model && !result.settings.ai.apiKey) {
      result.settings.ai = structuredClone(DEFAULTS.settings.ai);
    }
    return result;
  } finally { db.close(); }
}

export async function writeAll(data) {
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite'), store = tx.objectStore('kv');
      for (const key of KEYS) store.put(data[key] ?? structuredClone(DEFAULTS[key]), key);
      tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
    });
    try { await navigator.storage?.persist?.(); } catch { /* best effort */ }
  } finally { db.close(); }
}

export async function clearAll() {
  const db = await openDb();
  try { await new Promise((resolve, reject) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').clear(); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); }
  finally { db.close(); }
}

export { DEFAULTS };
