// 同步核心：纯函数，不依赖浏览器或网络，可直接在 Node 中测试。
// 行（row）与云端表结构一一对应；本地 data 结构保持应用原有形状：
//   { banks, progress, wrong, settings:{theme,sound}, settingsUpdatedAt }
import { normalizeQuestion } from './core.js';

export const SYNC_KINDS = ['courses', 'chapters', 'questions', 'progress', 'wrong_items', 'preferences'];
export const BACKUP_SCHEMA_V2 = 'stxp-backup/v2';
export const BACKUP_SCHEMA_V1 = 'stxp-backup/v1';

const clone = value => (value == null ? value : structuredClone(value));
const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);

// ---------------------------------------------------------------------------
// 行构造器
// ---------------------------------------------------------------------------

export function courseRow(course, updatedAt = course.updatedAt || Date.now(), deletedAt = 0) {
  return {
    id: String(course.id),
    name: String(course.name ?? '').trim() || '未命名课程',
    is_demo: Boolean(course.demo),
    created_at: num(course.createdAt, num(updatedAt)),
    updated_at: num(updatedAt),
    deleted_at: num(deletedAt)
  };
}

export function chapterRow(courseId, chapter, updatedAt = chapter.updatedAt || Date.now(), deletedAt = 0) {
  return {
    course_id: String(courseId),
    id: String(chapter.id),
    name: String(chapter.name ?? '').trim() || '未命名章节',
    created_at: num(chapter.createdAt, num(updatedAt)),
    updated_at: num(updatedAt),
    deleted_at: num(deletedAt)
  };
}

export function questionData(question, position = 0) {
  const { translation, courseId, chapterId, courseName, chapterName, ...rest } = question || {};
  return { ...clone(rest), position: num(position) };
}

export function questionRow(courseId, chapterId, question, { updatedAt = Date.now(), deletedAt = 0, position = 0 } = {}) {
  const translation = question?.translation && typeof question.translation === 'object' && question.translation.stem
    ? clone(question.translation) : null;
  return {
    course_id: String(courseId),
    chapter_id: String(chapterId),
    id: String(question.id),
    data: questionData(question, position),
    translation,
    updated_at: num(updatedAt),
    deleted_at: num(deletedAt)
  };
}

// ---------------------------------------------------------------------------
// 进度：按设备计数并集合并
// ---------------------------------------------------------------------------

export function normalizeProgress(progress = {}, deviceId = null) {
  const attemptsByDevice = {};
  if (progress && typeof progress.attemptsByDevice === 'object' && progress.attemptsByDevice) {
    for (const [device, count] of Object.entries(progress.attemptsByDevice)) {
      const value = Math.max(0, Math.floor(num(count)));
      if (value) attemptsByDevice[device] = value;
    }
  }
  if (!Object.keys(attemptsByDevice).length && num(progress?.attempts) > 0) {
    attemptsByDevice[deviceId || 'legacy'] = Math.floor(num(progress.attempts));
  }
  const mastery = {};
  for (const [questionId, learned] of Object.entries(progress?.mastery || {})) if (learned) mastery[questionId] = true;
  return {
    mastery,
    cleared: Boolean(progress?.cleared),
    bestStars: Math.max(0, num(progress?.bestStars)),
    bestScore: Math.max(0, num(progress?.bestScore)),
    bestCombo: Math.max(0, num(progress?.bestCombo)),
    attempts: Object.values(attemptsByDevice).reduce((sum, n) => sum + n, 0),
    attemptsByDevice,
    lastPlayedAt: Math.max(0, num(progress?.lastPlayedAt))
  };
}

export function progressData(progress) {
  const normalized = normalizeProgress(progress);
  return {
    mastery: normalized.mastery,
    cleared: normalized.cleared,
    bestStars: normalized.bestStars,
    bestScore: normalized.bestScore,
    bestCombo: normalized.bestCombo,
    attemptsByDevice: normalized.attemptsByDevice,
    lastPlayedAt: normalized.lastPlayedAt
  };
}

export function progressRow(courseId, chapterId, progress, updatedAt = Date.now()) {
  return { course_id: String(courseId), chapter_id: String(chapterId), data: progressData(progress), updated_at: num(updatedAt) };
}

