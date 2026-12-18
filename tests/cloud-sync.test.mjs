import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockSupabase } from '../tools/mock-supabase.mjs';
import { createCloudClient, CloudError, isCloudConfigured } from '../cloud.js';
import { createSyncEngine, createSessionStore } from '../sync.js';
import { DEFAULT_DATA, normalizeData } from '../store.js';
import { normalizeBank, courseIdFor, chapterIdFor } from '../core.js';
import { enqueueChanges, fullUploadChanges, progressRow, wrongRow, addWrongAnswer, tombstoneWrong, courseRow, normalizeProgress, uploadAllChanges } from '../sync-core.js';

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

function memoryStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key)
  };
}

function createMemoryHost({ deviceId, storage = memoryStorage() } = {}) {
  const state = {
    data: normalizeData(DEFAULT_DATA),
    secrets: { ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: '' } },
    device: { deviceId },
    sync: { ownerId: 'local', email: '', lastSyncedAt: 0 },
    outbox: {},
    maxSeq: 0
  };
  let online = true;
  const statuses = [];
  const host = {
    state,
    statuses,
    session: createSessionStore(storage),
    getState: () => state,
    now: () => Date.now(),
    isOnline: () => online,
    onStatus: status => statuses.push(status),
    async enqueue(changes) {
      const result = enqueueChanges(state.outbox, changes, state.maxSeq);
      state.outbox = result.outbox;
      state.maxSeq = result.seq;
    },
    async removeOutbox(keys) { for (const key of keys) delete state.outbox[key]; },
    async replaceData(data) { state.data = structuredClone(data); },
    async setSyncMeta(meta) { state.sync = { ...state.sync, ...meta }; },
    async clearAccount() {
      state.data = normalizeData(DEFAULT_DATA);
      state.outbox = {};
      state.sync = { ownerId: 'local', email: '', lastSyncedAt: 0 };
    },
    setOnline(value) { online = value; },
    lastStatus: () => statuses[statuses.length - 1]
  };
  return host;
}

const sampleBank = course => ({
  schema: 'stxp-bank/v1',
  exportedAt: '2026-12-16T00:00:00.000Z',
  course,
  chapter: 'Chapter1',
  questions: [
    { type: 'single', stem: 'Which is a greeting?', options: [{ key: 'A', text: 'Hello' }, { key: 'B', text: 'Goodbye' }], answer: ['A'], explanation: 'Hello is a greeting.' },
    { type: 'multiple', stem: 'Pick vowels.', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }, { key: 'C', text: 'c' }], answer: ['A', 'B'], explanation: '' }
  ]
});

function importBankInto(host, bankInput) {
  const bank = normalizeBank(bankInput);
  const courseId = courseIdFor(bank.course), chapterId = chapterIdFor(bank.chapter);
  const now = Date.now();
  host.state.data.banks.push({
    id: courseId, name: bank.course, createdAt: now, updatedAt: now,
    chapters: [{ id: chapterId, name: bank.chapter, createdAt: now, updatedAt: now, questions: bank.questions }]
  });
  host.enqueue(fullUploadChanges(host.state.data, now));
  return { courseId, chapterId, questions: bank.questions };
}

function answerCorrect(host, courseId, chapterId, questionId, deviceId) {
  const key = `${courseId}|${chapterId}`;
  const prev = normalizeProgress(host.state.data.progress[key] || {}, deviceId);
  const next = normalizeProgress({
    ...prev,
    mastery: { ...prev.mastery, [questionId]: true },
    attemptsByDevice: { ...prev.attemptsByDevice, [deviceId]: (prev.attemptsByDevice[deviceId] || 0) + 1 },
    lastPlayedAt: Date.now()
  }, deviceId);
  host.state.data.progress[key] = next;
  return host.enqueue([{ kind: 'progress', row: progressRow(courseId, chapterId, next, Date.now()) }]);
}

