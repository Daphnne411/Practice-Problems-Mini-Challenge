import test from 'node:test';
import assert from 'node:assert/strict';
import { courseIdFor, chapterIdFor, normalizeBank } from '../core.js';
import {
  courseRow, chapterRow, questionRow, progressRow, wrongRow, preferenceRow,
  normalizeProgress, mergeProgress, normalizeWrongData, addWrongAnswer, tombstoneWrong, mergeWrongData,
  outboxKey, enqueueChanges, clearPushed, groupOutbox, mergeRemote,
  buildBackup, parseBackup, fullUploadChanges, restoreChanges, BACKUP_SCHEMA_V2
} from '../sync-core.js';

const bank = () => ({
  schema: 'stxp-bank/v1',
  exportedAt: '2026-12-16T00:00:00.000Z',
  course: '跨文化交际·英语',
  chapter: 'Chapter1',
  questions: [
    { type: 'single', stem: 'Which is a greeting?', options: [{ key: 'A', text: 'Hello' }, { key: 'B', text: 'Goodbye' }], answer: ['A'], explanation: 'Hello is a greeting.' },
    { type: 'multiple', stem: 'Pick vowels.', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }, { key: 'C', text: 'c' }], answer: ['A', 'B'], explanation: '' }
  ]
});

function emptyData() {
  return { banks: [], progress: {}, wrong: [], settings: { theme: 'auto', sound: true }, settingsUpdatedAt: 0 };
}

// 由本地 data 生成与上传等价的 outbox
function dataToOutbox(data, seq = 0) {
  let result = { outbox: {}, seq };
  return enqueueChanges(result.outbox, fullUploadChanges(data, 1000), seq);
}

// 模拟云端写入函数（与 supabase/migrations 中 stxp_upsert_* 的语义一致）：
// LWW 表条件更新；progress / wrong_items / 译文在服务端原子合并。
const cloneJson = value => JSON.parse(JSON.stringify(value));
function makeCloud() {
  const tables = { courses: new Map(), chapters: new Map(), questions: new Map(), progress: new Map(), wrong_items: new Map(), preferences: new Map() };
  const keyOf = (kind, row) => outboxKey(kind, row);
  const keepNewer = (prev, row) => (!prev || row.updated_at >= prev.updated_at ? cloneJson(row) : prev);
  return {
    tables,
    upsert(kind, rows) {
      for (const row of rows || []) {
        const key = keyOf(kind, row);
        const prev = tables[kind].get(key);
        if (kind === 'progress') {
          tables[kind].set(key, prev ? { ...prev, data: mergeProgress(prev.data, row.data), updated_at: Math.max(prev.updated_at, row.updated_at) } : cloneJson(row));
        } else if (kind === 'wrong_items') {
          tables[kind].set(key, prev ? { ...prev, data: mergeWrongData(prev.data, row.data), updated_at: Math.max(prev.updated_at, row.updated_at) } : cloneJson(row));
        } else if (kind === 'questions') {
          const base = keepNewer(prev, row);
          const prevTr = prev?.translation?.stem ? prev.translation : null;
          const nextTr = row.translation?.stem ? row.translation : null;
          const translation = !prevTr ? nextTr : !nextTr ? prevTr : (Number(nextTr.updatedAt) || 0) > (Number(prevTr.updatedAt) || 0) ? nextTr : prevTr;
          tables[kind].set(key, cloneJson({ ...base, translation }));
        } else {
          tables[kind].set(key, cloneJson(keepNewer(prev, row)));
        }
      }
    },
    snapshot() {
      return Object.fromEntries(Object.entries(tables).map(([kind, map]) => [kind, [...map.values()].map(row => cloneJson(row))]));
    }
  };
}

function deviceData(overrides = {}) {
  const q = normalizeBank(bank());
  const courseId = courseIdFor(q.course), chapterId = chapterIdFor(q.chapter);
  const questions = q.questions.map((item, i) => ({ ...item, courseId, chapterId }));
  const data = emptyData();
  data.banks = [{ id: courseId, name: q.course, createdAt: 10, updatedAt: 10, chapters: [{ id: chapterId, name: q.chapter, createdAt: 10, updatedAt: 10, questions }] }];
  Object.assign(data, overrides);
  return { data, courseId, chapterId, questions };
}

