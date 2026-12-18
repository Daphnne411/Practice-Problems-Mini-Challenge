// Supabase 原生 REST 客户端（Auth + PostgREST RPC），零依赖、无 SDK、无构建。
// fetch 可注入，便于在 Node 中用本地假服务端测试。

export class CloudError extends Error {
  constructor(message, { status = 0, code = '', payload = null } = {}) {
    super(message);
    this.name = 'CloudError';
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export function isCloudConfigured(config) {
  const url = String(config?.supabaseUrl ?? '').trim();
  const key = String(config?.supabaseAnonKey ?? '').trim();
  if (!url || !key) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch { return false; }
}

function normalizeSession(payload) {
  if (!payload || typeof payload !== 'object' || !payload.access_token) {
    throw new CloudError('登录服务返回的数据不完整，请稍后重试。', { code: 'bad_session', payload });
  }
  const expiresAt = Number(payload.expires_at) ? Number(payload.expires_at) * 1000 : Date.now() + (Number(payload.expires_in) || 3600) * 1000;
  return {
    accessToken: String(payload.access_token),
    refreshToken: String(payload.refresh_token || ''),
    expiresAt,
    user: { id: String(payload.user?.id || ''), email: String(payload.user?.email || '') }
  };
}

function friendlyAuthMessage(status, payload, fallback) {
  const raw = String(payload?.error_description || payload?.msg || payload?.message || payload?.error || '').toLowerCase();
  if (status === 429 || /rate|too many/.test(raw)) return '发送太频繁了，请稍后再试（免费邮件服务每小时大约只能发 2 封）。';
  if (/expired|invalid.*token|token.*expired/.test(raw) && /otp|email|token/.test(raw)) return '验证码不正确或已过期，请重新获取或输入最新的验证码。';
  if (/invalid.*email|unable to validate email/.test(raw)) return '邮箱格式不正确，请检查后重试。';
  if (status === 401 || status === 403) return '验证码不正确或已过期，请重新获取或输入最新的验证码。';
  if (status >= 500) return '登录服务暂时不可用，请稍后重试。';
  return fallback || `请求失败（HTTP ${status}），请稍后重试。`;
}

export function createCloudClient({ url, anonKey, fetchImpl } = {}) {
  const baseUrl = String(url ?? '').trim().replace(/\/+$/, '');
  const key = String(anonKey ?? '').trim();
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  async function request(path, { method = 'GET', headers = {}, body, auth = true } = {}) {
    const finalHeaders = { apikey: key, Accept: 'application/json', ...headers };
    if (auth && !finalHeaders.Authorization) finalHeaders.Authorization = `Bearer ${key}`;
    if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
    let response;
    try {
      response = await doFetch(`${baseUrl}${path}`, { method, headers: finalHeaders, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (cause) {
      throw new CloudError('无法连接同步服务，请检查网络后重试。', { status: 0, code: 'network' });
    }
    const text = await response.text().catch(() => '');
    let payload = null;
    if (text) { try { payload = JSON.parse(text); } catch { payload = null; } }
    return { response, payload, text };
  }

  function bearer(accessToken) {
    return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
  }

  return {
    baseUrl,

    // ---- 认证（邮箱 6 位验证码，无需密码）----
    async sendOtp(email) {
      const clean = String(email ?? '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) throw new CloudError('请输入有效的邮箱地址。', { code: 'invalid_email' });
      const { response, payload } = await request('/auth/v1/otp', { method: 'POST', body: { email: clean, create_user: true } });
      if (!response.ok) throw new CloudError(friendlyAuthMessage(response.status, payload, '验证码发送失败，请稍后重试。'), { status: response.status, payload });
      return { ok: true };
    },

    async verifyOtp(email, token) {
      const clean = String(email ?? '').trim().toLowerCase();
      const code = String(token ?? '').trim();
      if (!/^\d{6}$/.test(code)) throw new CloudError('请输入邮件中的 6 位数字验证码。', { code: 'invalid_code' });
      const { response, payload } = await request('/auth/v1/verify', { method: 'POST', body: { type: 'email', email: clean, token: code } });
      if (!response.ok) throw new CloudError(friendlyAuthMessage(response.status, payload, '验证码校验失败，请重新获取。'), { status: response.status, payload });
      const session = normalizeSession(payload);
      if (!session.user.id) throw new CloudError('登录服务未返回账号信息，请稍后重试。', { code: 'bad_session', payload });
      return session;
    },

    async refresh(refreshToken) {
      const tokenValue = String(refreshToken ?? '').trim();
      if (!tokenValue) throw new CloudError('登录已过期，请重新登录。', { status: 401, code: 'no_refresh_token' });
      const { response, payload } = await request('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: tokenValue } });
      if (!response.ok) {
        const message = response.status === 400 || response.status === 401 ? '登录已过期，请重新登录。' : friendlyAuthMessage(response.status, payload, '登录续期失败，请稍后重试。');
        throw new CloudError(message, { status: response.status || 401, code: 'refresh_failed', payload });
      }
      return normalizeSession(payload);
    },

    async logout(accessToken) {
      if (!accessToken) return;
      try {
        await request('/auth/v1/logout', { method: 'POST', headers: bearer(accessToken), auth: false, body: {} });
      } catch { /* 本地会话仍需清除，服务端注销失败可忽略 */ }
    },

    // ---- 数据（走数据库函数：库内原子合并/条件更新，user_id 由 auth.uid() 决定）----
    async pushRows(kind, rows, accessToken) {
      if (!Array.isArray(rows) || !rows.length) return;
      const { response, payload } = await request(`/rest/v1/rpc/stxp_upsert_${kind}`, { method: 'POST', headers: bearer(accessToken), body: { p_rows: rows } });
      if (!response.ok) throw pushError(kind, response.status, payload);
    },

    async pullTable(kind, { accessToken, userId, pageSize = 1000, maxPages = 100 } = {}) {
      const order = TABLE_ORDER[kind];
      const rows = [];
      let offset = 0;
      for (let page = 0; page < maxPages; page += 1) {
        const query = `select=*&user_id=eq.${encodeURIComponent(userId)}&order=${order}&limit=${pageSize}&offset=${offset}`;
        const { response, payload } = await request(`/rest/v1/${kind}?${query}`, { headers: bearer(accessToken), auth: false });
        if (!response.ok) throw pushError(kind, response.status, payload);
        if (!Array.isArray(payload) || !payload.length) break;
        rows.push(...payload);
        if (payload.length < pageSize) break;
        offset += payload.length;
      }
      return rows;
    },

    async pullAll({ accessToken, userId, pageSize = 1000 } = {}) {
      const result = {};
      for (const kind of TABLE_ORDER_KEYS) result[kind] = await this.pullTable(kind, { accessToken, userId, pageSize });
      return result;
    },

    async deleteMyData(accessToken) {
      const { response, payload } = await request('/rest/v1/rpc/stxp_delete_my_data', { method: 'POST', headers: bearer(accessToken), body: {} });
      if (!response.ok) throw pushError('delete', response.status, payload);
    }
  };
}

const TABLE_ORDER = {
  courses: 'id.asc',
  chapters: 'course_id.asc,id.asc',
  questions: 'course_id.asc,chapter_id.asc,id.asc',
  progress: 'course_id.asc,chapter_id.asc',
  wrong_items: 'key.asc',
  preferences: 'user_id.asc'
};

export const TABLE_ORDER_KEYS = Object.keys(TABLE_ORDER);

function pushError(kind, status, payload) {
  const code = String(payload?.code || payload?.error || '');
  if (status === 401) return new CloudError('登录已过期，请重新登录。', { status, code: 'unauthorized', payload });
  if (status === 403 || /42501|permission denied|row-level security/i.test(`${code} ${payload?.message || ''}`)) {
    return new CloudError('当前账号没有权限读写自己的同步数据，请确认数据库迁移已执行。', { status, code: 'forbidden', payload });
  }
  if (status >= 500) return new CloudError('同步服务暂时不可用，请稍后重试。', { status, code: 'server', payload });
  return new CloudError(`同步请求失败（HTTP ${status}${code ? ` · ${code}` : ''}），请稍后重试。`, { status, code: code || 'request_failed', payload });
}