function answerWrong(host, courseId, chapterId, questionId, deviceId, response) {
  const key = `${courseId}|${chapterId}|${questionId}`;
  const index = host.state.data.wrong.findIndex(item => item.key === key);
  const data = addWrongAnswer(index >= 0 ? host.state.data.wrong[index] : null, deviceId, response, Date.now());
  const item = { key, courseId, chapterId, questionId, ...data };
  if (index >= 0) host.state.data.wrong[index] = item; else host.state.data.wrong.push(item);
  return host.enqueue([{ kind: 'wrong_items', row: wrongRow(item, Date.now()) }]);
}

async function withMock(fn) {
  const mock = createMockSupabase({ port: 0 });
  const url = await mock.start();
  try { await fn(mock, url); } finally { await mock.close(); }
}

function engineFor(host, mock, url, extra = {}) {
  return createSyncEngine(host, {
    config: { supabaseUrl: url, supabaseAnonKey: mock.anonKey },
    backoffMs: [5, 10, 20],
    debounceMs: 5,
    ...extra
  });
}

async function login(engine, mock, email) {
  await engine.requestOtp(email);
  const code = mock.lastCodeFor(email);
  assert.match(code, /^\d{6}$/);
  return engine.verifyOtp(email, code);
}

// ---------------------------------------------------------------------------
// 1. REST 客户端与假服务端
// ---------------------------------------------------------------------------

test('cloud client: OTP, verification, refresh rotation, RLS rejection and data deletion', async () => {
  await withMock(async (mock, url) => {
    assert.equal(isCloudConfigured({ supabaseUrl: '', supabaseAnonKey: '' }), false);
    assert.equal(isCloudConfigured({ supabaseUrl: url, supabaseAnonKey: mock.anonKey }), true);
    const client = createCloudClient({ url, anonKey: mock.anonKey });

    await assert.rejects(() => client.sendOtp('not-an-email'), err => err instanceof CloudError && err.code === 'invalid_email');
    await client.sendOtp('A@Example.com');
    const code = mock.lastCodeFor('a@example.com');
    await assert.rejects(() => client.verifyOtp('a@example.com', '000000'), err => err instanceof CloudError && err.status === 403 && /验证码/.test(err.message));
    await assert.rejects(() => client.verifyOtp('a@example.com', 'abc'), err => err.code === 'invalid_code');
    const session = await client.verifyOtp('a@example.com', code);
    assert.equal(session.user.email, 'a@example.com');
    assert.ok(session.accessToken && session.refreshToken && session.expiresAt > Date.now());

    // 验证码一次性
    await assert.rejects(() => client.verifyOtp('a@example.com', code), err => err.status === 403);

    // 刷新令牌轮换：旧 refresh token 立刻失效
    const next = await client.refresh(session.refreshToken);
    assert.notEqual(next.refreshToken, session.refreshToken);
    await assert.rejects(() => client.refresh(session.refreshToken), err => err instanceof CloudError && err.code === 'refresh_failed');

    // 用 anon key 当令牌或伪造用户行都会被拒绝 / 隔离
    await assert.rejects(() => client.pullAll({ accessToken: mock.anonKey, userId: session.user.id }), err => err.status === 401);
    const rows = [
      courseRow({ id: 'c_x', name: '课程', createdAt: 1, updatedAt: 1 }, 1),
      { ...courseRow({ id: 'c_x', name: '课程', createdAt: 1, updatedAt: 1 }, 1), user_id: 'someone-else' }
    ];
    await client.pushRows('courses', rows, next.accessToken);
    const pulled = await client.pullAll({ accessToken: next.accessToken, userId: session.user.id });
    assert.equal(pulled.courses.length, 1);
    assert.equal(pulled.courses[0].user_id, session.user.id);

    await client.deleteMyData(next.accessToken);
    const afterDelete = await client.pullAll({ accessToken: next.accessToken, userId: session.user.id });
    assert.equal(afterDelete.courses.length, 0);
  });
});