test('stable ids: same normalized name yields same id across devices, independent of case/space/punctuation', () => {
  assert.equal(courseIdFor(' 跨文化交际·英语 '), courseIdFor('跨文化交际·英语。'));
  assert.equal(courseIdFor('Chapter 1'), courseIdFor('chapter 1'));
  assert.notEqual(courseIdFor('课程甲'), courseIdFor('课程乙'));
  assert.equal(chapterIdFor('Chapter1'), chapterIdFor(' chapter1 '));
  assert.notEqual(chapterIdFor('Chapter1'), chapterIdFor('Chapter2'));
  // 与旧随机 ID 形态不同：确定性的短哈希
  assert.match(courseIdFor('x'), /^c_[0-9a-z]+$/);
  assert.match(chapterIdFor('x'), /^ch_[0-9a-z]+$/);
});

test('two devices importing the same bank independently converge to the same entities (idempotent import)', () => {
  const a = deviceData(), b = deviceData();
  const cloudA = makeCloud();
  const outA = dataToOutbox(a.data);
  const grouped = groupOutbox(outA.outbox);
  for (const [kind, rows] of Object.entries(grouped)) cloudA.upsert(kind, rows);

  // 设备 B 独立导入后推送同一份题库（重复行）
  const outB = dataToOutbox(b.data);
  for (const [kind, rows] of Object.entries(groupOutbox(outB.outbox))) cloudA.upsert(kind, rows);

  const snapshot = cloudA.snapshot();
  assert.equal(snapshot.courses.length, 1);
  assert.equal(snapshot.chapters.length, 1);
  assert.equal(snapshot.questions.length, 2);
  assert.equal(snapshot.preferences.length, 1);

  const merged = mergeRemote(a.data, snapshot, { deviceId: 'A' });
  assert.equal(merged.banks.length, 1);
  assert.equal(merged.banks[0].chapters.length, 1);
  assert.deepEqual(merged.banks[0].chapters[0].questions.map(q => q.id), a.questions.map(q => q.id));
  assert.equal(merged.banks[0].chapters[0].questions[0].stem, 'Which is a greeting?');
});

test('LWW rename: newer updated_at wins and merge is commutative', () => {
  const base = deviceData();
  const renamedOld = structuredClone(base.data); renamedOld.banks[0].name = '旧名字'; renamedOld.banks[0].updatedAt = 200;
  const renamedNew = structuredClone(base.data); renamedNew.banks[0].name = '新名字'; renamedNew.banks[0].updatedAt = 300;
  const cloud = makeCloud();
  cloud.upsert('courses', [courseRow(renamedOld.banks[0], 200)]);
  cloud.upsert('courses', [courseRow(renamedNew.banks[0], 300)]);
  cloud.upsert('courses', [courseRow(renamedOld.banks[0], 200)]); // 陈旧设备再次推送旧行不应覆盖
  const snapshot = cloud.snapshot();
  // 服务端条件更新：陈旧设备的旧行不会覆盖新名字
  assert.equal(snapshot.courses[0].name, '新名字');
  const m1 = mergeRemote(renamedNew, snapshot, { deviceId: 'A' });
  const m2 = mergeRemote(renamedOld, { courses: [courseRow(renamedNew.banks[0], 300)], chapters: snapshot.chapters, questions: snapshot.questions }, { deviceId: 'B' });
  assert.equal(mergeRemote(renamedOld, { courses: [courseRow(renamedNew.banks[0], 300)] }).banks[0].name, '新名字');
  assert.equal(mergeRemote(renamedNew, { courses: [courseRow(renamedOld.banks[0], 200)] }).banks[0].name, '新名字');
  assert.equal(m1.banks[0].name, '新名字');
  assert.equal(m2.banks[0].name, '新名字');
});