export function mergeProgress(a, b) {
  const left = normalizeProgress(a), right = normalizeProgress(b);
  const attemptsByDevice = { ...left.attemptsByDevice };
  for (const [device, count] of Object.entries(right.attemptsByDevice)) {
    attemptsByDevice[device] = Math.max(attemptsByDevice[device] || 0, count);
  }
  return normalizeProgress({
    mastery: { ...left.mastery, ...right.mastery },
    cleared: left.cleared || right.cleared,
    bestStars: Math.max(left.bestStars, right.bestStars),
    bestScore: Math.max(left.bestScore, right.bestScore),
    bestCombo: Math.max(left.bestCombo, right.bestCombo),
    attemptsByDevice,
    lastPlayedAt: Math.max(left.lastPlayedAt, right.lastPlayedAt)
  });
}

// ---------------------------------------------------------------------------
// 错题：每设备计数 + 删除墓碑（删除后更晚的答错可复活）
// ---------------------------------------------------------------------------

function summarizeWrong(counts, deletedAt) {
  const alive = {};
  for (const [device, entry] of Object.entries(counts)) {
    const n = Math.max(0, Math.floor(num(entry?.n)));
    const at = Math.max(0, num(entry?.at));
    if (n > 0 && at > deletedAt) alive[device] = { n, at, answer: entry?.answer ?? null };
  }
  const entries = Object.values(alive);
  const latest = entries.reduce((best, entry) => (!best || entry.at > best.at ? entry : best), null);
  return {
    counts: alive,
    deletedAt,
    count: entries.reduce((sum, entry) => sum + entry.n, 0),
    lastAt: latest ? latest.at : 0,
    lastAnswer: latest ? latest.answer : null
  };
}

export function normalizeWrongData(item = {}) {
  const deletedAt = Math.max(0, num(item?.deletedAt));
  const counts = {};
  if (item && typeof item.counts === 'object' && item.counts) {
    for (const [device, entry] of Object.entries(item.counts)) counts[device] = entry;
  } else if (num(item?.count) > 0) {
    // 兼容旧版（v1 备份）：没有按设备计数，视为一条历史计数
    counts.legacy = { n: Math.floor(num(item.count)), at: Math.max(deletedAt + 1, num(item.lastAt) || 1), answer: item.lastAnswer ?? null };
  }
  return summarizeWrong(counts, deletedAt);
}

export function mergeWrongData(a, b) {
  const left = normalizeWrongData(a), right = normalizeWrongData(b);
  const deletedAt = Math.max(left.deletedAt, right.deletedAt);
  const counts = {};
  for (const source of [left.counts, right.counts]) {
    for (const [device, entry] of Object.entries(source)) {
      const prev = counts[device];
      if (!prev || entry.at > prev.at || (entry.at === prev.at && entry.n > prev.n)) counts[device] = { ...entry };
    }
  }
  return summarizeWrong(counts, deletedAt);
}

export function wrongRow(item, updatedAt = Date.now()) {
  const data = normalizeWrongData(item);
  return {
    key: String(item.key),
    course_id: String(item.courseId ?? ''),
    chapter_id: String(item.chapterId ?? ''),
    question_id: String(item.questionId ?? ''),
    data: { counts: data.counts, deletedAt: data.deletedAt },
    updated_at: num(updatedAt)
  };
}

export function wrongItemFromRow(row) {
  const data = normalizeWrongData(row.data);
  return { key: String(row.key), courseId: String(row.course_id ?? ''), chapterId: String(row.chapter_id ?? ''), questionId: String(row.question_id ?? ''), ...data };
}

// 本地记录一次答错：只增加本设备的计数
export function addWrongAnswer(item, deviceId, response, now = Date.now()) {
  const base = item ? normalizeWrongData(item) : { counts: {}, deletedAt: 0 };
  const prev = base.counts[deviceId];
  const counts = { ...base.counts, [deviceId]: { n: (prev?.n || 0) + 1, at: now, answer: clone(response ?? null) } };
  return summarizeWrong(counts, base.deletedAt);
}

// 本地错题重练答对 / 移出 / 清空：写墓碑
export function tombstoneWrong(item, now = Date.now()) {
  return { counts: {}, deletedAt: now, count: 0, lastAt: 0, lastAnswer: null };
}

// ---------------------------------------------------------------------------
// 偏好设置（仅主题与提示音；AI 密钥永不在此）
// ---------------------------------------------------------------------------