test('mock server mirrors DB semantics: server-side merge of concurrent progress pushes', async () => {
  await withMock(async (mock, url) => {
    const client = createCloudClient({ url, anonKey: mock.anonKey });
    await client.sendOtp('m@example.com');
    const session = await client.verifyOtp('m@example.com', mock.lastCodeFor('m@example.com'));
    const token = session.accessToken;
    // 外键顺序：课程 → 章节
    await client.pushRows('courses', [courseRow({ id: 'c1', name: 'C', createdAt: 1, updatedAt: 1 }, 1)], token);
    await client.pushRows('chapters', [{ course_id: 'c1', id: 'ch1', name: 'Ch', created_at: 1, updated_at: 1, deleted_at: 0 }], token);
    // 设备 A、B 离线并发写入同一章节进度：后写不能覆盖先写
    await client.pushRows('progress', [progressRow('c1', 'ch1', { mastery: { q1: true }, cleared: true, bestStars: 3, bestScore: 500, bestCombo: 3, attemptsByDevice: { A: 1 }, lastPlayedAt: 100 }, 10)], token);
    await client.pushRows('progress', [progressRow('c1', 'ch1', { mastery: { q2: true }, cleared: false, bestStars: 0, bestScore: 200, bestCombo: 1, attemptsByDevice: { B: 1 }, lastPlayedAt: 200 }, 20)], token);
    const pulled = await client.pullAll({ accessToken: token, userId: session.user.id });
    const data = pulled.progress[0].data;
    assert.deepEqual(data.attemptsByDevice, { A: 1, B: 1 });
    assert.deepEqual(Object.keys(data.mastery).sort(), ['q1', 'q2']);
    assert.equal(data.cleared, true);
    assert.equal(data.bestScore, 500);
    // 过期时间戳的旧行被条件更新拒绝
    await client.pushRows('courses', [{ ...courseRow({ id: 'c1', name: '旧名字', createdAt: 1, updatedAt: 0 }, 0), name: '旧名字' }], token);
    const courses = await client.pullAll({ accessToken: token, userId: session.user.id });
    assert.equal(courses.courses[0].name, 'C');
  });
});

// ---------------------------------------------------------------------------
// 2. 双设备流程
// ---------------------------------------------------------------------------

test('two-device flow: computer pushes bank + translation, tablet pulls without re-import or AI key', async () => {
  await withMock(async (mock, url) => {
    const computer = createMemoryHost({ deviceId: 'dev_computer' });
    const tablet = createMemoryHost({ deviceId: 'dev_tablet' });
    const engineA = engineFor(computer, mock, url);
    const engineB = engineFor(tablet, mock, url);
    try {
      const ids = importBankInto(computer, sampleBank('跨文化交际·英语'));
      // 电脑生成英文翻译（API Key 仅存在本机 secrets 里）
      computer.state.secrets.ai.apiKey = 'sk-test-secret-should-never-upload';
      const q0 = computer.state.data.banks[0].chapters[0].questions[0];
      q0.translation = { stem: '哪个是问候语？', options: { A: '你好', B: '再见' }, updatedAt: Date.now() };
      computer.state.data.banks[0].chapters[0].updatedAt = Date.now();
      computer.enqueue(fullUploadChanges(computer.state.data, Date.now()));

      const loginA = await login(engineA, mock, 'owner@example.com');
      assert.equal(loginA.localHasData, true);
      assert.equal(loginA.cloudHasData, false);
      assert.equal(loginA.needsDecision, true);
      const statusA = await engineA.completeLogin('merge');
      assert.equal(statusA.phase, 'synced');
      assert.equal(statusA.pending, 0);
      assert.equal(engineA.snapshot().email, 'owner@example.com');

      // 云端数据里绝不能出现 API Key
      assert.ok(!JSON.stringify([...mock.tables.courses.values(), ...mock.tables.chapters.values(), ...mock.tables.questions.values(), ...mock.tables.progress.values(), ...mock.tables.wrong_items.values(), ...mock.tables.preferences.values()]).includes('sk-test-secret'));

      // 平板：全新设备，登录同一账号 → 云端有数据、本机无数据
      const loginB = await login(engineB, mock, 'owner@example.com');
      assert.equal(loginB.localHasData, false);
      assert.equal(loginB.cloudHasData, true);
      const statusB = await engineB.completeLogin('merge');
      assert.equal(statusB.phase, 'synced');
      const bankB = tablet.state.data.banks[0];
      assert.equal(bankB.name, '跨文化交际·英语');
      assert.equal(bankB.chapters[0].questions.length, 2);
      assert.equal(bankB.chapters[0].questions[0].translation.stem, '哪个是问候语？');
      assert.deepEqual(bankB.chapters[0].questions[0].answer, ['A']);
      // 平板本地 secrets 里没有电脑的 Key
      assert.equal(tablet.state.secrets.ai.apiKey, '');
      // 题目顺序保持（position）
      assert.deepEqual(bankB.chapters[0].questions.map(q => q.id), ids.questions.map(q => q.id));
    } finally { engineA.dispose(); engineB.dispose(); }
  });
});

