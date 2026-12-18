// 同步引擎：登录会话、首次登录合并决策、outbox 推送、全量拉取合并、离线重试与状态通知。
// 不直接依赖 DOM / IndexedDB：存储与 UI 由 host 提供，便于在 Node 中做双设备集成测试。
import { createCloudClient, isCloudConfigured, CloudError } from './cloud.js';
import { SYNC_KINDS, enqueueChanges, groupOutbox, mergeRemote, uploadAllChanges } from './sync-core.js';

const SESSION_KEY = 'stxp.auth.v1';
const BATCH_SIZE = 100;

export function createSessionStore(storage) {
  const store = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  return {
    read() {
      try {
        const raw = store?.getItem(SESSION_KEY);
        const session = raw ? JSON.parse(raw) : null;
        if (!session?.accessToken || !session?.refreshToken || !session?.user?.id) return null;
        return session;
      } catch { return null; }
    },
    write(session) { try { store?.setItem(SESSION_KEY, JSON.stringify(session)); } catch { /* 存储不可用时仅保留内存会话 */ } },
    clear() { try { store?.removeItem(SESSION_KEY); } catch { /* ignore */ } }
  };
}

export function emptyData() {
  return { banks: [], progress: {}, wrong: [], settings: { theme: 'auto', sound: true, shuffleOptions: true }, settingsUpdatedAt: 0 };
}