export function preferenceData(settings = {}) {
  return {
    theme: ['auto', 'light', 'dark'].includes(settings?.theme) ? settings.theme : 'auto',
    sound: settings?.sound !== false,
    shuffleOptions: settings?.shuffleOptions !== false
  };
}

export function preferenceRow(settings, updatedAt = Date.now()) {
  return { data: preferenceData(settings), updated_at: num(updatedAt) };
}

// ---------------------------------------------------------------------------
// Outbox：按实体键合并，保留最新完整行（含墓碑），带递增 seq
// ---------------------------------------------------------------------------

export function outboxKey(kind, row) {
  switch (kind) {
    case 'courses': return `courses:${row.id}`;
    case 'chapters': return `chapters:${row.course_id}|${row.id}`;
    case 'questions': return `questions:${row.course_id}|${row.chapter_id}|${row.id}`;
    case 'progress': return `progress:${row.course_id}|${row.chapter_id}`;
    case 'wrong_items': return `wrong_items:${row.key}`;
    case 'preferences': return 'preferences';
    default: throw new Error(`未知的同步数据类型：${kind}`);
  }
}

export function enqueueChanges(outbox, changes, nextSeq) {
  const next = { ...outbox };
  let seq = nextSeq;
  for (const change of changes) {
    if (!change?.kind || !change?.row) continue;
    seq += 1;
    const key = outboxKey(change.kind, change.row);
    next[key] = { key, kind: change.kind, row: clone(change.row), seq };
  }
  return { outbox: next, seq };
}

export function clearPushed(outbox, pushedSeq) {
  const next = {};
  for (const [key, entry] of Object.entries(outbox)) if (entry.seq > pushedSeq) next[key] = entry;
  return next;
}

export function groupOutbox(outbox) {
  const groups = Object.fromEntries(SYNC_KINDS.map(kind => [kind, []]));
  const entries = Object.values(outbox).sort((a, b) => a.seq - b.seq);
  for (const entry of entries) if (groups[entry.kind]) groups[entry.kind].push(entry.row);
  return groups;
}

// ---------------------------------------------------------------------------
// 合并：云端全量 + 尚未推送的 outbox + 本地实时数据
// ---------------------------------------------------------------------------

function lwwRow(prev, incoming) {
  if (!prev) return incoming;
  if (!incoming) return prev;
  if (num(incoming.updated_at) > num(prev.updated_at)) return incoming;
  if (num(incoming.updated_at) < num(prev.updated_at)) return prev;
  // 时间相同：确定性地取内容序列化后较大者，保证任意设备合并结果一致
  return JSON.stringify(incoming) >= JSON.stringify(prev) ? incoming : prev;
}

function newerTranslation(a, b) {
  const left = a?.stem ? a : null, right = b?.stem ? b : null;
  if (!left) return right ? clone(right) : null;
  if (!right) return clone(left);
  return num(right.updatedAt) > num(left.updatedAt) ? clone(right) : clone(left);
}

function mergeQuestionRow(prev, incoming) {
  if (!prev) return incoming;
  if (!incoming) return prev;
  const base = lwwRow(prev, incoming);
  return { ...base, translation: newerTranslation(prev.translation, incoming.translation) };
}