test('offline answering on tablet syncs back; concurrent progress on two devices merges without loss', async () => {
  await withMock(async (mock, url) => {
    const computer = createMemoryHost({ deviceId: 'dev_computer' });
    const tablet = createMemoryHost({ deviceId: 'dev_tablet' });
    const engineA = engineFor(computer, mock, url);
    const engineB = engineFor(tablet, mock, url);
    try {
      const ids = importBankInto(computer, sampleBank('同步测试课程'));
      await login(engineA, mock, 'owner@example.com');
      await engineA.completeLogin('merge');
      await login(engineB, mock, 'owner@example.com');
      await engineB.completeLogin('merge');

      // 两台设备都离线，各自作答
      computer.setOnline(false); tablet.setOnline(false);
      answerCorrect(computer, ids.courseId, ids.chapterId, ids.questions[0].id, 'dev_computer');
      answerCorrect(computer, ids.courseId, ids.chapterId, ids.questions[0].id, 'dev_computer');
      answerWrong(computer, ids.courseId, ids.chapterId, ids.questions[1].id, 'dev_computer', ['A']);
      answerCorrect(tablet, ids.courseId, ids.chapterId, ids.questions[1].id, 'dev_tablet');
      answerWrong(tablet, ids.courseId, ids.chapterId, ids.questions[0].id, 'dev_tablet', ['B']);
      engineA.notifyLocalChange(); engineB.notifyLocalChange();
      assert.equal(engineA.snapshot().phase, 'offline');
      assert.equal(engineA.snapshot().pending, 2); // 进度 + 错题各一行
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(engineA.snapshot().phase, 'offline'); // 离线时不尝试发送

      // 平板先恢复网络并同步
      tablet.setOnline(true);
      engineB.handleOnline();
      await engineB.syncNow();
      assert.equal(engineB.snapshot().phase, 'synced');

      // 电脑恢复网络同步，再拉取平板的数据
      computer.setOnline(true);
      engineA.handleOnline();
      await engineA.syncNow();
      await engineB.syncNow();

      for (const host of [computer, tablet]) {
        const key = `${ids.courseId}|${ids.chapterId}`;
        const progress = host.state.data.progress[key];
        assert.equal(progress.attemptsByDevice.dev_computer, 2);
        assert.equal(progress.attemptsByDevice.dev_tablet, 1);
        assert.equal(progress.attempts, 3);
        assert.equal(Object.keys(progress.mastery).length, 2);
        assert.equal(host.state.data.wrong.length, 2);
      }
      // 错题按设备计数合并：两道题各被两台设备中的一台答错
      const wrongCounts = computer.state.data.wrong.map(w => w.count).sort();
      assert.deepEqual(wrongCounts, [1, 1]);
      // 再次同步幂等：不重复累加
      await engineA.syncNow(); await engineB.syncNow(); await engineA.syncNow();
      assert.equal(computer.state.data.progress[`${ids.courseId}|${ids.chapterId}`].attempts, 3);
    } finally { engineA.dispose(); engineB.dispose(); }
  });
});