export function createSyncEngine(host, options = {}) {
  const config = options.config || {};
  const client = options.client || (isCloudConfigured(config) ? createCloudClient({ url: config.supabaseUrl, anonKey: config.supabaseAnonKey, fetchImpl: options.fetchImpl }) : null);
  const configured = Boolean(client);
  const backoffMs = options.backoffMs || [2000, 5000, 15000, 30000, 60000];
  const debounceMs = options.debounceMs ?? 2000;
  const session = host.session || createSessionStore(options.storage);

  let current = configured ? session.read() : null;
  let phase = configured ? (current ? 'pending' : 'signedOut') : 'local';
  let errorMessage = '';
  let syncing = null;
  let refreshPromise = null;
  let retryTimer = null;
  let debounceTimer = null;
  let retryIndex = 0;
  let pendingRemote = null;
  let lastAttemptAt = 0;

  const now = () => (host.now ? host.now() : Date.now());
  const online = () => (host.isOnline ? host.isOnline() : (typeof navigator === 'undefined' || navigator.onLine !== false));

  function snapshot() {
    const st = host.getState();
    const pending = Object.keys(st.outbox || {}).length;
    const base = {
      configured,
      pending,
      lastSyncedAt: st.sync?.lastSyncedAt || 0,
      email: current?.user?.email || st.sync?.email || '',
      userId: current?.user?.id || (st.sync?.ownerId !== 'local' ? st.sync.ownerId : '')
    };
    if (!configured) return { ...base, mode: 'local', phase: 'local', error: '' };
    if (!current) {
      const expired = phase === 'expired';
      return { ...base, mode: expired ? 'expired' : 'signedOut', phase: expired ? 'expired' : 'signedOut', error: expired ? (errorMessage || '登录已过期，请重新登录。') : '' };
    }
    if (phase === 'syncing') return { ...base, mode: 'signedIn', phase: 'syncing', error: '' };
    if (phase === 'error') return { ...base, mode: 'signedIn', phase: 'error', error: errorMessage };
    if (!online()) return { ...base, mode: 'signedIn', phase: 'offline', error: '' };
    if (pending > 0) return { ...base, mode: 'signedIn', phase: 'pending', error: '' };
    return { ...base, mode: 'signedIn', phase: 'synced', error: '' };
  }

  let lastStatusKey = '';
  function emit() {
    const status = snapshot();
    const key = JSON.stringify(status);
    if (key === lastStatusKey) return status;
    lastStatusKey = key;
    try { host.onStatus?.(status); } catch { /* UI 错误不影响同步 */ }
    return status;
  }

  function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
  }

  function scheduleRetry() {
    if (retryTimer || !current || !configured) return;
    const delay = backoffMs[Math.min(retryIndex, backoffMs.length - 1)];
    retryIndex += 1;
    retryTimer = setTimeout(() => { retryTimer = null; syncNow().catch(() => {}); }, delay);
  }

  function scheduleSync(delay = debounceMs) {
    if (!configured || !current) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = null; syncNow().catch(() => {}); }, delay);
  }

  async function refreshSession() {
    if (!current) throw new CloudError('请先登录刷题账号。', { status: 401, code: 'no_session' });
    if (!refreshPromise) {
      refreshPromise = (async () => {
        try {
          const next = await client.refresh(current.refreshToken);
          current = { ...current, ...next, user: next.user?.id ? next.user : current.user };
          session.write(current);
          return current.accessToken;
        } finally { refreshPromise = null; }
      })();
    }
    return refreshPromise;
  }

  async function ensureToken(force = false) {
    if (!current) throw new CloudError('请先登录刷题账号。', { status: 401, code: 'no_session' });
    if (!force && current.expiresAt - now() > 60_000) return current.accessToken;
    return refreshSession();
  }

  function markExpired(message = '登录已过期，请重新登录。') {
    current = null;
    pendingRemote = null;
    session.clear();
    phase = 'expired';
    errorMessage = message;
    clearTimers();
  }

  async function withAuthRetry(fn) {
    let token = await ensureToken();
    try { return await fn(token); }
    catch (err) {
      if (err instanceof CloudError && err.status === 401) {
        token = await ensureToken(true);
        return fn(token);
      }
      throw err;
    }
  }

  function isAuthFailure(err) {
    return err instanceof CloudError && (err.code === 'refresh_failed' || err.code === 'no_refresh_token' || err.code === 'no_session' || err.status === 401);
  }

  function isNetworkFailure(err) {
    return (err instanceof CloudError && (err.code === 'network' || err.status === 0)) || err instanceof TypeError;
  }

  async function handleSyncError(err) {
    if (isAuthFailure(err)) { markExpired('登录已过期，请重新登录；本机尚未同步的更改会保留。'); emit(); return; }
    if (isNetworkFailure(err) || !online()) { phase = 'offline'; errorMessage = ''; emit(); if (online()) scheduleRetry(); return; }
    phase = 'error';
    errorMessage = err?.message || '同步失败，请稍后重试。';
    emit();
    scheduleRetry();
  }

  async function doPush(token) {
    const st = host.getState();
    const entries = Object.values(st.outbox || {}).sort((a, b) => a.seq - b.seq);
    if (!entries.length) return 0;
    const groups = groupOutbox(st.outbox);
    for (const kind of SYNC_KINDS) {
      const rows = groups[kind];
      for (let i = 0; i < rows.length; i += BATCH_SIZE) {
        const chunk = rows.slice(i, i + BATCH_SIZE);
        try { await client.pushRows(kind, chunk, token); }
        catch (err) {
          if (err instanceof CloudError && err.status === 401) {
            token = await ensureToken(true);
            await client.pushRows(kind, chunk, token);
          } else throw err;
        }
      }
    }
    return entries[entries.length - 1].seq;
  }

  async function doPullAndMerge(token) {
    const st = host.getState();
    const remote = await client.pullAll({ accessToken: token, userId: current.user.id });
    const merged = mergeRemote(st.data, remote, { deviceId: st.device.deviceId, pending: st.outbox });
    if (JSON.stringify(merged) !== JSON.stringify(st.data)) await host.replaceData(merged);
    return merged;
  }

  async function syncNow() {
    if (!configured || !current) return snapshot();
    if (syncing) return syncing;
    if (!online()) { phase = 'offline'; emit(); return snapshot(); }
    lastAttemptAt = now();
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    phase = 'syncing';
    errorMessage = '';
    emit();
    syncing = (async () => {
      try {
        const pushedSeq = await withAuthRetry(token => doPush(token));
        if (pushedSeq > 0) {
          const st = host.getState();
          const doneKeys = Object.values(st.outbox || {}).filter(entry => entry.seq <= pushedSeq).map(entry => entry.key);
          await host.removeOutbox(doneKeys);
        }
        await withAuthRetry(token => doPullAndMerge(token));
        const st = host.getState();
        await host.setSyncMeta({ ownerId: current.user.id, email: current.user.email, lastSyncedAt: now() });
        retryIndex = 0;
        const remaining = Object.keys(st.outbox || {}).length;
        phase = remaining ? 'pending' : 'synced';
        emit();
        if (remaining) scheduleSync(300);
        return snapshot();
      } catch (err) {
        await handleSyncError(err);
        return snapshot();
      } finally { syncing = null; }
    })();
    return syncing;
  }

  async function requestOtp(email) {
    if (!configured) throw new CloudError('尚未配置云同步服务。', { code: 'not_configured' });
    return client.sendOtp(email);
  }

  // 校验验证码并检查云端/本机现状；返回是否需要用户做首次同步选择。
  async function verifyOtp(email, code) {
    if (!configured) throw new CloudError('尚未配置云同步服务。', { code: 'not_configured' });
    const next = await client.verifyOtp(email, code);
    current = next;
    session.write(current);
    phase = 'pending';
    errorMessage = '';
    retryIndex = 0;
    pendingRemote = null;
    const st = host.getState();
    const localHasData = st.data.banks.length > 0 || Object.keys(st.data.progress).length > 0 || st.data.wrong.length > 0;
    const ownerId = st.sync?.ownerId && st.sync.ownerId !== 'local' ? st.sync.ownerId : '';
    const foreignOwner = Boolean(ownerId && ownerId !== current.user.id);
    let cloudHasData = null;
    let cloudCounts = null;
    let inspectError = '';
    try {
      pendingRemote = await withAuthRetry(token => client.pullAll({ accessToken: token, userId: current.user.id }));
      cloudHasData = Object.values(pendingRemote).some(list => Array.isArray(list) && list.length > 0);
      cloudCounts = {
        courses: (pendingRemote.courses || []).filter(row => !Number(row.deleted_at)).length,
        questions: (pendingRemote.questions || []).filter(row => !Number(row.deleted_at)).length,
        progress: (pendingRemote.progress || []).length,
        wrong: (pendingRemote.wrong_items || []).filter(row => {
          const deletedAt = Number(row.data?.deletedAt) || 0;
          return Object.values(row.data?.counts || {}).some(entry => Number(entry?.n) > 0 && Number(entry?.at) > deletedAt);
        }).length
      };
    } catch (err) {
      if (isAuthFailure(err)) { markExpired(); emit(); throw err; }
      inspectError = err?.message || '暂时无法检查账号云端数据。';
      phase = online() ? 'pending' : 'offline';
    }
    emit();
    return {
      session: { email: current.user.email, userId: current.user.id },
      localHasData,
      cloudHasData,
      cloudCounts,
      foreignOwner,
      needsDecision: localHasData || foreignOwner,
      inspectError
    };
  }

  // 首次登录后的合并决策：
  //   'merge' = 保留本机数据并合并到账号（本机行入队，LWW 由时间较新一方胜出）
  //   'cloud' = 以账号为准：清空本机数据与离线队列，只保留云端内容
  async function completeLogin(strategy) {
    if (!current) throw new CloudError('请先登录刷题账号。', { status: 401, code: 'no_session' });
    const uid = current.user.id;
    const st = host.getState();
    const ownerId = st.sync?.ownerId && st.sync.ownerId !== 'local' ? st.sync.ownerId : '';
    const foreignOwner = Boolean(ownerId && ownerId !== uid);
    const effective = foreignOwner ? 'cloud' : strategy;
    if (effective === 'cloud') {
      await host.removeOutbox(Object.keys(st.outbox || {}));
      await host.replaceData(emptyData());
      await host.setSyncMeta({ ownerId: uid, email: current.user.email, lastSyncedAt: 0 });
    } else {
      const changes = uploadAllChanges(host.getState().data, { now: now(), preserveTimestamps: true });
      await host.enqueue(changes);
      await host.setSyncMeta({ ownerId: uid, email: current.user.email, lastSyncedAt: ownerId === uid ? (st.sync?.lastSyncedAt || 0) : 0 });
    }
    if (pendingRemote) {
      const s2 = host.getState();
      const merged = mergeRemote(s2.data, pendingRemote, { deviceId: s2.device.deviceId, pending: s2.outbox });
      if (JSON.stringify(merged) !== JSON.stringify(s2.data)) await host.replaceData(merged);
      pendingRemote = null;
    }
    phase = 'pending';
    emit();
    if (online()) await syncNow();
    return snapshot();
  }

  async function logout() {
    clearTimers();
    if (current && client) {
      try {
        const token = current.expiresAt - now() > 30_000 ? current.accessToken : null;
        if (token) await client.logout(token);
      } catch { /* 服务端注销失败不阻止本地退出 */ }
    }
    current = null;
    pendingRemote = null;
    phase = 'signedOut';
    errorMessage = '';
    retryIndex = 0;
    session.clear();
    await host.clearAccount();
    emit();
    return snapshot();
  }

  async function deleteCloudData() {
    if (!current) throw new CloudError('请先登录刷题账号。', { status: 401, code: 'no_session' });
    await withAuthRetry(token => client.deleteMyData(token));
    clearTimers();
    pendingRemote = null;
    await host.clearAccount();
    await host.setSyncMeta({ ownerId: current.user.id, email: current.user.email, lastSyncedAt: now() });
    phase = 'synced';
    emit();
    return snapshot();
  }

  return {
    configured,
    snapshot,
    emit,
    requestOtp,
    verifyOtp,
    completeLogin,
    syncNow,
    logout,
    deleteCloudData,
    notifyLocalChange() {
      if (!configured) return;
      emit();
      if (current && online()) scheduleSync(debounceMs);
    },
    handleOnline() {
      emit();
      if (current && (phase === 'offline' || phase === 'error' || phase === 'pending' || phase === 'synced')) syncNow().catch(() => {});
    },
    handleOffline() { emit(); },
    handleVisible() {
      if (!current || !online()) return;
      if (now() - lastAttemptAt < 15_000 && phase === 'synced') return;
      if (syncing) return;
      syncNow().catch(() => {});
    },
    dispose() { clearTimers(); }
  };
}
