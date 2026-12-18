// 本地假 Supabase 服务端：实现 Auth（邮箱验证码 / 刷新 / 退出）与 PostgREST RPC/读取，
// 写入语义、RLS 过滤与 supabase/migrations/0001_init.sql 保持一致，用于离线开发、双设备集成测试与浏览器端到端验证。
// 仅在内存中运行，不连接任何外部服务，不保存任何真实用户数据。
// 用法：node tools/mock-supabase.mjs [port]   （默认 54321）
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { mergeProgress, mergeWrongData } from '../sync-core.js';

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const KINDS = ['courses', 'chapters', 'questions', 'progress', 'wrong_items', 'preferences'];
const TABLE_ORDER = {
  courses: row => [row.id],
  chapters: row => [row.course_id, row.id],
  questions: row => [row.course_id, row.chapter_id, row.id],
  progress: row => [row.course_id, row.chapter_id],
  wrong_items: row => [row.key],
  preferences: row => [row.user_id]
};
const ORDER_COLUMNS = {
  courses: ['id'],
  chapters: ['course_id', 'id'],
  questions: ['course_id', 'chapter_id', 'id'],
  progress: ['course_id', 'chapter_id'],
  wrong_items: ['key'],
  preferences: ['user_id']
};

function mergeTranslation(a, b) {
  const valid = value => value && typeof value === 'object' && String(value.stem ?? '') !== '';
  if (!valid(a)) return valid(b) ? clone(b) : null;
  if (!valid(b)) return clone(a);
  return Number(b.updatedAt || 0) > Number(a.updatedAt || 0) ? clone(b) : clone(a);
}