test('wrong item removed on one device propagates via tombstone; a newer wrong answer resurrects it', async () => {
  await withMock(async (mock, url) => {
    const computer = createMemoryHost({ deviceId: 'dev_computer' });
    const tablet = createMemoryHost({ deviceId: 'dev_tablet' });
    const engineA = engineFor(computer, mock, url);
    const engineB = engineFor(tablet, mock, url);
    try {
      const ids = importBankInto(computer, sampleBank('错题同步'));
      await login(engineA, mock, 'owner@example.com');
      await engineA.completeLogin('merge');
      await login(engineB, mock, 'owner@example.com');
      await engineB.completeLogin('merge');

      answerWrong(computer, ids.courseId, ids.chapterId, ids.questions[0].id, 'dev_computer', ['B']);
      await engineA.syncNow();
      await engineB.syncNow();
      assert.equal(tablet.state.data.wrong.length, 1);
      const wrongKey = tablet.state.data.wrong[0].key;

      // 平板错题重练答对 → 删除墓碑
      const item = tablet.state.data.wrong[0];
      const dead = tombstoneWrong(item, Date.now());
      tablet.state.data.wrong = [];
      await tablet.enqueue([{ kind: 'wrong_items', row: wrongRow({ ...item, ...dead }, Date.now()) }]);
      await engineB.syncNow();
      await engineA.syncNow();
      assert.equal(computer.state.data.wrong.length, 0);

      // 之后电脑再做错（时间更晚）→ 复活
      await new Promise(resolve => setTimeout(resolve, 15));
      answerWrong(computer, ids.courseId, ids.chapterId, ids.questions[0].id, 'dev_computer', ['B']);
      await engineA.syncNow();
      await engineB.syncNow();
      assert.equal(tablet.state.data.wrong.length, 1);
      assert.equal(computer.state.data.wrong.length, 1);
    } finally { engineA.dispose(); engineB.dispose(); }
  });
});

test('content conflict: later rename wins on both devices, stale offline snapshot cannot overwrite it', async () => {
  await withMock(async (mock, url) => {
    const computer = createMemoryHost({ deviceId: 'dev_computer' });
    const tablet = createMemoryHost({ deviceId: 'dev_tablet' });
    const engineA = engineFor(computer, mock, url);
    const engineB = engineFor(tablet, mock, url);
    try {
      const ids = importBankInto(computer, sampleBank('冲突测试'));
      await login(engineA, mock, 'owner@example.com');
      await engineA.completeLogin('merge');
      await login(engineB, mock, 'owner@example.com');
      await engineB.completeLogin('merge');

      // 平板改名（时间较早），尚未同步；电脑稍后改名并同步
      const course = tablet.state.data.banks[0];
      course.name = '平板改的名字'; course.updatedAt = Date.now() - 1000;
      await tablet.enqueue([{ kind: 'courses', row: courseRow(course, course.updatedAt) }]);
      await new Promise(resolve => setTimeout(resolve, 10));
      const courseA = computer.state.data.banks[0];
      courseA.name = '电脑改的名字'; courseA.updatedAt = Date.now();
      await computer.enqueue([{ kind: 'courses', row: courseRow(courseA, courseA.updatedAt) }]);
      await engineA.syncNow();
      // 平板把陈旧改名推上去，再拉取：合并结果应是电脑的新名字
      await engineB.syncNow();
      assert.equal(tablet.state.data.banks[0].name, '电脑改的名字');
      await engineA.syncNow();
      assert.equal(computer.state.data.banks[0].name, '电脑改的名字');
      assert.equal(computer.state.data.banks.length, 1);
    } finally { engineA.dispose(); engineB.dispose(); }
  });
});

// ---------------------------------------------------------------------------
// 3. 会话、过期、登出与账号隔离
// ---------------------------------------------------------------------------