test('translations sync but never bring AI secrets; newer translation wins', () => {
  const base = deviceData();
  const q0 = base.data.banks[0].chapters[0].questions[0];
  const withTranslation = structuredClone(base.data);
  withTranslation.banks[0].chapters[0].questions[0].translation = { stem: '哪个是问候语？', options: { A: '你好', B: '再见' }, updatedAt: 500 };
  const rows = groupOutbox(dataToOutbox(withTranslation).outbox);
  const row = rows.questions.find(r => r.id === q0.id);
  assert.ok(row.translation && row.translation.stem === '哪个是问候语？');
  assert.ok(!JSON.stringify(row).includes('apiKey'));

  // 平板同步后得到译文，无需 API Key
  const cloud = makeCloud();
  for (const [kind, list] of Object.entries(rows)) cloud.upsert(kind, list);
  const tablet = mergeRemote(emptyData(), cloud.snapshot(), { deviceId: 'tablet' });
  assert.equal(tablet.banks[0].chapters[0].questions[0].translation.stem, '哪个是问候语？');

  // 较旧的译文行不会覆盖较新的
  const older = { ...row, translation: { stem: '旧译文', options: {}, updatedAt: 400 }, updated_at: 9000 };
  const merged = mergeRemote(tablet, { questions: [older] }, { deviceId: 'tablet' });
  assert.equal(merged.banks[0].chapters[0].questions[0].translation.stem, '哪个是问候语？');
});

test('progress merge: union of mastery, max of bests, per-device attempts summed without double counting', () => {
  const a = { mastery: { q1: true }, cleared: true, bestStars: 3, bestScore: 700, bestCombo: 4, attemptsByDevice: { A: 2 }, lastPlayedAt: 100 };
  const b = { mastery: { q2: true }, cleared: false, bestStars: 1, bestScore: 900, bestCombo: 6, attemptsByDevice: { B: 1 }, lastPlayedAt: 200 };
  const merged = mergeProgress(a, b);
  assert.deepEqual(Object.keys(merged.mastery).sort(), ['q1', 'q2']);
  assert.equal(merged.cleared, true);
  assert.equal(merged.bestStars, 3);
  assert.equal(merged.bestScore, 900);
  assert.equal(merged.bestCombo, 6);
  assert.equal(merged.attempts, 3);
  assert.equal(merged.lastPlayedAt, 200);
  // 幂等：同一份数据重复合并不膨胀
  assert.equal(mergeProgress(merged, merged).attempts, 3);
  assert.equal(mergeProgress(mergeProgress(a, b), a).attempts, 3);
  // 旧版 attempts 数字兼容为 legacy 计数
  assert.equal(normalizeProgress({ attempts: 4, mastery: {} }).attempts, 4);
});

test('progress sync across devices: offline chapter results on two devices are both kept', () => {
  const base = deviceData();
  const key = `${base.courseId}|${base.chapterId}`;
  const qids = base.questions.map(q => q.id);
  const deviceA = { ...structuredClone(base.data), progress: { [key]: normalizeProgress({ mastery: { [qids[0]]: true }, cleared: true, bestStars: 3, bestScore: 500, bestCombo: 3, attemptsByDevice: { A: 1 }, lastPlayedAt: 100 }) } };
  const deviceB = { ...structuredClone(base.data), progress: { [key]: normalizeProgress({ mastery: { [qids[1]]: true }, cleared: false, bestStars: 0, bestScore: 200, bestCombo: 1, attemptsByDevice: { B: 1 }, lastPlayedAt: 200 }) } };
  const cloud = makeCloud();
  for (const dev of [deviceA, deviceB]) {
    const rows = groupOutbox(dataToOutbox(dev, 5).outbox);
    cloud.upsert('progress', rows.progress); // 服务端合并并发写入，不丢任何一台设备的次数
  }
  const snapshot = cloud.snapshot();
  assert.equal(snapshot.progress.length, 1);
  assert.equal(snapshot.progress[0].data.attemptsByDevice.A, 1);
  assert.equal(snapshot.progress[0].data.attemptsByDevice.B, 1);
  const merged = mergeRemote(deviceA, snapshot, { deviceId: 'A' });
  assert.equal(merged.progress[key].attempts, 2);
  assert.deepEqual(Object.keys(merged.progress[key].mastery).sort(), [...qids].sort());
  assert.equal(merged.progress[key].cleared, true);
  assert.equal(merged.progress[key].bestScore, 500);
  // 另一台设备也得到同样结果（结合自己本地的合并）
  const mergedB = mergeRemote(deviceB, snapshot, { deviceId: 'B' });
  assert.deepEqual(mergedB.progress[key], merged.progress[key]);
});