export function mergeRemote(localData, remote = {}, { deviceId = 'local', pending = {} } = {}) {
  const courses = new Map(), chapters = new Map(), questions = new Map();
  for (const row of remote.courses || []) courses.set(row.id, row);
  for (const row of remote.chapters || []) chapters.set(`${row.course_id}|${row.id}`, row);
  for (const row of remote.questions || []) questions.set(`${row.course_id}|${row.chapter_id}|${row.id}`, row);

  const pendingEntries = Object.values(pending || {});

  // 尚未推送的 LWW 行覆盖到云端视图上
  for (const entry of pendingEntries) {
    const row = entry.row;
    if (entry.kind === 'courses') courses.set(row.id, lwwRow(courses.get(row.id), row));
    else if (entry.kind === 'chapters') chapters.set(`${row.course_id}|${row.id}`, lwwRow(chapters.get(`${row.course_id}|${row.id}`), row));
    else if (entry.kind === 'questions') {
      const key = `${row.course_id}|${row.chapter_id}|${row.id}`;
      questions.set(key, mergeQuestionRow(questions.get(key), row));
    }
  }

  // 本地实时数据也参与 LWW 覆盖：即使云端返回不完整，本地也不会凭空丢失
  for (const course of localData?.banks || []) {
    const courseUpdatedAt = num(course.updatedAt, num(course.createdAt));
    courses.set(course.id, lwwRow(courses.get(course.id), courseRow(course, courseUpdatedAt, 0)));
    for (const chapter of course.chapters || []) {
      const chapterUpdatedAt = num(chapter.updatedAt, num(chapter.createdAt, courseUpdatedAt));
      const chapterKey = `${course.id}|${chapter.id}`;
      chapters.set(chapterKey, lwwRow(chapters.get(chapterKey), chapterRow(course.id, chapter, chapterUpdatedAt, 0)));
      (chapter.questions || []).forEach((question, position) => {
        const key = `${course.id}|${chapter.id}|${question.id}`;
        const row = questionRow(course.id, chapter.id, question, { updatedAt: chapterUpdatedAt, position });
        questions.set(key, mergeQuestionRow(questions.get(key), row));
      });
    }
  }

  const liveCourses = [...courses.values()].filter(row => !num(row.deleted_at))
    .sort((a, b) => num(a.created_at) - num(b.created_at) || String(a.id).localeCompare(String(b.id)));

  const liveChapterKeys = new Set();
  const banks = [];
  for (const course of liveCourses) {
    const liveChapters = [...chapters.values()]
      .filter(row => row.course_id === course.id && !num(row.deleted_at))
      .sort((a, b) => num(a.created_at) - num(b.created_at) || String(a.id).localeCompare(String(b.id)));
    const chapterList = [];
    for (const chapter of liveChapters) {
      liveChapterKeys.add(`${course.id}|${chapter.id}`);
      const liveQuestions = [...questions.values()]
        .filter(row => row.course_id === course.id && row.chapter_id === chapter.id && !num(row.deleted_at))
        .sort((a, b) => num(a.data?.position) - num(b.data?.position) || String(a.id).localeCompare(String(b.id)));
      const questionList = liveQuestions.map(row => {
        const { position, ...data } = row.data || {};
        return { ...clone(data), translation: row.translation?.stem ? clone(row.translation) : null };
      });
      chapterList.push({ id: chapter.id, name: chapter.name, createdAt: num(chapter.created_at), updatedAt: num(chapter.updated_at), questions: questionList });
    }
    banks.push({ id: course.id, name: course.name, ...(course.is_demo ? { demo: true } : {}), createdAt: num(course.created_at), updatedAt: num(course.updated_at), chapters: chapterList });
  }

  // 进度：并集合并（云端行 + 待推送行 + 本地实时状态）
  const progressMap = new Map();
  const mergeProgressAt = (key, value) => {
    const prev = progressMap.get(key);
    progressMap.set(key, prev ? mergeProgress(prev, value) : normalizeProgress(value, deviceId));
  };
  for (const row of remote.progress || []) mergeProgressAt(`${row.course_id}|${row.chapter_id}`, row.data);
  for (const entry of pendingEntries) if (entry.kind === 'progress') mergeProgressAt(`${entry.row.course_id}|${entry.row.chapter_id}`, entry.row.data);
  for (const [key, value] of Object.entries(localData?.progress || {})) mergeProgressAt(key, value);
  const progress = {};
  for (const [key, value] of progressMap) {
    if (!liveChapterKeys.has(key)) continue;
    if (value.lastPlayedAt || value.attempts || value.cleared || Object.keys(value.mastery).length) progress[key] = value;
  }

  // 错题：按设备计数合并；墓碑过滤；已删除章节的错题不保留
  const wrongMap = new Map();
  const mergeWrongAt = (row, meta) => {
    const prev = wrongMap.get(row.key);
    const merged = mergeWrongData(prev ? prev.data : {}, row.data ?? row);
    wrongMap.set(row.key, {
      key: String(row.key),
      courseId: String(meta?.courseId ?? prev?.courseId ?? ''),
      chapterId: String(meta?.chapterId ?? prev?.chapterId ?? ''),
      questionId: String(meta?.questionId ?? prev?.questionId ?? ''),
      data: merged
    });
  };
  for (const row of remote.wrong_items || []) mergeWrongAt(row, { courseId: row.course_id, chapterId: row.chapter_id, questionId: row.question_id });
  for (const entry of pendingEntries) if (entry.kind === 'wrong_items') mergeWrongAt(entry.row, { courseId: entry.row.course_id, chapterId: entry.row.chapter_id, questionId: entry.row.question_id });
  for (const item of localData?.wrong || []) mergeWrongAt(item, item);
  const wrong = [...wrongMap.values()]
    .filter(entry => entry.data.count > 0 && liveChapterKeys.has(`${entry.courseId}|${entry.chapterId}`))
    .map(entry => ({ key: entry.key, courseId: entry.courseId, chapterId: entry.chapterId, questionId: entry.questionId, ...entry.data }))
    .sort((a, b) => b.lastAt - a.lastAt || a.key.localeCompare(b.key));

  // 偏好设置：LWW
  const remotePref = (remote.preferences || [])[0];
  let prefRow = remotePref ? { data: preferenceData(remotePref.data), updated_at: num(remotePref.updated_at) } : null;
  for (const entry of pendingEntries) {
    if (entry.kind === 'preferences' && (!prefRow || num(entry.row.updated_at) >= prefRow.updated_at)) prefRow = entry.row;
  }
  const localPrefAt = num(localData?.settingsUpdatedAt);
  const localPrefRow = localData?.settings ? { data: preferenceData(localData.settings), updated_at: localPrefAt } : null;
  if (localPrefRow && (!prefRow || localPrefAt > prefRow.updated_at)) prefRow = localPrefRow;
  const settings = preferenceData(prefRow?.data || localData?.settings || {});

  return { banks, progress, wrong, settings, settingsUpdatedAt: prefRow ? num(prefRow.updated_at) : 0 };
}