test('expired session keeps outbox and local data; re-login with same account flushes pending changes', async () => {
  await withMock(async (mock, url) => {
    const host = createMemoryHost({ deviceId: 'dev_a' });
    const engine = engineFor(host, mock, url);
    try {
      const ids = importBankInto(host, sampleBank('会话测试'));
      await login(engine, mock, 'owner@example.com');
      await engine.completeLogin('merge');
      assert.equal(engine.snapshot().phase, 'synced');

      // 访问令牌过期但刷新令牌仍有效 → 自动续期
      mock.expireAccessTokens('owner@example.com');
      const refreshed = await engine.syncNow();
      assert.equal(refreshed.phase, 'synced');
      assert.equal(engine.snapshot().mode, 'signedIn');

      // 刷新令牌也失效 → 进入“登录已过期”，本地数据与待同步队列保留
      host.setOnline(false);
      answerWrong(host, ids.courseId, ids.chapterId, ids.questions[1].id, 'dev_a', ['B']);
      assert.equal(engine.snapshot().phase, 'offline');
      mock.revokeSessions('owner@example.com');
      host.setOnline(true);
      const expired = await engine.syncNow();
      assert.equal(expired.mode, 'expired');
      assert.equal(expired.phase, 'expired');
      assert.equal(host.state.data.wrong.length, 1);
      assert.equal(Object.keys(host.state.outbox).length, 1);

      // 重新登录同一账号 → 提示合并 → 待同步的错题补传
      const again = await login(engine, mock, 'owner@example.com');
      assert.equal(again.foreignOwner, false);
      assert.equal(again.cloudHasData, true);
      const status = await engine.completeLogin('merge');
      assert.equal(status.phase, 'synced');
      assert.equal(status.pending, 0);
      assert.equal(mock.tables.wrong_items.size, 1);
    } finally { engine.dispose(); }
  });
});

test('logout clears local account cache; a second account on the same device sees nothing of the first', async () => {
  await withMock(async (mock, url) => {
    const host = createMemoryHost({ deviceId: 'dev_shared' });
    const engine = engineFor(host, mock, url);
    try {
      importBankInto(host, sampleBank('账号 A 的课程'));
      host.state.secrets.ai.apiKey = 'sk-local-only-key';
      await login(engine, mock, 'alice@example.com');
      await engine.completeLogin('merge');
      assert.equal(host.state.data.banks[0].name, '账号 A 的课程');

      const afterLogout = await engine.logout();
      assert.equal(afterLogout.mode, 'signedOut');
      assert.equal(host.state.data.banks.length, 0);
      assert.equal(Object.keys(host.state.outbox).length, 0);
      assert.equal(host.session.read(), null);
      assert.equal(host.state.secrets.ai.apiKey, 'sk-local-only-key'); // 本机 AI 配置保留

      // 账号 B 登录：云端的 A 数据不可见，本机也没有 A 的残留
      const loginB = await login(engine, mock, 'bob@example.com');
      assert.equal(loginB.cloudHasData, false);
      assert.equal(loginB.localHasData, false);
      const statusB = await engine.completeLogin('merge');
      assert.equal(statusB.phase, 'synced');
      assert.equal(host.state.data.banks.length, 0);
      assert.equal(host.state.data.wrong.length, 0);

      // 账号 B 拿到自己的 token 也读不到 A 的行（即使伪造 user_id 查询参数）
      const client = createCloudClient({ url, anonKey: mock.anonKey });
      await client.sendOtp('bob@example.com');
      const sessionB = await client.verifyOtp('bob@example.com', mock.lastCodeFor('bob@example.com'));
      const forged = await client.pullTable('courses', { accessToken: sessionB.accessToken, userId: mock.users.get('alice@example.com').id });
      assert.equal(forged.length, 0);
      const own = await client.pullTable('courses', { accessToken: sessionB.accessToken, userId: sessionB.user.id });
      assert.equal(own.length, 0);
      assert.equal(mock.tables.courses.size, 1); // A 的云端数据仍在
    } finally { engine.dispose(); }
  });
});