test('wrong items merge per-device counts, respect tombstones, and can resurrect with newer wrong answer', () => {
  const base = { key: 'c|ch|q', courseId: 'c', chapterId: 'ch', questionId: 'q' };
  let a = addWrongAnswer({ ...base, edges: true }, 'A', ['B'], 100);
  assert.equal(a.count, 1);
  const b = addWrongAnswer(addWrongAnswer({ ...base }, 'B', ['C'], 150), 'B', ['D'], 160);
  assert.equal(b.count, 2);
  const merged = mergeWrongData(a, b);
  assert.equal(merged.count, 3);
  assert.equal(merged.lastAt, 160);
  assert.deepEqual(merged.lastAnswer, ['D']);
  // 幂等
  assert.equal(mergeWrongData(merged, b).count, 3);

  // A 在错题重练中答对 → 墓碑
  const dead = tombstoneWrong(merged, 300);
  assert.equal(mergeWrongData(merged, dead).count, 0);
  // 旧计数不会复活它
  assert.equal(mergeWrongData(b, dead).count, 0);
  // B 在 300 之后再次答错 → 复活
  const revived = addWrongAnswer(dead, 'B', ['A'], 400);
  assert.equal(mergeWrongData(dead, revived).count, 1);
  assert.equal(mergeWrongData(merged, revived).count, 1);
});

test('wrong answers on deleted chapters are dropped from merged view', () => {
  const base = deviceData();
  const key = `${base.courseId}|${base.chapterId}`;
  const item = { key: `${key}|${base.questions[0].id}`, courseId: base.courseId, chapterId: base.chapterId, questionId: base.questions[0].id, ...addWrongAnswer(null, 'A', ['B'], 100) };
  const data = { ...base.data, wrong: [item] };
  const cloud = makeCloud();
  const rows = groupOutbox(dataToOutbox(data).outbox);
  for (const [kind, list] of Object.entries(rows)) cloud.upsert(kind, list);
  assert.equal(mergeRemote(emptyData(), cloud.snapshot()).wrong.length, 1);
  // 章节被删除（墓碑行更新时间更晚）
  cloud.upsert('chapters', [chapterRow(base.courseId, { id: base.chapterId, name: 'Chapter1', createdAt: 10 }, 5000, 5000)]);
  const after = mergeRemote(emptyData(), cloud.snapshot());
  assert.equal(after.wrong.length, 0);
  assert.equal(after.banks[0].chapters.length, 0);
  // 章节里的旧题也不会显示
  assert.equal(after.banks[0].chapters.length, 0);
});

test('outbox coalesces by entity, keeps newest payload, clears only pushed seq', () => {
  const base = deviceData();
  const row1 = courseRow(base.data.banks[0], 10);
  const row2 = { ...courseRow(base.data.banks[0], 20), name: '改名' };
  let out = enqueueChanges({}, [{ kind: 'courses', row: row1 }], 0);
  out = enqueueChanges(out.outbox, [{ kind: 'courses', row: row2 }], out.seq);
  assert.equal(Object.keys(out.outbox).length, 1);
  const key = outboxKey('courses', row1);
  assert.equal(out.outbox[key].row.name, '改名');
  assert.equal(out.outbox[key].seq, 2);

  out = enqueueChanges(out.outbox, [{ kind: 'preferences', row: preferenceRow({ theme: 'dark', sound: false }, 50) }], out.seq);
  assert.equal(Object.keys(out.outbox).length, 2);
  const left = clearPushed(out.outbox, 2);
  assert.deepEqual(Object.keys(left), ['preferences']);
  assert.equal(groupOutbox(out.outbox).preferences[0].data.theme, 'dark');
});