// ---------------------------------------------------------------------------
// 上传/恢复：把整份本地数据转成待推送行
// ---------------------------------------------------------------------------

// 把整份本地数据转成待推送行。preserveTimestamps=true 时沿用各实体自己的更新时间，
// 用于“合并本机与账号”：LWW 字段仍由时间较新的一方胜出；false 时全部记为当前时间（备份恢复覆盖）。
export function uploadAllChanges(data, { now = Date.now(), preserveTimestamps = false } = {}) {
  const items = [];
  for (const course of data.banks || []) {
    const courseAt = preserveTimestamps ? num(course.updatedAt, num(course.createdAt, now)) : now;
    items.push({ kind: 'courses', row: courseRow(course, courseAt, 0) });
    for (const chapter of course.chapters || []) {
      const chapterAt = preserveTimestamps ? num(chapter.updatedAt, num(chapter.createdAt, courseAt)) : now;
      items.push({ kind: 'chapters', row: chapterRow(course.id, chapter, chapterAt, 0) });
      (chapter.questions || []).forEach((question, position) => {
        items.push({ kind: 'questions', row: questionRow(course.id, chapter.id, question, { updatedAt: preserveTimestamps ? chapterAt : now, position }) });
      });
    }
  }
  for (const [key, progress] of Object.entries(data.progress || {})) {
    const [courseId, chapterId] = key.split('|');
    if (courseId && chapterId) items.push({ kind: 'progress', row: progressRow(courseId, chapterId, progress, now) });
  }
  for (const item of data.wrong || []) items.push({ kind: 'wrong_items', row: wrongRow(item, now) });
  const prefAt = preserveTimestamps ? Math.max(num(data.settingsUpdatedAt), 1) : now;
  items.push({ kind: 'preferences', row: preferenceRow(data.settings, prefAt) });
  return items;
}

export function fullUploadChanges(data, now = Date.now()) {
  return uploadAllChanges(data, { now, preserveTimestamps: false });
}