export function createMockSupabase({ port = 0, host = '127.0.0.1', pageSize = 1000, fetchCodes = true } = {}) {
  const anonKey = 'mock-anon-key-public';
  const users = new Map();       // email -> { id, email }
  const otpCodes = new Map();    // email -> { code, expiresAt }
  const accessTokens = new Map(); // token -> { userId, email, expiresAt, revoked }
  const refreshTokens = new Map(); // token -> { userId, email, revoked }
  const tables = Object.fromEntries(KINDS.map(kind => [kind, new Map()]));
  const rowKey = (kind, row) => `${row.user_id}|${(TABLE_ORDER[kind](row) || []).join('|')}`;
  let sequence = 0;
  const nextToken = prefix => `${prefix}_${(++sequence).toString(36)}_${Math.random().toString(36).slice(2, 10)}`;

  function getOrCreateUser(email) {
    if (!users.has(email)) users.set(email, { id: `00000000-0000-4000-8000-${String(users.size + 1).padStart(12, '0')}`, email });
    return users.get(email);
  }

  function issueSession(user) {
    const access_token = nextToken('at');
    const refresh_token = nextToken('rt');
    const expires_in = 3600;
    accessTokens.set(access_token, { userId: user.id, email: user.email, expiresAt: Date.now() + expires_in * 1000, revoked: false });
    refreshTokens.set(refresh_token, { userId: user.id, email: user.email, revoked: false });
    return { access_token, refresh_token, token_type: 'bearer', expires_in, expires_at: Math.floor(Date.now() / 1000) + expires_in, user: { id: user.id, email: user.email, aud: 'authenticated', role: 'authenticated' } };
  }

  function authUser(req) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token || token === anonKey) return null;
    const record = accessTokens.get(token);
    if (!record || record.revoked || record.expiresAt < Date.now()) return null;
    return { id: record.userId, email: record.email };
  }

  function upsert(kind, user, rows) {
    for (const input of rows || []) {
      const row = clone(input);
      row.user_id = user.id; // 等价于 SQL 函数中的 auth.uid()
      delete row.server_updated_at;
      validate(kind, user, row);
      const key = rowKey(kind, row);
      const existing = tables[kind].get(key);
      if (kind === 'courses' || kind === 'chapters' || kind === 'preferences') {
        if (!existing || Number(row.updated_at) >= Number(existing.updated_at)) tables[kind].set(key, { ...existing, ...row, server_updated_at: new Date().toISOString() });
      } else if (kind === 'questions') {
        const base = !existing || Number(row.updated_at) >= Number(existing.updated_at) ? row : clone(existing);
        const translation = mergeTranslation(existing?.translation, row.translation);
        tables[kind].set(key, { ...base, translation, server_updated_at: new Date().toISOString() });
      } else if (kind === 'progress') {
        if (!existing) tables[kind].set(key, { ...row, server_updated_at: new Date().toISOString() });
        else tables[kind].set(key, { ...existing, data: mergeProgress(existing.data, row.data), updated_at: Math.max(Number(existing.updated_at), Number(row.updated_at)), server_updated_at: new Date().toISOString() });
      } else if (kind === 'wrong_items') {
        if (!existing) tables[kind].set(key, { ...row, server_updated_at: new Date().toISOString() });
        else tables[kind].set(key, { ...existing, course_id: row.course_id, chapter_id: row.chapter_id, question_id: row.question_id, data: mergeWrongData(existing.data, row.data), updated_at: Math.max(Number(existing.updated_at), Number(row.updated_at)), server_updated_at: new Date().toISOString() });
      }
    }
  }

  function validate(kind, user, row) {
    const fail = (code, message) => { throw Object.assign(new Error(message), { pgCode: code, status: 400 }); };
    if (kind === 'courses' && (!row.id || !row.name)) fail('23502', 'null value in column id/name');
    if (kind === 'chapters') {
      if (!row.course_id || !row.id || !row.name) fail('23502', 'null value in column');
      if (!tables.courses.has(rowKey('courses', { user_id: user.id, id: row.course_id }))) fail('23503', 'insert or update on table "chapters" violates foreign key constraint');
    }
    if (kind === 'questions' || kind === 'progress') {
      if (!row.course_id || !row.chapter_id) fail('23502', 'null value in column');
      if (!tables.chapters.has(rowKey('chapters', { user_id: user.id, course_id: row.course_id, id: row.chapter_id }))) fail('23503', 'insert or update on table violates foreign key constraint');
      if (kind === 'questions' && (!row.id || !row.data)) fail('23502', 'null value in column id/data');
      if (kind === 'progress' && !row.data) fail('23502', 'null value in column data');
    }
    if (kind === 'wrong_items' && (!row.key || !row.data)) fail('23502', 'null value in column key/data');
    if (kind === 'preferences' && !row.data) fail('23502', 'null value in column data');
  }

  function sortRows(kind, rows) {
    const columns = ORDER_COLUMNS[kind];
    return rows.sort((a, b) => {
      for (const column of columns) {
        const left = String(a[column] ?? ''), right = String(b[column] ?? '');
        if (left < right) return -1;
        if (left > right) return 1;
      }
      return 0;
    });
  }

  function respond(res, status, payload, extraHeaders = {}) {
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'apikey, authorization, content-type, accept, prefer, range, x-client-info',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS, HEAD',
      'Access-Control-Expose-Headers': 'content-range',
      ...extraHeaders
    };
    if (payload === undefined || payload === null) { res.writeHead(status, headers); res.end(); return; }
    const body = JSON.stringify(payload);
    res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  }

  async function readBody(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') { respond(res, 204, null); return; }
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const path = url.pathname;

      // ---- Auth ----
      if (req.method === 'POST' && path === '/auth/v1/otp') {
        if (req.headers.apikey !== anonKey) { respond(res, 401, { message: 'invalid api key' }); return; }
        const body = await readBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { respond(res, 422, { error: 'validation_failed', msg: 'Unable to validate email address: invalid format' }); return; }
        getOrCreateUser(email);
        const code = String(Math.floor(100000 + Math.random() * 900000));
        otpCodes.set(email, { code, expiresAt: Date.now() + 10 * 60 * 1000 });
        if (process.env.MOCK_SUPABASE_VERBOSE) console.log(`[mock-supabase] OTP for ${email}: ${code}`);
        respond(res, 200, {});
        return;
      }
      if (req.method === 'POST' && path === '/auth/v1/verify') {
        if (req.headers.apikey !== anonKey) { respond(res, 401, { message: 'invalid api key' }); return; }
        const body = await readBody(req);
        const email = String(body.email || '').trim().toLowerCase();
        const record = otpCodes.get(email);
        if (!record || record.code !== String(body.token || '') || record.expiresAt < Date.now()) {
          respond(res, 403, { error: 'invalid_grant', error_description: 'Invalid login credentials' });
          return;
        }
        otpCodes.delete(email);
        respond(res, 200, issueSession(getOrCreateUser(email)));
        return;
      }
      if (req.method === 'POST' && path === '/auth/v1/token' && url.searchParams.get('grant_type') === 'refresh_token') {
        if (req.headers.apikey !== anonKey) { respond(res, 401, { message: 'invalid api key' }); return; }
        const body = await readBody(req);
        const record = refreshTokens.get(body.refresh_token);
        if (!record || record.revoked) { respond(res, 400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token: Refresh Token Not Found' }); return; }
        record.revoked = true; // 刷新令牌轮换
        respond(res, 200, issueSession(getOrCreateUser(record.email)));
        return;
      }
      if (req.method === 'POST' && path === '/auth/v1/logout') {
        const header = String(req.headers.authorization || '');
        const token = header.startsWith('Bearer ') ? header.slice(7) : '';
        const record = accessTokens.get(token);
        if (record) {
          record.revoked = true;
          for (const [value, entry] of refreshTokens) if (entry.userId === record.userId && !entry.revoked) entry.revoked = true;
        }
        respond(res, 204, null);
        return;
      }

      // ---- PostgREST ----
      if (path.startsWith('/rest/v1/rpc/')) {
        const user = authUser(req);
        if (!user) { respond(res, 401, { code: 'PGRST301', message: 'JWT invalid or missing' }); return; }
        const fn = path.slice('/rest/v1/rpc/'.length);
        if (fn === 'stxp_delete_my_data') {
          for (const kind of KINDS) for (const [key, row] of tables[kind]) if (row.user_id === user.id) tables[kind].delete(key);
          respond(res, 204, null);
          return;
        }
        const match = /^stxp_upsert_(courses|chapters|questions|progress|wrong_items|preferences)$/.exec(fn);
        if (!match) { respond(res, 404, { code: 'PGRST202', message: `Could not find the function public.${fn}` }); return; }
        const body = await readBody(req);
        try { upsert(match[1], user, body.p_rows); }
        catch (err) { respond(res, err.status || 400, { code: err.pgCode || 'P0001', message: err.message }); return; }
        respond(res, 204, null);
        return;
      }

      const tableMatch = /^\/rest\/v1\/(courses|chapters|questions|progress|wrong_items|preferences)$/.exec(path);
      if (tableMatch && req.method === 'GET') {
        const user = authUser(req);
        if (!user) { respond(res, 401, { code: 'PGRST301', message: 'JWT invalid or missing' }); return; }
        const kind = tableMatch[1];
        const wantUser = (url.searchParams.get('user_id') || '').replace(/^eq\./, '');
        if (wantUser && wantUser !== user.id) { respond(res, 200, []); return; } // RLS：别人的行一律不可见
        const limit = Math.min(pageSize, Number(url.searchParams.get('limit') || 1000) || 1000);
        const offset = Number(url.searchParams.get('offset') || 0) || 0;
        const all = sortRows(kind, [...tables[kind].values()].filter(row => row.user_id === user.id).map(clone));
        respond(res, 200, all.slice(offset, offset + limit));
        return;
      }

      respond(res, 404, { message: 'not found' });
    } catch (err) {
      respond(res, 500, { message: err?.message || 'internal error' });
    }
  });

  return {
    anonKey,
    tables,
    users,
    otpCodes,
    get url() {
      const address = server.address();
      return `http://${host}:${address.port}`;
    },
    lastCodeFor(email) { return otpCodes.get(String(email).toLowerCase())?.code || ''; },
    expireAccessTokens(email) {
      for (const record of accessTokens.values()) if (!email || record.email === email) record.expiresAt = 0;
    },
    // 模拟“登录已过期且刷新令牌失效”：该邮箱的所有会话全部作废
    revokeSessions(email) {
      for (const record of accessTokens.values()) if (!email || record.email === email) { record.revoked = true; record.expiresAt = 0; }
      for (const record of refreshTokens.values()) if (!email || record.email === email) record.revoked = true;
    },
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(this.url));
      });
    },
    close() {
      return new Promise(resolve => server.close(() => resolve()));
    }
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2] || 54321);
  const mock = createMockSupabase({ port });
  mock.start().then(url => {
    console.log(`Mock Supabase listening at ${url}`);
    console.log(`anon key: ${mock.anonKey}`);
    console.log('OTP codes are printed below as they are requested.');
  });
}