test('preferences are LWW and only carry theme/sound', () => {
  const local = { ...deviceData().data, settings: { theme: 'light', sound: true }, settingsUpdatedAt: 100 };
  const remote = { preferences: [{ data: { theme: 'dark', sound: false }, updated_at: 200 }] };
  assert.equal(mergeRemote(local, remote).settings.theme, 'dark');
  const older = { preferences: [{ data: { theme: 'dark', sound: false }, updated_at: 50 }] };
  assert.equal(mergeRemote(local, older).settings.theme, 'light');
  const row = preferenceRow({ theme: 'dark', sound: true, ai: { apiKey: 'sk-secret' } }, 1);
  assert.deepEqual(Object.keys(row.data).sort(), ['shuffleOptions', 'sound', 'theme']);
  assert.ok(!JSON.stringify(row).includes('sk-secret'));
});

test('backup v2 strips API key on export and ignores any key inside imported backups', () => {
  const base = deviceData();
  const secrets = { ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: 'sk-live-secret-123' } };
  const backup = buildBackup({ ...base.data, settings: { theme: 'dark', sound: false } }, secrets, new Date('2026-12-17T00:00:00Z'));
  assert.equal(backup.schema, BACKUP_SCHEMA_V2);
  assert.equal(backup.schemaVersion, 2);
  const text = JSON.stringify(backup);
  assert.ok(!text.includes('sk-live-secret-123'));
  assert.ok(!text.includes('apiKey'));
  assert.equal(backup.settings.ai.model, 'deepseek-chat');
  assert.equal(backup.settings.theme, 'dark');

  const restored = parseBackup(backup);
  assert.equal(restored.banks.length, 1);
  assert.equal(restored.settings.theme, 'dark');
  assert.equal(restored.settings.sound, false);
  assert.equal(restored.ai.model, 'deepseek-chat');
  assert.ok(!('apiKey' in restored.ai));

  // v1 备份（Settings 里带 apiKey）也被接受且剔除密钥
  const v1 = { schema: 'stxp-backup/v1', exportedAt: '2026-12-16T00:00:00Z', banks: backup.banks, progress: {}, wrong: [], settings: { theme: 'auto', sound: true, ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: 'sk-old-key' } } };
  const parsedV1 = parseBackup(v1);
  assert.equal(parsedV1.schemaVersion, 1);
  assert.ok(!JSON.stringify(parsedV1).includes('sk-old-key'));
  assert.throws(() => parseBackup({ schema: 'other', banks: [] }), /备份/);
  assert.throws(() => parseBackup(null), /备份/);
});

test('restore while signed in: backup rows are queued and missing local entities become tombstones', () => {
  const base = deviceData();
  const oldData = structuredClone(base.data);
  const qNew = normalizeBank(bank()).questions[0];
  const newData = {
    banks: [{ id: base.courseId, name: base.data.banks[0].name, createdAt: 10, updatedAt: 10, chapters: [{ id: 'ch_other', name: '另一章', createdAt: 10, updatedAt: 10, questions: [qNew] }] }],
    progress: {}, wrong: [], settings: { theme: 'auto', sound: true }
  };
  const changes = restoreChanges(oldData, newData, 5000);
  const groups = groupOutbox(enqueueChanges({}, changes, 0).outbox);
  assert.equal(groups.courses.length, 1);
  assert.equal(groups.courses[0].deleted_at, 0);
  // 旧章节变成墓碑
  const deadChapter = groups.chapters.find(row => row.id === base.chapterId);
  assert.equal(deadChapter.deleted_at, 5000);
  // 新章节与其题目入库
  assert.equal(groups.chapters.find(row => row.id === 'ch_other').deleted_at, 0);
  assert.ok(groups.questions.some(row => row.chapter_id === 'ch_other' && row.id === qNew.id && row.deleted_at === 0));
  // 旧章节下题目写墓碑
  for (const q of base.questions) {
    const row = groups.questions.find(r => r.chapter_id === base.chapterId && r.id === q.id);
    assert.equal(row.deleted_at, 5000);
  }
  // 偏好行也在队列中
  assert.equal(groups.preferences.length, 1);
});