test('friend who has local data chooses cloud-wins: local cache replaced by account data, nothing uploaded', async () => {
  await withMock(async (mock, url) => {
    const computer = createMemoryHost({ deviceId: 'dev_computer' });
    const sharedTablet = createMemoryHost({ deviceId: 'dev_tablet' });
    const engineA = engineFor(computer, mock, url);
    const engineB = engineFor(sharedTablet, mock, url);
    try {
      importBankInto(computer, sampleBank('账号里的课程'));
      await login(engineA, mock, 'owner@example.com');
      await engineA.completeLogin('merge');

      // 这台设备登录前已有自己的本地课程
      importBankInto(sharedTablet, sampleBank('本机陌生课程'));
      const inspection = await login(engineB, mock, 'owner@example.com');
      assert.equal(inspection.localHasData, true);
      assert.equal(inspection.cloudHasData, true);
      assert.equal(inspection.needsDecision, true);
      const status = await engineB.completeLogin('cloud');
      assert.equal(status.phase, 'synced');
      assert.deepEqual(sharedTablet.state.data.banks.map(c => c.name), ['账号里的课程']);
      // 云端只有账号里的课程，本机陌生课程没有被上传
      assert.equal(mock.tables.courses.size, 1);
    } finally { engineA.dispose(); engineB.dispose(); }
  });
});

test('account switch after expiry warns via foreignOwner and forces cloud-wins', async () => {
  await withMock(async (mock, url) => {
    const host = createMemoryHost({ deviceId: 'dev_a' });
    const engine = engineFor(host, mock, url);
    try {
      importBankInto(host, sampleBank('账号 A 私有课程'));
      await login(engine, mock, 'alice@example.com');
      await engine.completeLogin('merge');
      mock.revokeSessions('alice@example.com');
      await engine.syncNow();
      assert.equal(engine.snapshot().mode, 'expired');

      const inspection = await login(engine, mock, 'bob@example.com');
      assert.equal(inspection.foreignOwner, true);
      assert.equal(inspection.needsDecision, true);
      await engine.completeLogin('merge'); // 被强制改为 cloud，避免 A 的数据进入 B 的账号
      assert.equal(host.state.sync.ownerId, mock.users.get('bob@example.com').id);
      assert.equal(host.state.data.banks.length, 0);
      assert.equal(mock.tables.courses.size, 1); // 仅剩 A 的课程
    } finally { engine.dispose(); }
  });
});

test('delete cloud data clears both server rows and local account cache', async () => {
  await withMock(async (mock, url) => {
    const host = createMemoryHost({ deviceId: 'dev_a' });
    const engine = engineFor(host, mock, url);
    try {
      importBankInto(host, sampleBank('要删除的课程'));
      await login(engine, mock, 'alice@example.com');
      await engine.completeLogin('merge');
      assert.ok(mock.tables.courses.size > 0);
      const status = await engine.deleteCloudData();
      assert.equal(status.phase, 'synced');
      for (const kind of Object.keys(mock.tables)) assert.equal(mock.tables[kind].size, 0, kind);
      assert.equal(host.state.data.banks.length, 0);
      assert.equal(engine.snapshot().mode, 'signedIn');
    } finally { engine.dispose(); }
  });
});

test('unconfigured config keeps local mode and never calls network', async () => {
  const host = createMemoryHost({ deviceId: 'dev_offline' });
  let called = 0;
  const engine = createSyncEngine(host, {
    config: { supabaseUrl: '', supabaseAnonKey: '' },
    fetchImpl: () => { called += 1; throw new Error('should not fetch'); },
    storage: memoryStorage()
  });
  try {
    importBankInto(host, sampleBank('本地模式'));
    engine.notifyLocalChange();
    assert.equal(engine.configured, false);
    assert.equal(engine.snapshot().mode, 'local');
    assert.equal(engine.snapshot().phase, 'local');
    await assert.rejects(() => engine.requestOtp('a@example.com'), err => err.code === 'not_configured');
    assert.equal(await engine.syncNow().then(s => s.phase), 'local');
    assert.equal(called, 0);
    assert.equal(host.state.data.banks.length, 1);
  } finally { engine.dispose(); }
});