// 备份恢复（已登录时）：备份中的实体全部入队（记为当前时间）；
// 本机原有而备份没有的实体写墓碑；旧数据中备份没有的错题写删除墓碑。
export function restoreChanges(oldData, newData, now = Date.now()) {
  const items = uploadAllChanges(newData, { now, preserveTimestamps: false });
  const newCourseIds = new Set((newData.banks || []).map(course => course.id));
  const newChapterKeys = new Set(), newQuestionKeys = new Set(), newWrongKeys = new Set();
  for (const course of newData.banks || []) for (const chapter of course.chapters || []) {
    newChapterKeys.add(`${course.id}|${chapter.id}`);
    for (const question of chapter.questions || []) newQuestionKeys.add(`${course.id}|${chapter.id}|${question.id}`);
  }
  for (const item of newData.wrong || []) newWrongKeys.add(item.key);
  for (const course of oldData.banks || []) {
    const courseGone = !newCourseIds.has(course.id);
    if (courseGone) items.push({ kind: 'courses', row: courseRow(course, now, now) });
    for (const chapter of course.chapters || []) {
      const chapterGone = courseGone || !newChapterKeys.has(`${course.id}|${chapter.id}`);
      if (chapterGone) items.push({ kind: 'chapters', row: chapterRow(course.id, chapter, now, now) });
      (chapter.questions || []).forEach((question, position) => {
        if (chapterGone || !newQuestionKeys.has(`${course.id}|${chapter.id}|${question.id}`)) {
          items.push({ kind: 'questions', row: questionRow(course.id, chapter.id, question, { updatedAt: now, deletedAt: now, position }) });
        }
      });
    }
  }
  for (const item of oldData.wrong || []) {
    if (!newWrongKeys.has(item.key)) items.push({ kind: 'wrong_items', row: wrongRow({ ...item, ...tombstoneWrong(item, now) }, now) });
  }
  return items;
}

// ---------------------------------------------------------------------------
// 备份导出/解析：永不含 API Key
// ---------------------------------------------------------------------------

export function buildBackup(data, secrets = {}, now = new Date()) {
  const ai = secrets?.ai || {};
  return {
    schema: BACKUP_SCHEMA_V2,
    schemaVersion: 2,
    exportedAt: now.toISOString(),
    banks: clone(data.banks || []),
    progress: clone(data.progress || {}),
    wrong: clone(data.wrong || []),
    settings: {
      ...preferenceData(data.settings),
      ai: { endpoint: String(ai.endpoint || ''), model: String(ai.model || '') }
    }
  };
}

export function parseBackup(parsed) {
  if (!parsed || typeof parsed !== 'object') throw new Error('备份文件格式无效。');
  if (![BACKUP_SCHEMA_V1, BACKUP_SCHEMA_V2].includes(parsed.schema)) throw new Error('这不是「刷题通关」的备份文件（格式标识不匹配）。');
  if (!Array.isArray(parsed.banks)) throw new Error('备份缺少题库列表。');
  const banks = parsed.banks.map((course, i) => {
    if (!course || typeof course !== 'object' || !course.id || !course.name || !Array.isArray(course.chapters)) throw new Error(`备份中的第 ${i + 1} 门课程格式无效。`);
    return {
      id: String(course.id),
      name: String(course.name),
      ...(course.demo ? { demo: true } : {}),
      createdAt: num(course.createdAt, Date.now()),
      updatedAt: num(course.updatedAt, Date.now()),
      chapters: course.chapters.map((chapter, j) => {
        if (!chapter || typeof chapter !== 'object' || !chapter.id || !chapter.name || !Array.isArray(chapter.questions)) throw new Error(`课程「${course.name}」的第 ${j + 1} 个章节格式无效。`);
        return {
          id: String(chapter.id),
          name: String(chapter.name),
          createdAt: num(chapter.createdAt, Date.now()),
          updatedAt: num(chapter.updatedAt, Date.now()),
          questions: chapter.questions.map((question, k) => normalizeQuestion(question, k))
        };
      })
    };
  });
  const progress = {};
  for (const [key, value] of Object.entries(parsed.progress && typeof parsed.progress === 'object' ? parsed.progress : {})) {
    if (key.includes('|') && value && typeof value === 'object') progress[key] = normalizeProgress(value);
  }
  const wrong = (Array.isArray(parsed.wrong) ? parsed.wrong : []).filter(item => item && typeof item === 'object' && item.key).map(item => ({
    key: String(item.key),
    courseId: String(item.courseId ?? ''),
    chapterId: String(item.chapterId ?? ''),
    questionId: String(item.questionId ?? ''),
    ...normalizeWrongData(item)
  }));
  const rawSettings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {};
  const rawAi = rawSettings.ai && typeof rawSettings.ai === 'object' ? rawSettings.ai : {};
  return {
    schemaVersion: parsed.schema === BACKUP_SCHEMA_V2 ? 2 : 1,
    banks,
    progress,
    wrong,
    settings: preferenceData(rawSettings),
    // 明确只挑非秘密字段：备份里的任何 apiKey 字段都会被忽略
    ai: { endpoint: String(rawAi.endpoint || ''), model: String(rawAi.model || '') }
  };
}
