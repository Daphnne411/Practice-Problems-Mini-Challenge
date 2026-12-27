// 刷题通关 · 应用层
// 界面渲染、练习流程（闯关 / 学习 / 随机练习 / 错题 / 模拟考试）、题库管理与账号面板，
// 以及与同步引擎、本地 IndexedDB 存储的衔接。

import {
  normalizeBank, normalizeQuestion, gradeQuestion, sampleQuestions, shuffledOptions,
  createChapterRun, answerChapter, sanitizeHtml, courseIdFor, chapterIdFor, shuffle, splitEssayQuestions, normalizeBatch
} from './core.js';
import {
  readState, saveData, saveSecrets, saveDevice, saveSyncMeta, putOutboxEntries,
  deleteOutboxKeys, clearAccountLocal, normalizeData, normalizeSecrets, DEFAULT_DATA, DEFAULT_SECRETS
} from './store.js';
import { createSyncEngine, createSessionStore } from './sync.js';
import {
  enqueueChanges, outboxKey, progressRow, wrongRow, courseRow, chapterRow, questionRow,
  preferenceRow, addWrongAnswer, tombstoneWrong, normalizeProgress, restoreChanges, buildBackup, parseBackup
} from './sync-core.js';
import { demoBank } from './demo-data.js';
import { translateQuestion, isRetryableAiError } from './ai.js';
import config from './config.js';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const $app = document.querySelector('#app');
const toastEl = document.querySelector('#toast');
const fileInput = document.querySelector('#file-import');

const MODE_TITLE = { chapter: '章节闯关', study: '学习模式', random: '随机练习', wrong: '错题重练', exam: '模拟考试' };
const PHASE_TEXT = { local: '本地模式', signedOut: '未登录', syncing: '同步中', synced: '已同步', pending: '待同步', offline: '离线', error: '同步失败', expired: '需重新登录' };
const NAV_ITEMS = [['/', '首页', 'home'], ['/practice', '练习', 'shuffle'], ['/wrong', '错题', 'bookmark'], ['/exam', '考试', 'exam'], ['/settings', '设置', 'settings']];
const ICON_PATHS = {
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5"/>',
  shuffle: '<path d="M3 7h4l10 10h4"/><path d="M3 17h4l10-10h4"/><path d="m18 4 3 3-3 3"/><path d="m18 14 3 3-3 3"/>',
  bookmark: '<path d="M6.5 3.5h11a1 1 0 0 1 1 1V21l-6.5-4-6.5 4V4.5a1 1 0 0 1 1-1z"/>',
  exam: '<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 3h6v3H9z"/><path d="M9 11h6M9 15h4"/>',
  settings: '<path d="M4 7h9M17 7h3M4 12h3M11 12h9M4 17h11M19 17h1"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="17" r="2"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6"/><path d="M20 5v6h-6"/>',
  trophy: '<path d="M8 4h8v5a4 4 0 0 1-8 0V4z"/><path d="M8 6H5a2 2 0 0 0 2 4h1M16 6h3a2 2 0 0 1-2 4h-1"/><path d="M12 13v4M8.5 20h7M10 17h4"/>',
  edit: '<path d="M4 20h4l10-10-4-4L4 16v4z"/><path d="m13.5 6.5 4 4"/>',
};

// ---------------------------------------------------------------------------
// 运行时状态
// ---------------------------------------------------------------------------

let state = null;            // readState() 的整份本地状态
let engine = null;           // 同步引擎
let syncStatus = { configured: false, mode: 'local', phase: 'local', pending: 0, email: '', lastSyncedAt: 0, error: '' };
let play = null;             // 当前练习会话
let lastFinished = null;     // 刚结束的一轮，用于"再练一次"和结果页
let translating = null;      // { chapterKey, done, total }
let clockTimer = 0;
let cooldownTimer = 0;
let toastTimer = 0;
let ui = { login: emptyLogin() };

function emptyLogin() { return { email: '', code: '', sent: false, busy: false, error: '', notice: '', cooldownUntil: 0 }; }

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const route = () => location.hash.slice(1) || '/';
const pkey = (cid, chid) => `${cid}|${chid}`;
const qkey = (cid, chid, qid) => `${cid}|${chid}|${qid}`;

function icon(name, size = 22) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
}

function toast(message, duration = 2800) {
  if (!toastEl) return;
  toastEl.textContent = message;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), duration);
}

function go(path) {
  if (location.hash.slice(1) === path) render();
  else location.hash = path;
}

function navigate(path) {
  play = null; lastFinished = null; clearTimeout(clockTimer);
  go(path);
}

function fmtWhen(ts) {
  if (!ts) return '尚未同步';
  const diff = Date.now() - ts;
  if (diff < 60e3) return '刚刚';
  if (diff < 3600e3) return `${Math.floor(diff / 60e3)} 分钟前`;
  const d = new Date(ts), now = new Date();
  if (d.toDateString() === now.toDateString()) return `今天 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function isBlankResponse(resp) {
  if (resp == null) return true;
  if (Array.isArray(resp)) return resp.every(v => !String(v ?? '').trim());
  return !String(resp).trim();
}

function tone(correct) {
  if (!state?.data?.settings?.sound) return;
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    const ctx = new Audio(), osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.frequency.value = correct ? 660 : 220;
    gain.gain.value = 0.045;
    osc.connect(gain); gain.connect(ctx.destination);
    osc.start(); osc.stop(ctx.currentTime + 0.12);
    osc.onended = () => ctx.close();
  } catch { /* 提示音只是可选反馈 */ }
}

// ---------------------------------------------------------------------------
// 主题与同步状态徽标
// ---------------------------------------------------------------------------

function applyTheme() {
  const pref = state?.data?.settings?.theme || 'auto';
  const dark = pref === 'dark' || (pref === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#0d1216' : '#f4f6f7');
}

const syncPhase = () => syncStatus?.phase || 'local';
const isSignedIn = () => syncStatus?.mode === 'signedIn';

function syncBadgeHtml() {
  const phase = syncPhase();
  let text = PHASE_TEXT[phase] || phase;
  if (phase === 'pending' && syncStatus.pending > 0) text = `待同步 ${syncStatus.pending}`;
  return `<span class="dot"></span>${esc(text)}`;
}

function syncStatusLine() {
  const phase = syncPhase();
  if (phase === 'syncing') return '正在同步…';
  if (phase === 'synced') return `已同步 · ${fmtWhen(syncStatus.lastSyncedAt)}`;
  if (phase === 'pending') return `有 ${syncStatus.pending || 0} 项更改等待同步…`;
  if (phase === 'offline') return syncStatus.pending ? `当前离线，有 ${syncStatus.pending} 项更改等待联网后自动同步；已缓存的内容仍可学习。` : '当前离线；已缓存的内容仍可学习，联网后会自动同步。';
  if (phase === 'error') return syncStatus.error || '同步失败，稍后会自动重试。';
  if (phase === 'expired') return syncStatus.error || '登录已过期，请重新登录。';
  return '';
}

function updateSyncBadges() {
  const phase = syncPhase();
  document.querySelectorAll('[data-sync-badge]').forEach(el => { el.dataset.phase = phase; el.innerHTML = syncBadgeHtml(); });
  document.querySelectorAll('[data-sync-status]').forEach(el => { el.textContent = syncStatusLine(); });
  document.querySelectorAll('[data-account-phase]').forEach(el => { el.dataset.phase = phase; el.textContent = PHASE_TEXT[phase] || ''; });
}

// ---------------------------------------------------------------------------
// 数据访问
// ---------------------------------------------------------------------------

const findCourse = cid => state.data.banks.find(c => c.id === cid);
const findChapter = (cid, chid) => findCourse(cid)?.chapters.find(ch => ch.id === chid);

// 返回带课程/章节上下文的题目副本。范围：cid 为空 = 全部课程；chid 为空 = 该课程全部章节。
function questionsInScope(cid = '', chid = '') {
  const out = [];
  for (const course of state.data.banks) {
    if (cid && course.id !== cid) continue;
    for (const chapter of course.chapters) {
      if (chid && chapter.id !== chid) continue;
      for (const q of chapter.questions || []) {
        out.push({ ...q, courseId: course.id, courseName: course.name, chapterId: chapter.id, chapterName: chapter.name });
      }
    }
  }
  return out;
}

function countMastered(cid, ch) {
  const p = state.data.progress[pkey(cid, ch.id)];
  if (!p) return 0;
  const ids = new Set((ch.questions || []).map(q => q.id));
  return Object.keys(p.mastery || {}).filter(id => ids.has(id)).length;
}

function totals() {
  let chapters = 0, questions = 0, mastered = 0;
  for (const c of state.data.banks) {
    for (const ch of c.chapters) { chapters += 1; questions += ch.questions.length; mastered += countMastered(c.id, ch); }
  }
  return { courses: state.data.banks.length, chapters, questions, mastered, wrong: state.data.wrong.length };
}

function typeLabel(q) {
  return { single: '单选题', multiple: '多选题', judge: '判断题', fill: '填空题', essay: '简答题' }[q.type] || '题目';
}

function correctText(q) {
  if (q.type === 'fill') {
    const accepted = Array.isArray(q.answer) ? q.answer : [];
    if (accepted.length) return accepted.map((a, i) => `${i + 1}. ${(Array.isArray(a) ? a : [a]).join(' / ')}`).join('；');
    return q.answerText || q.referenceAnswer || '暂无';
  }
  if (['single', 'multiple', 'judge'].includes(q.type)) {
    if (q.answerText) return q.answerText;
    const keys = q.answer || [];
    if (keys.length) return keys.map(k => { const o = (q.options || []).find(x => x.key === k); return o ? `${k}. ${o.text}` : k; }).join('；');
    return '暂无';
  }
  return q.answerText || q.referenceAnswer || '暂无';
}

function responseText(q, response) {
  if (isBlankResponse(response)) return '未作答';
  if (['single', 'multiple', 'judge'].includes(q.type)) {
    const keys = Array.isArray(response) ? response : [response];
    return keys.map(k => { const o = (q.options || []).find(x => x.key === k); return o ? `${k}. ${o.text}` : k; }).join('；');
  }
  if (q.type === 'fill') return (Array.isArray(response) ? response : [response]).map((v, i) => `${i + 1}. ${v || '（空）'}`).join('；');
  return String(response);
}

// ---------------------------------------------------------------------------
// 同步引擎的宿主适配层（把同步引擎需要的读写接到 state / IndexedDB）
// ---------------------------------------------------------------------------

const host = {
  session: createSessionStore(window.localStorage),
  getState: () => state,
  isOnline: () => navigator.onLine !== false,
  onStatus: next => {
    const prevMode = syncStatus?.mode;
    syncStatus = next;
    if (route() === '/settings' && prevMode !== next.mode && !ui.login.busy) renderSettings();
    else updateSyncBadges();
  },
  async enqueue(changes) {
    const result = enqueueChanges(state.outbox, changes, state.maxSeq);
    state.outbox = result.outbox;
    state.maxSeq = result.seq;
    const touched = {};
    for (const change of changes) { const key = outboxKey(change.kind, change.row); touched[key] = state.outbox[key]; }
    await putOutboxEntries(touched);
  },
  async removeOutbox(keys) {
    for (const key of keys) delete state.outbox[key];
    await deleteOutboxKeys(keys);
  },
  async replaceData(next) {
    state.data = normalizeData(next);
    await saveData(state.data);
  },
  async setSyncMeta(meta) {
    state.sync = { ...state.sync, ...meta };
    await saveSyncMeta(state.sync);
  },
  async clearAccount() {
    state.data = normalizeData(DEFAULT_DATA);
    state.outbox = {};
    state.maxSeq = 0;
    state.sync = { ownerId: 'local', email: '', lastSyncedAt: 0 };
    await clearAccountLocal();
  }
};

// 所有本地修改都走这里：先落盘，再（已登录时）把受影响的行写入离线队列并通知同步引擎。
async function commit(changes = []) {
  await saveData(state.data);
  if (changes.length && isSignedIn()) await host.enqueue(changes);
  engine?.notifyLocalChange();
}

async function saveSettings(patch) {
  state.data.settings = { ...state.data.settings, ...patch };
  state.data.settingsUpdatedAt = Date.now();
  await commit([{ kind: 'preferences', row: preferenceRow(state.data.settings, state.data.settingsUpdatedAt) }]);
}

// ---------------------------------------------------------------------------
// 答题记录：把一次作答写入错题本与章节进度，返回需要同步的行
// ---------------------------------------------------------------------------

function applyAnswerToData(q, response, correct, now, { removeWrongOnCorrect = false } = {}) {
  const cid = q.courseId, chid = q.chapterId, id = q.id;
  const key = qkey(cid, chid, id);
  const changes = [];
  const existing = state.data.wrong.find(w => w.key === key);
  if (!correct) {
    const base = existing || { key, courseId: cid, chapterId: chid, questionId: id };
    const updated = addWrongAnswer(base, state.device.deviceId, response, now);
    const item = { key, courseId: cid, chapterId: chid, questionId: id, ...updated };
    if (existing) Object.assign(existing, item); else state.data.wrong.push(item);
    changes.push({ kind: 'wrong_items', row: wrongRow(item, now) });
  } else if (removeWrongOnCorrect && existing) {
    const dead = tombstoneWrong(existing, now);
    const item = { key, courseId: cid, chapterId: chid, questionId: id, ...dead };
    state.data.wrong = state.data.wrong.filter(w => w.key !== key);
    changes.push({ kind: 'wrong_items', row: wrongRow(item, now) });
  }
  const pk = pkey(cid, chid);
  const progress = normalizeProgress(state.data.progress[pk], state.device.deviceId);
  if (correct) progress.mastery[id] = true;
  progress.lastPlayedAt = now;
  state.data.progress[pk] = progress;
  changes.push({ kind: 'progress', row: progressRow(cid, chid, progress, now) });
  return changes;
}

async function recordAnswer(q, response, correct) {
  const changes = applyAnswerToData(q, response, correct, Date.now(), { removeWrongOnCorrect: play?.mode === 'wrong' });
  await commit(changes);
}

async function saveChapterResult(session) {
  const run = session.run, now = Date.now(), pk = pkey(session.cid, session.chid);
  const progress = normalizeProgress(state.data.progress[pk], state.device.deviceId);
  const cleared = run.outcome === 'cleared';
  progress.cleared = progress.cleared || cleared;
  progress.bestStars = Math.max(progress.bestStars, cleared ? Math.max(0, run.hp) : 0);
  progress.bestScore = Math.max(progress.bestScore, run.score);
  progress.bestCombo = Math.max(progress.bestCombo, run.bestCombo);
  progress.attemptsByDevice[state.device.deviceId] = (progress.attemptsByDevice[state.device.deviceId] || 0) + 1;
  progress.attempts = Object.values(progress.attemptsByDevice).reduce((a, b) => a + b, 0);
  progress.lastPlayedAt = now;
  for (const id of run.clearedIds) progress.mastery[id] = true;
  state.data.progress[pk] = progress;
  await commit([{ kind: 'progress', row: progressRow(session.cid, session.chid, progress, now) }]);
}

async function clearWrongBook() {
  const items = state.data.wrong.slice();
  if (!items.length) return;
  if (!confirm(`清空全部 ${items.length} 道错题记录？（题库和进度不受影响）`)) return;
  const now = Date.now();
  const changes = items.map(w => ({ kind: 'wrong_items', row: wrongRow({ key: w.key, courseId: w.courseId, chapterId: w.chapterId, questionId: w.questionId, ...tombstoneWrong(w, now) }, now) }));
  state.data.wrong = [];
  await commit(changes);
  render();
  toast('错题本已清空');
}

// ---------------------------------------------------------------------------
// 练习会话
// ---------------------------------------------------------------------------

function startSession(mode, { cid = '', chid = '', questions = null, count = 'all', duration = 0 } = {}) {
  let list = questions ? questions.slice() : questionsInScope(cid, chid);
  if (!list.length) return toast('当前范围没有可练习的题目。');
  if (mode === 'exam') {
    list = list.filter(q => ['single', 'multiple', 'judge', 'fill'].includes(q.type) && !q.answerMissing);
    if (!list.length) return toast('当前范围没有可自动判分的题目。');
  }
  let prepared;
  if (mode === 'random' || mode === 'exam') {
    const n = Math.max(1, Number(count) || 0);
    prepared = (count === 'all' || n >= list.length) ? shuffle(list) : sampleQuestions(list, n);
  } else {
    prepared = list; // 闯关、学习、错题重练：保持原顺序
  }
  if (mode !== 'study' && state.data.settings.shuffleOptions) prepared = prepared.map(q => shuffledOptions(q));
  prepared = prepared.map(q => ({ ...q }));
  play = {
    mode, cid: cid || (prepared[0]?.courseId ?? ''), chid: chid || '',
    questions: prepared, index: 0, selected: [], submitted: false, result: null, response: null, rated: false,
    correctCount: 0, wrongCount: 0, responses: Array(prepared.length).fill(null),
    timer: duration ? Date.now() + duration * 60000 : 0, cardOpen: false, busy: false, finishing: false
  };
  if (mode === 'chapter') { play.run = createChapterRun(prepared); play.answeredQuestion = null; }
  lastFinished = null;
  if (route() === '/play') renderPlay(); else go('/play');
}

function currentQuestion() {
  if (!play) return null;
  if (play.mode === 'chapter') return play.answeredQuestion || play.run.queue[play.run.cursor] || null;
  return play.questions[play.index] || null;
}

function currentOrdinal() {
  if (!play) return 0;
  if (play.mode === 'chapter') return play.submitted ? play.run.cursor - 1 : play.run.cursor;
  return play.index;
}

function currentTotal() {
  if (!play) return 0;
  if (play.mode === 'chapter') return Math.max(play.run.queue.length, currentOrdinal() + 1);
  return play.questions.length;
}

function chooseOption(key) {
  if (!play || play.submitted) return;
  const q = currentQuestion(); if (!q) return;
  if (q.type === 'multiple') {
    play.selected = play.selected.includes(key) ? play.selected.filter(k => k !== key) : [...play.selected, key].sort();
  } else {
    play.selected = [key];
  }
  renderPlay();
}

function captureResponse() {
  const q = currentQuestion(); if (!q) return null;
  if (['single', 'multiple', 'judge'].includes(q.type)) return [...(play.selected || [])];
  if (q.type === 'fill') return [...$app.querySelectorAll('[data-fill]')].map(el => el.value.trim());
  return $app.querySelector('[data-essay]')?.value || '';
}

async function confirmAnswer() {
  if (!play || play.busy || play.submitted) return;
  const q = currentQuestion(); if (!q) return;
  const response = captureResponse();
  if (q.type !== 'essay' && isBlankResponse(response)) return toast('请先作答，再点确认。');
  play.response = response;
  if (Array.isArray(response)) play.selected = [...response];
  play.submitted = true;
  play.result = gradeQuestion(q, response);
  if (play.result.needsSelfRating) { renderPlay(); return; }
  play.busy = true;
  try { await applyAnswered(q, response, play.result.correct); }
  finally { if (play) play.busy = false; }
}

async function applyAnswered(q, response, correct) {
  const session = play;
  tone(correct);
  if (correct) session.correctCount += 1; else session.wrongCount += 1;
  await recordAnswer(q, response, correct);
  if (play !== session) return;
  if (session.mode === 'chapter') {
    answerChapter(session.run, q, correct);
    session.answeredQuestion = q;
    if (session.run.finished) { await saveChapterResult(session); if (play !== session) return; }
  }
  renderPlay();
}

async function rateSelf(yes) {
  const session = play;
  if (!session || session.busy || !session.submitted || session.rated) return;
  const q = currentQuestion(); if (!q) return;
  const correct = Boolean(yes);
  session.rated = true;
  session.result = { ...(session.result || {}), needsSelfRating: true, correct };
  session.busy = true;
  try {
    if (correct) session.correctCount += 1; else session.wrongCount += 1;
    await recordAnswer(q, session.response, correct);
    if (play !== session) return;
    if (session.mode === 'chapter') {
      answerChapter(session.run, q, correct);
      session.answeredQuestion = q;
      if (session.run.finished) { await saveChapterResult(session); if (play !== session) return; }
    }
  } finally { session.busy = false; }
  renderPlay();
}

function nextQuestion() {
  if (!play) return;
  if (play.mode === 'exam') { examGoTo(play.index + 1); return; }
  if (play.mode === 'chapter') {
    if (play.run.finished) return finishPlay();
    play.answeredQuestion = null;
    play.selected = []; play.submitted = false; play.result = null; play.response = null; play.rated = false;
    renderPlay();
    return;
  }
  if (play.index >= play.questions.length - 1) return finishPlay();
  play.index += 1;
  play.selected = []; play.submitted = false; play.result = null; play.response = null; play.rated = false;
  renderPlay();
}

function finishPlay() {
  if (!play) return;
  if (play.mode === 'exam') return finishExam(false);
  const run = play.run;
  lastFinished = {
    mode: play.mode, cid: play.cid, chid: play.chid,
    keys: play.questions.map(q => ({ cid: q.courseId, chid: q.chapterId, id: q.id })),
    correctCount: play.correctCount, wrongCount: play.wrongCount, total: play.questions.length,
    run: run ? { outcome: run.outcome || 'failed', stars: run.outcome === 'cleared' ? Math.max(0, run.hp) : 0, score: run.score, bestCombo: run.bestCombo, hp: run.hp } : null
  };
  play = null;
  clearTimeout(clockTimer);
  if (route() === '/play') render(); else go('/play');
}

function retryFinished() {
  const f = lastFinished;
  if (!f) return;
  lastFinished = null;
  if (f.mode === 'chapter' || f.mode === 'study') {
    const list = questionsInScope(f.cid, f.chid);
    if (!list.length) { toast('题库中没有这些题目了。'); return go('/'); }
    return startSession(f.mode, { cid: f.cid, chid: f.chid });
  }
  const lookup = new Map(questionsInScope('').map(q => [qkey(q.courseId, q.chapterId, q.id), q]));
  const list = f.keys.map(k => lookup.get(qkey(k.cid, k.chid, k.id))).filter(Boolean);
  if (!list.length) { toast('这些题目已经不在题库里了。'); return go(f.mode === 'wrong' ? '/wrong' : '/'); }
  startSession(f.mode, { cid: f.cid, chid: f.chid, questions: list, count: 'all' });
}

function exitPlay() {
  if (!play) return;
  if (play.mode !== 'study') {
    const msg = play.mode === 'exam' ? '退出模拟考试？本次考试不会计分。' : '退出本轮练习？本轮尚未完成的进度不会保留。';
    if (!confirm(msg)) return;
  }
  play = null; lastFinished = null; clearTimeout(clockTimer); go('/');
}

// ---------- 模拟考试 ----------

function saveCurrentExamResponse() {
  if (!play || play.mode !== 'exam') return;
  const resp = captureResponse();
  play.responses[play.index] = isBlankResponse(resp) ? null : resp;
}

function restoreExamSelection() {
  const resp = play?.responses?.[play.index];
  play.selected = Array.isArray(resp) ? [...resp] : [];
}

function examGoTo(index) {
  if (!play || play.mode !== 'exam') return;
  saveCurrentExamResponse();
  play.index = Math.max(0, Math.min(play.questions.length - 1, index));
  restoreExamSelection();
  play.cardOpen = false;
  renderPlay();
}

function scheduleClock() {
  clearTimeout(clockTimer);
  if (!play || play.mode !== 'exam' || play.reviewing || !play.timer) return;
  const el = $app.querySelector('#exam-clock');
  const left = Math.max(0, Math.ceil((play.timer - Date.now()) / 1000));
  if (el) el.textContent = `剩余 ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  if (left <= 0) { finishExam(true); return; }
  clockTimer = setTimeout(scheduleClock, 1000);
}

async function submitExam() {
  if (!play || play.mode !== 'exam' || play.finishing) return;
  saveCurrentExamResponse();
  const unanswered = play.responses.filter(r => r == null).length;
  if (!confirm(unanswered ? `还有 ${unanswered} 题未作答，确定交卷吗？` : '确定交卷吗？')) return;
  await finishExam(false);
}

async function finishExam(auto) {
  if (!play || play.mode !== 'exam' || play.finishing) return;
  const exam = play;
  exam.finishing = true;
  saveCurrentExamResponse();
  clearTimeout(clockTimer);
  const now = Date.now();
  const changes = [];
  for (const [i, q] of exam.questions.entries()) {
    const resp = exam.responses[i];
    const graded = gradeQuestion(q, resp ?? []);
    const correct = resp != null && graded.correct;
    changes.push(...applyAnswerToData(q, resp ?? [], correct, now));
  }
  await commit(changes);
  if (play !== exam) return;
  exam.correctCount = exam.questions.reduce((n, q, i) => n + (exam.responses[i] != null && gradeQuestion(q, exam.responses[i]).correct ? 1 : 0), 0);
  exam.score = Math.round(exam.correctCount / exam.questions.length * 100);
  exam.reviewing = true; exam.showReview = false; exam.auto = Boolean(auto);
  renderPlay();
}

// ---------------------------------------------------------------------------
// 题库导入 / 删除 / 重命名 / 翻译 / 备份
// ---------------------------------------------------------------------------

async function importBank(raw, { navigate: shouldNavigate = true, demo = false, keepEssay = false, silent = false } = {}) {
  const normalized = normalizeBank(raw);
  const { kept, skipped } = demo || keepEssay ? { kept: normalized.questions, skipped: [] } : splitEssayQuestions(normalized.questions);
  if (!kept.length) {
    toast(`题库里只有 ${skipped.length} 道作文 / 简答类主观题，已全部跳过，没有可导入的题目。`, 5000);
    return false;
  }
  const bank = { ...normalized, questions: kept };
  const skippedNote = skipped.length ? `，已跳过 ${skipped.length} 道作文 / 简答类题目` : '';
  const now = Date.now();
  const cid = courseIdFor(bank.course), chid = chapterIdFor(bank.chapter);
  let course = findCourse(cid);
  const courseExisted = Boolean(course);
  if (!course) course = { id: cid, name: bank.course, createdAt: now, updatedAt: now, chapters: [] };
  if (demo) course.demo = true;
  if (!course.chapters) course.chapters = [];
  let chapter = course.chapters.find(ch => ch.id === chid);
  const changes = [];

  const newQuestions = bank.questions.map(q => ({ ...normalizeQuestion(q), courseId: cid, chapterId: chid }));
  const newIds = new Set(newQuestions.map(q => q.id));

  if (chapter) {
    const oldIds = new Set(chapter.questions.map(q => q.id));
    const same = oldIds.size === newIds.size && [...oldIds].every(id => newIds.has(id));
    if (!silent) {
      const ok = confirm(`「${bank.course} · ${bank.chapter}」已经存在。覆盖题目吗？\n${same ? '题目内容相同，学习进度会保留。' : '题目有变化：相同题目的掌握记录会保留；通关成绩和已移除题目的错题记录会重置。'}`);
      if (!ok) return false;
    }
    if (!same) {
      // 已移除题目的错题写墓碑；进度按新题集裁剪并重置通关成绩
      const removedWrong = state.data.wrong.filter(w => w.courseId === cid && w.chapterId === chid && !newIds.has(w.questionId));
      for (const w of removedWrong) {
        changes.push({ kind: 'wrong_items', row: wrongRow({ key: w.key, courseId: w.courseId, chapterId: w.chapterId, questionId: w.questionId, ...tombstoneWrong(w, now) }, now) });
      }
      if (removedWrong.length) state.data.wrong = state.data.wrong.filter(w => !removedWrong.includes(w));
      const pk = pkey(cid, chid), oldProgress = state.data.progress[pk];
      if (oldProgress) {
        const old = normalizeProgress(oldProgress, state.device.deviceId);
        const mastery = {};
        for (const id of newIds) if (old.mastery[id]) mastery[id] = true;
        const next = normalizeProgress({ mastery, attemptsByDevice: old.attemptsByDevice, lastPlayedAt: old.lastPlayedAt }, state.device.deviceId);
        state.data.progress[pk] = next;
        changes.push({ kind: 'progress', row: progressRow(cid, chid, next, now) });
      }
    }
    const removedQuestions = chapter.questions.filter(q => !newIds.has(q.id));
    removedQuestions.forEach((q, position) => changes.push({ kind: 'questions', row: questionRow(cid, chid, q, { updatedAt: now, deletedAt: now, position }) }));
  } else {
    chapter = { id: chid, name: bank.chapter, createdAt: now, updatedAt: now, questions: [] };
    course.chapters.push(chapter);
  }

  chapter.questions = newQuestions;
  chapter.updatedAt = now;
  course.updatedAt = now;
  if (!courseExisted) state.data.banks.push(course);

  changes.push({ kind: 'courses', row: courseRow(course, now) });
  changes.push({ kind: 'chapters', row: chapterRow(cid, chapter, now) });
  newQuestions.forEach((q, position) => changes.push({ kind: 'questions', row: questionRow(cid, chid, q, { updatedAt: now, position }) }));

  await commit(changes);
  if (!silent) toast(`导入成功：${bank.chapter} · ${newQuestions.length} 题${skippedNote}${bank.warnings.length ? '（有导入提示）' : ''}`, skipped.length ? 4500 : 2800);
  if (shouldNavigate) {
    const target = `/course/${cid}`;
    if (route() === target) renderCourse(cid); else navigate(target);
  }
  return true;
}

async function importAny(raw, opts = {}) {
  if (raw && raw.schema === 'stxp-batch/v1') {
    const batch = normalizeBatch(raw);
    const withEssay = Boolean(opts.demo || opts.keepEssay);
    const banks = [];
    let skippedEssays = 0, totalQuestions = 0;
    for (const bank of batch.banks) {
      const { kept, skipped } = withEssay ? { kept: bank.questions, skipped: [] } : splitEssayQuestions(bank.questions);
      skippedEssays += skipped.length;
      if (!kept.length) continue;
      banks.push({ ...bank, questions: kept });
      totalQuestions += kept.length;
    }
    if (!banks.length) {
      toast(`这个题库合集里 ${skippedEssays} 道题全是作文 / 简答类主观题，没有可导入的题目。`, 5000);
      return { ok: false };
    }
    const existing = [];
    for (const bank of banks) {
      const course = findCourse(courseIdFor(bank.course));
      const chid = chapterIdFor(bank.chapter);
      if (course?.chapters?.some(ch => ch.id === chid)) existing.push(bank.chapter);
    }
    if (existing.length && !opts.silent) {
      const ok = confirm(`题库合集共 ${banks.length} 章、${totalQuestions} 题，其中 ${existing.length} 章已经存在（如「${existing[0]}」）。\n继续导入会覆盖这些章节的题目：相同题目的掌握记录保留，被移除题目的记录会清掉。继续吗？`);
      if (!ok) return { ok: false };
    }
    let imported = 0;
    for (const bank of banks) {
      const done = await importBank(bank, { navigate: false, demo: Boolean(opts.demo), keepEssay: withEssay, silent: true });
      if (done) imported += 1;
    }
    const courseName = batch.course || banks[0].course;
    const cid = courseIdFor(courseName);
    toast(`已导入 ${imported} 个章节，共 ${totalQuestions} 题${skippedEssays ? `，已跳过 ${skippedEssays} 道作文 / 简答类题目` : ''}`, 6000);
    if (imported && opts.navigate !== false && findCourse(cid)) {
      const target = `/course/${cid}`;
      if (route() === target) renderCourse(cid); else navigate(target);
    }
    return { ok: imported > 0, imported, totalQuestions, skippedEssays };
  }
  const ok = await importBank(raw, opts);
  return { ok };
}

async function loadDemo() {
  const bank = normalizeBank(demoBank);
  const cid = courseIdFor(bank.course);
  if (findCourse(cid)) { toast('示例题库已经在里面了'); return go(`/course/${cid}`); }
  await importBank(demoBank, { demo: true });
}

async function deleteCourse(cid) {
  const course = findCourse(cid); if (!course) return;
  if (!confirm(`删除示例课程「${course.name}」及其练习记录？`)) return;
  const now = Date.now();
  const changes = [{ kind: 'courses', row: courseRow(course, now, now) }];
  for (const ch of course.chapters) {
    changes.push({ kind: 'chapters', row: chapterRow(cid, ch, now, now) });
    ch.questions.forEach((q, position) => changes.push({ kind: 'questions', row: questionRow(cid, ch.id, q, { updatedAt: now, deletedAt: now, position }) }));
    delete state.data.progress[pkey(cid, ch.id)];
  }
  for (const w of state.data.wrong.filter(w => w.courseId === cid)) {
    changes.push({ kind: 'wrong_items', row: wrongRow({ key: w.key, courseId: w.courseId, chapterId: w.chapterId, questionId: w.questionId, ...tombstoneWrong(w, now) }, now) });
  }
  state.data.wrong = state.data.wrong.filter(w => w.courseId !== cid);
  state.data.banks = state.data.banks.filter(c => c.id !== cid);
  await commit(changes);
  toast('示例课程已删除');
  navigate('/');
}

function startRenameCourse(cid) {
  const course = findCourse(cid); if (!course) return;
  const name = window.prompt('输入新的课程名称：', course.name);
  if (name == null) return;
  renameCourse(cid, name);
}

// 改名：课程 ID 由名称派生；名称变了就整体换 ID，并把进度、错题迁过去，旧行写墓碑。
async function renameCourse(oldCid, rawName) {
  const name = String(rawName || '').trim();
  const course = findCourse(oldCid);
  if (!course || !name || name === course.name) return;
  const newCid = courseIdFor(name);
  if (newCid !== oldCid && findCourse(newCid)) return toast('已经有一门同名课程了，请换一个名称。');
  const now = Date.now();
  const changes = [];
  if (newCid === oldCid) {
    course.name = name; course.updatedAt = now;
    changes.push({ kind: 'courses', row: courseRow(course, now) });
    for (const ch of course.chapters) {
      changes.push({ kind: 'chapters', row: chapterRow(oldCid, ch, now) });
      ch.questions.forEach((q, position) => { q.courseName = name; changes.push({ kind: 'questions', row: questionRow(oldCid, ch.id, q, { updatedAt: now, position }) }); });
    }
  } else {
    changes.push({ kind: 'courses', row: courseRow(course, now, now) });
    const movedProgress = {};
    for (const ch of course.chapters) {
      changes.push({ kind: 'chapters', row: chapterRow(oldCid, ch, now, now) });
      ch.questions.forEach((q, position) => changes.push({ kind: 'questions', row: questionRow(oldCid, ch.id, q, { updatedAt: now, deletedAt: now, position }) }));
      const oldKey = pkey(oldCid, ch.id);
      if (state.data.progress[oldKey]) {
        const progress = normalizeProgress(state.data.progress[oldKey], state.device.deviceId);
        movedProgress[pkey(newCid, ch.id)] = progress;
        changes.push({ kind: 'progress', row: progressRow(newCid, ch.id, progress, now) });
      }
      for (const q of ch.questions) { q.courseId = newCid; q.courseName = name; }
    }
    for (const key of Object.keys(state.data.progress)) if (key.startsWith(`${oldCid}|`)) delete state.data.progress[key];
    Object.assign(state.data.progress, movedProgress);
    const nextWrong = [];
    for (const w of state.data.wrong) {
      if (w.courseId !== oldCid) { nextWrong.push(w); continue; }
      changes.push({ kind: 'wrong_items', row: wrongRow({ key: w.key, courseId: w.courseId, chapterId: w.chapterId, questionId: w.questionId, ...tombstoneWrong(w, now) }, now) });
      const moved = { ...w, courseId: newCid, key: qkey(newCid, w.chapterId, w.questionId) };
      nextWrong.push(moved);
      changes.push({ kind: 'wrong_items', row: wrongRow(moved, now) });
    }
    state.data.wrong = nextWrong;
    const renamed = { ...course, id: newCid, name, updatedAt: now };
    state.data.banks = state.data.banks.map(c => (c.id === oldCid ? renamed : c));
    changes.push({ kind: 'courses', row: courseRow(renamed, now) });
    for (const ch of renamed.chapters) {
      ch.updatedAt = now;
      changes.push({ kind: 'chapters', row: chapterRow(newCid, ch, now) });
      ch.questions.forEach((q, position) => changes.push({ kind: 'questions', row: questionRow(newCid, ch.id, q, { updatedAt: now, position }) }));
    }
  }
  await commit(changes);
  toast('课程名称已更新');
  renderCourse(newCid);
}

const TRANSLATE_RETRY_DELAYS = [2000, 5000];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function translateOne(q, cfg, progress, cid) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await translateQuestion(q, cfg);
      progress.retrying = false;
      return result;
    } catch (err) {
      if (!isRetryableAiError(err) || attempt >= TRANSLATE_RETRY_DELAYS.length) throw err;
      progress.retrying = true;
      if (route() === `/course/${cid}`) render();
      await wait(TRANSLATE_RETRY_DELAYS[attempt]);
    }
  }
}

async function translateChapter(cid, chid) {
  if (translating) return;
  const chapter = findChapter(cid, chid); if (!chapter) return;
  const cfg = state.secrets.ai;
  if (!cfg.apiKey || !cfg.model || !cfg.endpoint) { toast('请先在设置里填写 AI 接口和 API Key。'); return navigate('/settings'); }
  const todo = chapter.questions.filter(q => (/[A-Za-z]{2}/.test(q.stem) || (q.options || []).some(o => /[A-Za-z]{2}/.test(o.text))) && !q.translation?.stem);
  if (!todo.length) return toast('本章英文题目都已经翻译过了。');
  if (!confirm(`将本章 ${todo.length} 道未翻译题目的英文题干和选项发送给你配置的 AI 服务（不会发送答案、解析或课程信息）。继续吗？`)) return;
  translating = { chapterKey: pkey(cid, chid), done: 0, total: todo.length, retrying: false };
  render();
  const failures = [];
  let consecutive = 0;
  for (const q of todo) {
    try {
      if (translating.done + failures.length > 0) await wait(250);
      q.translation = await translateOne(q, cfg, translating, cid);
      const position = chapter.questions.indexOf(q);
      await commit([{ kind: 'questions', row: questionRow(cid, chid, q, { updatedAt: chapter.updatedAt || Date.now(), position }) }]);
      translating.done += 1;
      consecutive = 0;
      if (route() === `/course/${cid}`) render();
    } catch (err) {
      failures.push({ position: chapter.questions.indexOf(q) + 1, message: err.message });
      consecutive += 1;
      // Key 无效 / 余额不足 / 无权限：继续也没有意义；连续两次失败多半是断网或服务不可用，先停下。
      if ([401, 402, 403].includes(Number(err?.status)) || consecutive >= 2) break;
    }
  }
  const done = translating.done;
  const remaining = todo.length - done;
  translating = null;
  if (!failures.length) {
    toast(`翻译完成：${done} 题`);
  } else if (done + failures.length >= todo.length) {
    // 已经逐题试过一遍：只有个别题目失败，其他都翻好了
    const where = failures.map(f => `第 ${f.position} 题`).join('、');
    toast(`已翻译 ${done}/${todo.length} 题；${where}未成功（${failures[0].message}）。再点「联网翻译」时只重试剩下的 ${remaining} 题。`, 9000);
  } else {
    const where = failures.map(f => `第 ${f.position} 题`).join('、');
    toast(`翻译暂停：已完成 ${done}/${todo.length} 题；${where}未成功（${failures[0].message}）。再点「联网翻译」只补剩下的 ${remaining} 题。`, 9000);
  }
  if (route() !== '/play' || !play) render();
}

function exportBackup() {
  const backup = buildBackup(state.data, state.secrets, new Date());
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `刷题通关备份-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast('备份已导出（不含 AI Key）。');
}

async function importBackupFile(parsed) {
  const backup = parseBackup(parsed);
  const qs = backup.banks.reduce((n, c) => n + c.chapters.reduce((m, ch) => m + ch.questions.length, 0), 0);
  const summary = `${backup.banks.length} 门课程 · ${qs} 道题`;
  const ok = isSignedIn()
    ? confirm(`用备份替换数据吗？\n备份内容：${summary}。\n导入后本机数据会被替换，并同步到你的账号；账号云端里备份未包含的内容会被移除。`)
    : confirm(`用备份替换本机数据吗？\n备份内容：${summary}。`);
  if (!ok) return;
  const now = Date.now();
  const next = normalizeData({ banks: backup.banks, progress: backup.progress, wrong: backup.wrong, settings: backup.settings, settingsUpdatedAt: now });
  const old = state.data;
  state.data = next;
  if (isSignedIn()) await commit(restoreChanges(old, next, now));
  else await commit([]);
  if (backup.ai?.endpoint || backup.ai?.model) {
    state.secrets.ai = normalizeSecrets({ ai: { ...state.secrets.ai, endpoint: backup.ai.endpoint || state.secrets.ai.endpoint, model: backup.ai.model || state.secrets.ai.model } }).ai;
    await saveSecrets(state.secrets);
  }
  applyTheme();
  toast('备份已恢复；AI Key 保留这台设备原来的设置。');
  navigate('/');
}

async function resetAll() {
  if (isSignedIn()) {
    if (!confirm('确定删除账号云端数据与本机全部数据吗？\n所有设备上的题库、进度和错题都会被清空，且无法恢复。')) return;
    try { await engine.deleteCloudData(); } catch (err) { return toast(`删除失败：${err.message}`); }
  } else {
    if (!confirm('确定清空本设备的题库、进度、错题和设置吗？此操作不可撤销。')) return;
    const old = state.data;
    state.data = normalizeData(DEFAULT_DATA);
    if (isSignedIn()) await commit(restoreChanges(old, state.data, Date.now())); else await commit([]);
  }
  applyTheme();
  toast('数据已清空');
  navigate('/');
}

// ---------------------------------------------------------------------------
// AI 翻译设置与账号登录
// ---------------------------------------------------------------------------

function readAiForm() {
  return {
    endpoint: ($app.querySelector('#ai-endpoint')?.value || '').trim() || DEFAULT_SECRETS.ai.endpoint,
    model: ($app.querySelector('#ai-model')?.value || '').trim() || DEFAULT_SECRETS.ai.model,
    apiKey: ($app.querySelector('#ai-key')?.value || '').trim()
  };
}

async function aiSave() {
  state.secrets.ai = normalizeSecrets({ ai: readAiForm() }).ai;
  await saveSecrets(state.secrets);
  const status = $app.querySelector('#ai-status');
  if (status) status.textContent = '已保存在这台设备（不会同步，也不会写入备份）。';
  toast('AI 设置已保存');
}

async function aiTest() {
  const cfg = readAiForm();
  const status = $app.querySelector('#ai-status');
  if (status) status.textContent = '正在发送一条简单测试请求…';
  try {
    await translateQuestion({ stem: 'Hello.', options: [] }, cfg);
    state.secrets.ai = normalizeSecrets({ ai: cfg }).ai;
    await saveSecrets(state.secrets);
    if (status) status.textContent = '连接成功，翻译接口可用。设置已保存在这台设备。';
  } catch (err) {
    if (status) status.textContent = `测试失败：${err.message}`;
  }
}

function rerenderSettings() { if (route() === '/settings') renderSettings(); }

async function sendLoginCode() {
  if (ui.login.busy) return;
  const email = ($app.querySelector('#login-email')?.value || ui.login.email || '').trim();
  ui.login.email = email;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { ui.login.error = '请输入有效的邮箱地址。'; return rerenderSettings(); }
  if (Date.now() < ui.login.cooldownUntil) return;
  ui.login.busy = true; ui.login.error = ''; ui.login.notice = '';
  rerenderSettings();
  try {
    await engine.requestOtp(email);
    ui.login.sent = true;
    ui.login.code = '';
    ui.login.notice = '验证码已发送，请查收邮件（可能在垃圾箱里）。';
    ui.login.cooldownUntil = Date.now() + 60000;
    startCooldownTicker();
  } catch (err) {
    ui.login.error = err.message || '验证码发送失败，请稍后重试。';
  } finally {
    ui.login.busy = false;
    rerenderSettings();
    if (ui.login.sent) $app.querySelector('#login-code')?.focus();
  }
}

async function verifyLoginCode() {
  if (ui.login.busy) return;
  const code = ($app.querySelector('#login-code')?.value || ui.login.code || '').replace(/\D/g, '').slice(0, 6);
  ui.login.code = code;
  if (!/^\d{6}$/.test(code)) { ui.login.error = '请输入邮件中的 6 位数字验证码。'; return rerenderSettings(); }
  ui.login.busy = true; ui.login.error = '';
  rerenderSettings();
  try {
    const result = await engine.verifyOtp(ui.login.email, code);
    ui.login.busy = false;
    if (result.foreignOwner || (result.localHasData && result.cloudHasData !== false)) { openMergeDialog(result); return; }
    await engine.completeLogin('merge');
    ui.login = emptyLogin();
    clearInterval(cooldownTimer);
    toast('已登录，正在同步…');
    rerenderSettings();
  } catch (err) {
    ui.login.busy = false;
    ui.login.error = err.message || '登录失败，请稍后重试。';
    rerenderSettings();
  }
}

function startCooldownTicker() {
  clearInterval(cooldownTimer);
  cooldownTimer = setInterval(() => {
    const btn = document.querySelector('#login-resend');
    const left = Math.ceil((ui.login.cooldownUntil - Date.now()) / 1000);
    if (!btn) { if (left <= 0) { clearInterval(cooldownTimer); cooldownTimer = 0; } return; }
    if (left <= 0) {
      btn.disabled = Boolean(ui.login.busy);
      btn.textContent = '重新发送验证码';
      clearInterval(cooldownTimer); cooldownTimer = 0;
    } else {
      btn.disabled = true;
      btn.textContent = `重新发送（${left}s）`;
    }
  }, 500);
}

function openMergeDialog(result) {
  const local = totals();
  const cloud = result.cloudCounts || { courses: 0, questions: 0 };
  const options = [];
  if (!result.foreignOwner) {
    options.push(`<button class="merge-option" data-choice="merge"><strong>合并（推荐）</strong><span>保留本机的 ${local.courses} 门课程 · ${local.questions} 道题和进度，与账号云端${result.cloudHasData === false ? '（目前为空）' : `已有的 ${cloud.courses} 门课程 · ${cloud.questions} 道题`}合并。相同题目以较新的修改为准，进度和错题取并集。</span></button>`);
    if (result.cloudHasData !== false) {
      options.push(`<button class="merge-option" data-choice="cloud"><strong>仅使用账号云端数据</strong><span>清空本机的 ${local.courses} 门课程 · ${local.questions} 道题、进度和错题，完全以账号云端为准。</span></button>`);
    }
  } else {
    options.push(`<button class="merge-option" data-choice="cloud"><strong>使用这个账号并清空本机</strong><span>这台设备之前属于另一个账号。为避免两份数据混在一起，本机这份缓存会被清除，然后载入当前账号的云端内容。</span></button>`);
  }
  const dlg = document.createElement('dialog');
  dlg.className = 'merge-dialog';
  dlg.innerHTML = `<h2>登录成功：${esc(result.session.email)}</h2>
    ${result.inspectError ? `<div class="banner warn">${esc(result.inspectError)} 暂时无法确认云端情况；可以先选择合并，联网后会自动同步。</div>` : '<p class="note">这个账号第一次和本机数据相遇，请选择怎么处理：</p>'}
    <div class="merge-options">${options.join('')}</div>
    <p class="note">登录后，题库、译文、进度和错题会在你的设备之间自动同步；退出登录会清除本机上的账号数据（云端保留）。</p>`;
  document.body.appendChild(dlg);
  dlg.addEventListener('cancel', e => e.preventDefault());
  dlg.addEventListener('click', async e => {
    const btn = e.target.closest('[data-choice]');
    if (!btn || btn.disabled) return;
    const choice = btn.dataset.choice;
    dlg.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try {
      await engine.completeLogin(choice);
      ui.login = emptyLogin();
      clearInterval(cooldownTimer);
      dlg.close(); dlg.remove();
      toast(choice === 'merge' ? '已登录并同步' : '已登录，正在载入账号云端数据…');
      rerenderSettings();
    } catch (err) {
      dlg.close(); dlg.remove();
      ui.login.error = err.message || '同步失败，请稍后重试。';
      rerenderSettings();
    }
  });
}

async function logoutAccount() {
  const pending = syncStatus.pending || 0;
  const msg = '退出登录？\n退出后会清除本机上的题库、进度和错题（云端数据保留，重新登录同一账号会自动恢复）。' + (pending ? `\n注意：本机还有 ${pending} 项更改尚未同步，退出后这些更改会丢失。` : '');
  if (!confirm(msg)) return;
  try { await engine.logout(); } catch { /* 本地已清理 */ }
  play = null; lastFinished = null;
  ui.login = emptyLogin();
  applyTheme();
  toast('已退出登录');
  navigate('/settings');
}

async function deleteCloud() {
  if (!confirm('确定删除账号云端数据吗？\n云端里的全部题库、进度和错题会被清空，所有设备同步后也会变空。此操作无法恢复。')) return;
  try { await engine.deleteCloudData(); } catch (err) { return toast(`删除失败：${err.message}`); }
  applyTheme();
  toast('云端与本机数据已清空');
  navigate('/settings');
}

// ---------------------------------------------------------------------------
// 渲染：通用片段
// ---------------------------------------------------------------------------

function header() {
  const phase = syncPhase();
  return `<header class="topbar">
    <button class="brand" data-go="/" aria-label="刷题通关 · 返回首页"><span class="brand-mark" aria-hidden="true">刷</span><span class="brand-text"><span class="brand-name">刷题通关</span></span></button>
    <button class="sync-pill" type="button" data-phase="${phase}" data-sync-badge data-go="/settings" aria-label="账号与同步状态：${esc(PHASE_TEXT[phase] || phase)}">${syncBadgeHtml()}</button>
  </header>`;
}

function nav(active) {
  return `<nav class="bottom-nav" aria-label="主导航">${NAV_ITEMS.map(([r, label, ic]) => `<button class="nav-item${active === r ? ' active' : ''}" type="button" data-go="${r}"${active === r ? ' aria-current="page"' : ''}>${icon(ic, 22)}<span>${label}</span></button>`).join('')}</nav>`;
}

function pasteDialog() {
  return `<dialog id="paste-dialog" aria-label="粘贴题库 JSON">
    <h2>粘贴题库 JSON</h2>
    <p class="note">把油猴脚本导出的 JSON（stxp-bank/v1）粘贴到下面。</p>
    <textarea id="paste-json" class="field" rows="10" placeholder="粘贴 JSON 内容…"></textarea>
    <div class="actions end"><button class="btn" type="button" data-action="paste-close">取消</button><button class="btn btn-primary" type="button" data-action="paste-import">校验并导入</button></div>
  </dialog>`;
}

function renderNeedBanks(navKey) {
  $app.innerHTML = `${header()}<main>
    <section class="card empty-state">
      <h2>还没有题库</h2>
      <p class="note">先导入一份从学习通导出的题库 JSON，就可以开始闯关、学习和模拟考试了。</p>
      <div class="actions center"><button class="btn btn-primary" type="button" data-action="import">导入题库</button><button class="btn" type="button" data-action="demo">加载示例题库</button><button class="btn btn-ghost" type="button" data-go="/help">查看使用步骤</button></div>
    </section>
  </main>${nav(navKey)}`;
}

// ---------------------------------------------------------------------------
// 渲染：首页
// ---------------------------------------------------------------------------

function renderHome() {
  const t = totals();
  const hasBanks = t.courses > 0;
  const hero = `<section class="hero">
    <h1 class="hero-title">把复习，变成一场通关。</h1>
    <p class="hero-sub">导入自己的作业题库，在平板或电脑上随时练习。答错有解析，薄弱题自动进错题本；登录后换设备也能接着学。</p>
    <div class="actions">
      <button class="btn btn-primary" type="button" data-action="import">导入题库</button>
      <button class="btn" type="button" data-action="paste-open">粘贴 JSON</button>
      ${hasBanks ? '' : '<button class="btn btn-ghost" type="button" data-action="demo">加载示例题库</button>'}
    </div>
  </section>`;

  const stats = hasBanks ? `<section class="stats" aria-label="学习概览">
    <div class="stat"><strong>${t.courses}</strong><span>门课程</span></div>
    <div class="stat"><strong>${t.chapters}</strong><span>个章节</span></div>
    <div class="stat"><strong>${t.questions}</strong><span>道题目</span></div>
    <div class="stat"><strong>${t.mastered}<i>/${t.questions}</i></strong><span>已掌握</span></div>
  </section>` : '';

  let courses;
  if (!hasBanks) {
    courses = `<section class="card empty-state">
      <h2>先导入一份题库</h2>
      <p class="note">在电脑浏览器安装油猴脚本，打开你有权限查看的学习通作业页面，点击「导出题库」得到 JSON 文件，再回到这里导入。</p>
      <div class="actions center"><button class="btn btn-primary" type="button" data-action="import">选择 JSON 文件</button><button class="btn" type="button" data-action="demo">加载示例题库</button><button class="btn btn-ghost" type="button" data-go="/help">查看使用步骤</button></div>
    </section>`;
  } else {
    const cards = state.data.banks.map(course => {
      const qs = course.chapters.reduce((n, ch) => n + ch.questions.length, 0);
      const mastered = course.chapters.reduce((n, ch) => n + countMastered(course.id, ch), 0);
      const pct = qs ? Math.round(mastered / qs * 100) : 0;
      const wrong = state.data.wrong.filter(w => w.courseId === course.id).length;
      return `<article class="card course-card">
        <div class="course-top"><h3>${esc(course.name)}</h3>${course.demo ? '<span class="badge">示例</span>' : ''}</div>
        <p class="course-meta">${course.chapters.length} 个章节 · ${qs} 道题${wrong ? ` · ${wrong} 道错题` : ''}</p>
        <div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" aria-label="已掌握 ${pct}%"><span style="width:${pct}%"></span></div>
        <div class="course-foot"><span class="note" style="color:var(--muted);font-size:13px">已掌握 ${mastered}/${qs} 题</span><button class="btn btn-primary btn-sm" type="button" data-go="/course/${esc(course.id)}">打开课程</button></div>
      </article>`;
    }).join('');
    courses = `<div class="section-head"><h2>我的课程</h2><span class="note">已掌握 ${t.mastered} 题${t.wrong ? ` · ${t.wrong} 道错题` : ''}</span></div><div class="course-grid">${cards}</div>`;
  }

  $app.innerHTML = `${header()}<main>${hero}${stats}${courses}</main>${nav('/')}${pasteDialog()}`;
}

// ---------------------------------------------------------------------------
// 渲染：课程页
// ---------------------------------------------------------------------------

function renderCourse(cid) {
  const course = findCourse(cid);
  if (!course) { toast('没有找到这门课程。'); return go('/'); }
  const totalQ = course.chapters.reduce((n, ch) => n + ch.questions.length, 0);
  const masteredTotal = course.chapters.reduce((n, ch) => n + countMastered(cid, ch), 0);
  const rows = course.chapters.map(ch => {
    const p = state.data.progress[pkey(cid, ch.id)];
    const mastered = countMastered(cid, ch);
    const wrong = state.data.wrong.filter(w => w.courseId === cid && w.chapterId === ch.id).length;
    const translatable = ch.questions.filter(q => /[A-Za-z]{2}/.test(q.stem) || (q.options || []).some(o => /[A-Za-z]{2}/.test(o.text))).length;
    const translated = ch.questions.filter(q => q.translation?.stem).length;
    const transText = translating?.chapterKey === pkey(cid, ch.id)
      ? ` · 翻译中 ${translating.done}/${translating.total}${translating.retrying ? '（网络波动，自动重试中）' : ''}`
      : (translatable ? ` · 已翻译 ${translated}/${translatable}` : '');
    const stars = p?.cleared ? `<span class="badge badge-accent">已通关 ${'★'.repeat(Math.min(3, p.bestStars || 0))}</span>` : '';
    return `<div class="chapter-row">
      <div class="chapter-main">
        <div class="chapter-title"><h3>${esc(ch.name)}</h3>${stars}</div>
        <p class="chapter-meta">${ch.questions.length} 题 · 已掌握 ${mastered}/${ch.questions.length}${wrong ? ` · 错题 ${wrong}` : ''}${transText}</p>
      </div>
      <div class="chapter-actions">
        <button class="btn btn-primary btn-sm" type="button" data-action="start" data-mode="chapter" data-cid="${esc(cid)}" data-chid="${esc(ch.id)}">闯关</button>
        <button class="btn btn-sm" type="button" data-action="start" data-mode="study" data-cid="${esc(cid)}" data-chid="${esc(ch.id)}">学习</button>
        <button class="btn btn-sm" type="button" data-action="start" data-mode="random" data-cid="${esc(cid)}" data-chid="${esc(ch.id)}">随机练习</button>
        ${translatable ? `<button class="btn btn-ghost btn-sm" type="button" data-action="translate" data-cid="${esc(cid)}" data-chid="${esc(ch.id)}" ${translating ? 'disabled' : ''}>${translated >= translatable ? '重新翻译' : '联网翻译'}</button>` : ''}
      </div>
    </div>`;
  }).join('');

  $app.innerHTML = `${header()}<main>
    <button class="back-link" type="button" data-go="/">← 全部课程</button>
    <div class="page-head">
      <div>
        <h1>${esc(course.name)}</h1>
        <p class="note">${course.chapters.length} 个章节 · ${totalQ} 道题 · 已掌握 ${masteredTotal}/${totalQ}${course.demo ? ' · 示例课程' : ''}</p>
      </div>
      <div class="actions">
        <button class="btn btn-sm" type="button" data-action="start" data-mode="random" data-cid="${esc(cid)}">整门课程随机练习</button>
        <button class="btn btn-ghost btn-sm" type="button" data-action="rename-course" data-cid="${esc(cid)}">重命名</button>
        ${course.demo ? `<button class="btn btn-danger btn-sm" type="button" data-action="delete-course" data-cid="${esc(cid)}">删除示例</button>` : ''}
      </div>
    </div>
    <section class="card chapter-list">${rows || '<p class="empty-inline">还没有题目。</p>'}</section>
    <p class="note" style="margin-top:14px">闯关：3 点生命，答错扣 1 点并把该题排到本轮末尾。学习：按原顺序逐题作答，不扣生命，每题都显示答案和解析。随机练习：题目与选项打乱顺序。</p>
  </main>${nav('')}`;
}

// ---------------------------------------------------------------------------
// 渲染：练习 / 考试设置
// ---------------------------------------------------------------------------

function courseOptions(cid) {
  return `<option value="">全部课程</option>${state.data.banks.map(c => `<option value="${esc(c.id)}"${c.id === cid ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}`;
}

function chapterOptions(cid, chid) {
  if (!cid) return '<option value="">全部章节</option>';
  const course = findCourse(cid);
  return `<option value="">全部章节（整门课程）</option>${(course?.chapters || []).map(ch => `<option value="${esc(ch.id)}"${ch.id === chid ? ' selected' : ''}>${esc(ch.name)}</option>`).join('')}`;
}

function eligiblePool(list, mode) {
  return mode === 'exam' ? list.filter(q => ['single', 'multiple', 'judge', 'fill'].includes(q.type) && !q.answerMissing) : list;
}

function poolInfoText(cid, chid, mode) {
  const n = eligiblePool(questionsInScope(cid, chid), mode).length;
  return `当前范围可用 ${n} 道题${mode === 'exam' ? '（模拟考试只包含单选、多选、判断、填空，且有标准答案）' : ''}。`;
}

function updatePoolInfo() {
  const info = $app.querySelector('#pool-info'); if (!info) return;
  const cid = $app.querySelector('#scope-course')?.value || '';
  const chid = cid ? ($app.querySelector('#scope-chapter')?.value || '') : '';
  info.textContent = poolInfoText(cid, chid, info.dataset.mode || 'random');
}

function renderPracticeSetup() {
  if (!state.data.banks.length) return renderNeedBanks('/practice');
  const shuffleOn = state.data.settings.shuffleOptions;
  $app.innerHTML = `${header()}<main>
    <div class="page-head"><div>
      <h1>随机练习</h1>
      <p class="note">自选范围：可以只练某一章，也可以练整门课程的全部章节。题目顺序打乱，选项${shuffleOn ? '也会打乱' : '保持原顺序（可在设置中开启打乱）'}。</p>
    </div></div>
    <section class="card setup-card">
      <div class="field-grid">
        <label class="field-label">课程<select id="scope-course" class="field">${courseOptions('')}</select></label>
        <label class="field-label">章节<select id="scope-chapter" class="field">${chapterOptions('', '')}</select></label>
      </div>
      <label class="field-label">题量<select id="count" class="field"><option value="10">10 题</option><option value="20">20 题</option><option value="30">30 题</option><option value="50">50 题</option><option value="all">全部可用题目</option></select></label>
      <p class="note pool-info" id="pool-info" data-mode="random">${poolInfoText('', '', 'random')}</p>
      <div class="actions"><button class="btn btn-primary" type="button" data-action="start-setup" data-mode="random">开始练习</button></div>
    </section>
  </main>${nav('/practice')}`;
}

function renderExamSetup() {
  if (!state.data.banks.length) return renderNeedBanks('/exam');
  $app.innerHTML = `${header()}<main>
    <div class="page-head"><div>
      <h1>模拟考试</h1>
      <p class="note">交卷前不显示答案和解析，交卷后可以逐题回顾。题目顺序打乱，选项${state.data.settings.shuffleOptions ? '也会打乱' : '保持原顺序'}。</p>
    </div></div>
    <section class="card setup-card">
      <div class="field-grid">
        <label class="field-label">课程<select id="scope-course" class="field">${courseOptions('')}</select></label>
        <label class="field-label">章节<select id="scope-chapter" class="field">${chapterOptions('', '')}</select></label>
      </div>
      <div class="field-grid">
        <label class="field-label">题量<select id="count" class="field"><option value="10">10 题</option><option value="20">20 题</option><option value="30">30 题</option><option value="50">50 题</option><option value="all">全部可用题目</option></select></label>
        <label class="field-label">时长<select id="duration" class="field"><option value="0">不限时</option><option value="10">10 分钟</option><option value="15">15 分钟</option><option value="20">20 分钟</option></select></label>
      </div>
      <p class="note pool-info" id="pool-info" data-mode="exam">${poolInfoText('', '', 'exam')}</p>
      <div class="actions"><button class="btn btn-primary" type="button" data-action="start-setup" data-mode="exam">开始考试</button></div>
    </section>
  </main>${nav('/exam')}`;
}

// ---------------------------------------------------------------------------
// 渲染：错题本
// ---------------------------------------------------------------------------

function renderWrong() {
  const items = state.data.wrong.slice().sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  const rows = items.map(w => {
    const q = questionsInScope(w.courseId, w.chapterId).find(x => x.id === w.questionId);
    if (!q) return '';
    return `<div class="list-row">
      <div class="list-main">
        <p class="list-title">${esc(String(q.stem || '').slice(0, 90))}</p>
        <p class="note">${esc(q.courseName)} · ${esc(q.chapterName)} · 答错 ${w.count} 次 · ${esc(fmtWhen(w.lastAt))}</p>
      </div>
      <button class="btn btn-sm" type="button" data-action="review-one" data-key="${esc(w.key)}">练习</button>
    </div>`;
  }).join('');
  $app.innerHTML = `${header()}<main>
    <div class="page-head">
      <div><h1>错题本</h1><p class="note">共 ${items.length} 道。重练答对后会自动移出；也可以只练其中某一道。</p></div>
      <div class="actions">
        <button class="btn btn-primary" type="button" data-action="start" data-mode="wrong" ${items.length ? '' : 'disabled'}>重练全部</button>
        <button class="btn btn-danger" type="button" data-action="clear-wrong" ${items.length ? '' : 'disabled'}>清空</button>
      </div>
    </div>
    ${items.length ? `<section class="card" style="padding:4px 20px">${rows || '<p class="empty-inline">对应的题目已经不在题库里了。</p>'}</section>` : `<section class="card empty-state"><h2>错题本空空的</h2><p class="note">练习或考试中答错的题会自动出现在这里。</p><div class="actions center"><button class="btn btn-primary" type="button" data-go="/practice">去练习</button></div></section>`}
  </main>${nav('/wrong')}`;
}

// ---------------------------------------------------------------------------
// 渲染：设置
// ---------------------------------------------------------------------------

function renderSettings() {
  const s = state.data.settings;
  const ai = state.secrets.ai;
  $app.innerHTML = `${header()}<main>
    <div class="page-head"><div><h1>设置</h1></div></div>
    ${accountCardHtml()}
    <section class="card">
      <h2 class="card-title">学习与外观</h2>
      <div class="setting-list">
        <div class="setting-row">
          <div><strong>主题</strong><p class="note">跟随系统，或固定为浅色 / 深色。</p></div>
          <select id="set-theme" class="field field-inline" aria-label="主题">
            <option value="auto"${s.theme === 'auto' ? ' selected' : ''}>跟随系统</option>
            <option value="light"${s.theme === 'light' ? ' selected' : ''}>浅色</option>
            <option value="dark"${s.theme === 'dark' ? ' selected' : ''}>深色</option>
          </select>
        </div>
        <div class="setting-row">
          <div><strong>提示音</strong><p class="note">答对、答错时播放一声轻提示音。</p></div>
          <input id="set-sound" type="checkbox" ${s.sound ? 'checked' : ''} aria-label="提示音">
        </div>
        <div class="setting-row">
          <div><strong>选项打乱</strong><p class="note">闯关、随机练习和考试中，单选、多选题的选项以随机顺序显示（判断题不受影响）。学习模式始终按原顺序显示。</p></div>
          <input id="set-shuffle" type="checkbox" ${s.shuffleOptions ? 'checked' : ''} aria-label="选项打乱">
        </div>
      </div>
    </section>

    <section class="card">
      <h2 class="card-title">DeepSeek 英文翻译 <span class="badge">可选</span></h2>
      <p class="card-desc">开启后可在课程页对英文题目联网翻译。API Key 只保存在这台设备，不会同步，也不会写入备份文件。</p>
      <label class="field-label">接口地址<input id="ai-endpoint" class="field" type="url" value="${esc(ai.endpoint)}" placeholder="https://api.deepseek.com/chat/completions" autocomplete="off"></label>
      <label class="field-label">模型名称<input id="ai-model" class="field" value="${esc(ai.model)}" placeholder="deepseek-chat" autocomplete="off"></label>
      <label class="field-label">API Key<input id="ai-key" class="field" type="password" value="${esc(ai.apiKey)}" placeholder="粘贴你新生成的 DeepSeek API Key" autocomplete="off"></label>
      <div class="actions"><button class="btn btn-primary" type="button" data-action="ai-save">保存 AI 设置</button><button class="btn" type="button" data-action="ai-test">测试连接</button></div>
      <p id="ai-status" class="note" style="margin-top:10px" role="status" aria-live="polite"></p>
    </section>

    <section class="card">
      <h2 class="card-title">备份与恢复</h2>
      <p class="card-desc">备份包含题库、译文、进度、错题和偏好设置，不包含 AI Key。${isSignedIn() ? '已登录时导入备份，会把账号云端也更新为备份内容。' : '未登录时导入备份，只覆盖本机数据。'}</p>
      <div class="actions">
        <button class="btn" type="button" data-action="export-backup">导出备份</button>
        <button class="btn" type="button" data-action="import-backup">导入备份</button>
        <button class="btn btn-danger" type="button" data-action="reset-all">${isSignedIn() ? '清空云端与本机数据' : '清空本机数据'}</button>
      </div>
    </section>

    <section class="card">
      <h2 class="card-title">使用帮助</h2>
      <p class="card-desc">从学习通导出题库的步骤、各种练习模式、平板安装与离线说明。</p>
      <div class="actions"><button class="btn btn-ghost btn-sm" type="button" data-go="/help">查看使用步骤</button></div>
    </section>
  </main>${nav('/settings')}`;
}

function loginFormHtml() {
  const l = ui.login;
  const cooldown = Math.max(0, Math.ceil((l.cooldownUntil - Date.now()) / 1000));
  const errorHtml = l.error ? `<div class="banner bad" style="margin-bottom:12px" role="alert">${esc(l.error)}</div>` : '';
  const noticeHtml = l.notice ? `<div class="banner good" style="margin-bottom:12px">${esc(l.notice)}</div>` : '';
  if (!l.sent) {
    return `${errorHtml}${noticeHtml}
      <label class="field-label">邮箱<input id="login-email" class="field" type="email" inputmode="email" autocomplete="email" value="${esc(l.email)}" placeholder="name@example.com" ${l.busy ? 'disabled' : ''}></label>
      <div class="actions"><button class="btn btn-primary" type="button" data-action="login-send" ${l.busy ? 'disabled' : ''}>${l.busy ? '发送中…' : '发送验证码'}</button></div>`;
  }
  return `${errorHtml}${noticeHtml}
    <label class="field-label">验证码<input id="login-code" class="field field-code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" value="${esc(l.code)}" placeholder="······" ${l.busy ? 'disabled' : ''}></label>
    <p class="note" style="margin:-4px 0 12px">验证码已发到 <strong>${esc(l.email)}</strong>，10 分钟内有效。</p>
    <div class="actions">
      <button class="btn btn-primary" type="button" data-action="login-verify" ${l.busy ? 'disabled' : ''}>${l.busy ? '验证中…' : '登录'}</button>
      <button class="btn btn-ghost" type="button" id="login-resend" data-action="login-send" ${l.busy || cooldown > 0 ? 'disabled' : ''}>${cooldown > 0 ? `重新发送（${cooldown}s）` : '重新发送验证码'}</button>
      <button class="btn btn-ghost" type="button" data-action="login-reset" ${l.busy ? 'disabled' : ''}>换个邮箱</button>
    </div>`;
}

function accountCardHtml() {
  if (!syncStatus.configured) {
    return `<section class="card">
      <h2 class="card-title">账号与同步</h2>
      <p class="card-desc">当前是<strong>本地模式</strong>：题库、进度和错题只保存在这台设备。配置云同步后，在电脑导入的题库和翻译，平板登录同一账号就能直接看到。</p>
      <p class="note">如需开启：按项目里的 <code>supabase/README.md</code> 建好 Supabase 项目，再把 Project URL 与公开的 anon key 填入 <code>config.js</code> 即可。不填也能正常使用本站的全部学习功能。</p>
    </section>`;
  }
  const phase = syncPhase();
  if (!isSignedIn()) {
    const expired = phase === 'expired';
    return `<section class="card">
      <h2 class="card-title">登录刷题账号</h2>
      <p class="card-desc">用邮箱收 6 位验证码登录，不需要记密码。登录后，题库、译文、进度和错题会在你的电脑与平板之间自动同步。</p>
      ${expired ? `<div class="banner warn" style="margin-bottom:12px">${esc(syncStatus.error || '登录已过期，请重新登录。')}本机尚未同步的更改会保留，重新登录同一账号后自动续传。</div>` : ''}
      ${loginFormHtml()}
      <p class="note" style="margin-top:12px">验证码邮件每小时大约只能发 2 封；没收到可以在倒计时结束后重发，或检查垃圾箱。</p>
    </section>`;
  }
  return `<section class="card">
    <div class="account-head">
      <div><h2 class="card-title">已登录</h2><p class="account-email">${esc(syncStatus.email || '')}</p></div>
      <span class="badge badge-accent" data-account-phase data-phase="${phase}">${esc(PHASE_TEXT[phase] || '')}</span>
    </div>
    <p class="note" data-sync-status style="margin:8px 0 14px">${esc(syncStatusLine())}</p>
    <div class="actions">
      <button class="btn btn-primary" type="button" data-action="sync-now" ${phase === 'syncing' ? 'disabled' : ''}>${phase === 'syncing' ? '同步中…' : '立即同步'}</button>
      <button class="btn" type="button" data-action="logout">退出登录</button>
    </div>
    <div class="danger-zone">
      <p class="note">删除云端数据会清空账号里的全部题库、进度和错题，所有设备都会随之清空，且无法恢复。</p>
      <button class="btn btn-danger btn-sm" type="button" data-action="delete-cloud">删除云端数据</button>
    </div>
  </section>`;
}

// ---------------------------------------------------------------------------
// 渲染：帮助
// ---------------------------------------------------------------------------

function renderHelp() {
  $app.innerHTML = `${header()}<main>
    <button class="back-link" type="button" data-go="/">← 返回首页</button>
    <div class="page-head"><div><h1>使用步骤</h1><p class="note">从导入题库到多设备同步，下面是完整说明。</p></div></div>
    <section class="card">
      <h2 class="card-title">1. 从学习通导出题库</h2>
      <ol class="help-steps">
        <li>在电脑浏览器安装 Tampermonkey 或 Violentmonkey。</li>
        <li>把项目里的 <code>extractor/chaoxing-extractor.user.js</code> 安装到脚本管理器。</li>
        <li>用浏览器正常登录学习通，打开你有权限查看的作业页面，点右下角「导出题库」。</li>
        <li>脚本只读当前页面内容，文件在本机生成。把 JSON 传到平板，在首页点「导入题库」即可（支持一次选多个文件）。</li>
      </ol>
      <p class="note" style="margin-top:10px">应用不要求学习通账号密码，也不读取或上传 Cookie。页面没有提供标准答案的题目会作为自评题处理。</p>
    </section>
    <section class="card">
      <h2 class="card-title">2. 五种练习方式</h2>
      <ol class="help-steps">
        <li><strong>闯关</strong>：每章 3 点生命，答错扣 1 点并把这道题排到本轮末尾，直到全部答对才通关。</li>
        <li><strong>学习</strong>：每章单独进入，按原顺序逐题作答，不扣生命；无论对错，确认后都会显示正确答案、解析和中文翻译。</li>
        <li><strong>随机练习</strong>：范围可选某一章或整门课程的全部章节，题目顺序打乱；开启「选项打乱」时选项顺序也随机（答案和译文跟着选项走）。</li>
        <li><strong>错题重练</strong>：答错的题自动进入错题本；可以重练全部，也可以只练一道，重练答对后自动移出。</li>
        <li><strong>模拟考试</strong>：只考能自动判分的题，交卷前不显示答案，交卷后给分并逐题回顾。</li>
      </ol>
      <p class="note" style="margin-top:10px">匹配 / 配伍类题目按「多选」处理：选出全部对应选项才算对，少选或多选都不得分。</p>
    </section>
    <section class="card">
      <h2 class="card-title">3. 账号与跨设备同步</h2>
      <ol class="help-steps">
        <li>在设置页输入邮箱，收到 6 位验证码后登录（不需要密码）。</li>
        <li>电脑上导入的题库、翻译好的英文、进度和错题会自动上传；平板上登录同一账号会自动出现。</li>
        <li>没有网络时照常刷题，改动先记在这台设备上，联网后自动补传。</li>
        <li>退出登录会清除本机上的账号数据（云端保留），换账号登录不会看到上一个账号的内容。</li>
      </ol>
      <p class="note" style="margin-top:10px">网站账号与学习通账号完全无关；DeepSeek API Key 只留在本机，永不同步。</p>
    </section>
    <section class="card">
      <h2 class="card-title">4. 平板安装与离线</h2>
      <p class="card-desc" style="margin-bottom:6px">iPad Safari：分享 → 添加到主屏幕。Android Chrome / Edge：菜单 → 安装应用或添加到主屏幕。</p>
      <p class="card-desc" style="margin-bottom:0">首次通过 HTTPS 打开后会缓存应用，断网也能继续使用已同步的题库；远程图片和未翻译的题目需要联网。建议定期在设置页导出备份。</p>
    </section>
  </main>${nav('')}`;
}

// ---------------------------------------------------------------------------
// 渲染：答题页
// ---------------------------------------------------------------------------

function translationHtml(q) {
  const t = q.translation;
  if (!t?.stem) return '';
  const opts = Array.isArray(q.options) && q.options.length
    ? `<ul>${q.options.map(o => `<li><strong>${esc(o.key)}.</strong> ${esc(t.options?.[o.key] || '—')}</li>`).join('')}</ul>` : '';
  return `<div class="translation"><h4>中文翻译</h4><p>${esc(t.stem)}</p>${opts}</div>`;
}

function feedbackHtml(q, result) {
  if (result?.needsSelfRating) {
    const rated = Boolean(play.rated);
    const ref = q.referenceAnswer || q.answerText || '页面没有提供标准答案。';
    const verdict = rated ? `<p class="fb-verdict">已记录：${result.correct ? '掌握' : '还不熟'}</p>` : '';
    const ask = rated ? '' : `<p>你觉得这道题掌握了吗？</p><div class="actions"><button class="btn btn-primary btn-sm" type="button" data-action="rate" data-yes="1" ${play.busy ? 'disabled' : ''}>掌握了</button><button class="btn btn-sm" type="button" data-action="rate" data-yes="0" ${play.busy ? 'disabled' : ''}>还不熟</button></div>`;
    return `<div class="feedback neutral"><h3>参考答案</h3><p>${esc(ref)}</p>${q.explanation ? `<p class="note">${esc(q.explanation)}</p>` : ''}${verdict}${ask}${translationHtml(q)}</div>`;
  }
  const good = Boolean(result?.correct);
  const retryNote = play.mode === 'chapter' && !good && !play.run?.finished ? '<p class="note">这道题已排到本轮末尾，稍后会再出现一次。</p>' : '';
  return `<div class="feedback ${good ? 'good' : 'bad'}">
    <h3>${good ? '回答正确' : '回答错误'}</h3>
    <p class="answer-line">正确答案：${esc(correctText(q))}</p>
    ${q.explanation ? `<p>${esc(q.explanation)}</p>` : ''}
    ${q.answerInferred ? '<p class="note">标准答案是按本题“答对”状态推断的，请核对。</p>' : ''}
    ${retryNote}
    ${translationHtml(q)}
  </div>`;
}

function examCardHtml() {
  const cells = play.questions.map((q, i) => {
    const done = play.responses[i] != null && !isBlankResponse(play.responses[i]);
    return `<button class="btn btn-sm${done ? ' answered' : ''}${i === play.index ? ' current' : ''}" type="button" data-action="jump" data-index="${i}" aria-label="第 ${i + 1} 题${done ? '，已作答' : '，未作答'}">${i + 1}</button>`;
  }).join('');
  return `<div class="exam-card"><h3>答题卡（已答 ${play.responses.filter(r => r != null).length} / ${play.questions.length}）</h3><div class="answer-grid">${cells}</div></div>`;
}

function playFooterHtml(answered, ordinal, total) {
  const mode = play.mode;
  if (mode === 'exam') {
    return `<button class="btn" type="button" data-action="prev" ${play.index === 0 ? 'disabled' : ''}>上一题</button>
      <button class="btn" type="button" data-action="card">答题卡</button>
      <button class="btn" type="button" data-action="next" ${play.index >= play.questions.length - 1 ? 'disabled' : ''}>下一题</button>
      <button class="btn btn-primary" type="button" data-action="submit-exam">交卷</button>`;
  }
  if (!answered) {
    return `<button class="btn btn-primary btn-wide" type="button" data-action="confirm" ${play.busy ? 'disabled' : ''}>${mode === 'study' ? '确认并查看答案' : '确认作答'}</button>`;
  }
  if (mode === 'chapter') {
    return play.run.finished
      ? '<button class="btn btn-primary btn-wide" type="button" data-action="result">查看结果</button>'
      : '<button class="btn btn-primary btn-wide" type="button" data-action="next">下一题</button>';
  }
  return `<button class="btn btn-primary btn-wide" type="button" data-action="next">${ordinal >= total - 1 ? '查看结果' : '下一题'}</button>`;
}

function renderPlay() {
  if (!play) return go('/');
  if (play.mode === 'exam' && play.reviewing) return renderExamResult(play);
  const q = currentQuestion();
  if (!q) return finishPlay();

  const mode = play.mode;
  const answered = play.submitted;
  const result = play.result || {};
  const ordinal = currentOrdinal();
  const total = Math.max(currentTotal(), ordinal + 1);
  const isChoice = ['single', 'multiple', 'judge'].includes(q.type);
  const multi = q.type === 'multiple';
  const selected = new Set(play.selected || []);
  const reveal = answered && !result.needsSelfRating;

  let body = '';
  if (isChoice) {
    const opts = (q.options || []).map(o => {
      let cls = 'option';
      if (selected.has(o.key)) cls += ' selected';
      let flag = '';
      if (reveal) {
        const isCorrect = (q.answer || []).includes(o.key);
        if (isCorrect) { cls += ' correct'; flag = selected.has(o.key) ? '你的选择 · 正确' : '正确答案'; }
        else if (selected.has(o.key)) { cls += ' incorrect'; flag = '你的选择'; }
      }
      return `<button class="${cls}" type="button" data-option="${esc(o.key)}" ${answered ? 'disabled' : ''} aria-pressed="${selected.has(o.key)}"><span class="option-key" aria-hidden="true">${esc(o.key)}</span><span class="option-text">${esc(o.text)}</span>${flag ? `<span class="option-flag">${flag}</span>` : ''}</button>`;
    }).join('');
    body = `<div class="options" role="${multi ? 'group' : 'radiogroup'}" aria-label="选项${multi ? '（可多选）' : ''}">${opts}</div>`;
  } else if (q.type === 'fill') {
    const blanks = Math.max(1, Array.isArray(q.answer) ? q.answer.length : 1);
    body = `<div class="fill-list">${Array.from({ length: blanks }, (_, i) => `<input class="field" data-fill="${i}" ${answered ? 'disabled' : ''} value="${esc(play.selected?.[i] ?? '')}" placeholder="第 ${i + 1} 空" autocomplete="off" aria-label="第 ${i + 1} 空">`).join('')}</div>`;
  } else {
    body = `<textarea class="field essay-input" rows="5" data-essay ${answered ? 'disabled' : ''} placeholder="在这里写下你的思路（可不填，确认后查看参考答案）">${esc(typeof play.response === 'string' ? play.response : '')}</textarea>`;
  }

  const hint = q.matching || /匹配|配伍|连线|配对/.test(q.rawType || '') ? '<p class="q-hint">匹配题：请选出全部对应项，少选或多选都不得分。</p>' : '';
  const flags = [
    q.answerMissing ? '<span class="badge badge-warn">无标准答案 · 自评</span>' : '',
    q.answerInferred ? '<span class="badge badge-warn">答案为推断</span>' : ''
  ].join('');

  let status = '';
  if (mode === 'chapter') {
    const hp = Math.max(0, play.run.hp);
    status = `<span class="hearts" aria-label="剩余生命 ${hp}">${'♥'.repeat(hp)}${'♡'.repeat(Math.max(0, 3 - hp))}</span><span class="note">连击 ${play.run.combo} · ${play.run.score} 分</span>`;
  } else if (mode === 'exam') {
    status = '<span class="clock" id="exam-clock"></span>';
  } else if (mode === 'study') {
    status = '<span class="note">不扣生命</span>';
  } else {
    status = `<span class="note">对 ${play.correctCount} · 错 ${play.wrongCount}</span>`;
  }

  const progressWidth = Math.min(100, (ordinal + 1) / total * 100);
  $app.innerHTML = `<main class="play-shell">
    <div class="play-top">
      <button class="btn btn-ghost btn-sm" type="button" data-action="exit">退出</button>
      <div class="play-title"><strong>${MODE_TITLE[mode] || '练习'}</strong><span class="note">第 ${ordinal + 1} / ${total} 题</span></div>
      <div class="play-status">${status}</div>
    </div>
    <div class="progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progressWidth)}"><span style="width:${progressWidth}%"></span></div>
    <section class="question-card" aria-live="polite">
      <div class="q-meta"><span class="badge">${typeLabel(q)}</span>${mode === 'study' && q.chapterName ? `<span class="note" style="color:var(--muted);font-size:12.5px">${esc(q.chapterName)}</span>` : ''}${flags}</div>
      <div class="q-stem">${q.stemHtml ? sanitizeHtml(q.stemHtml) : esc(q.stem).replace(/\n/g, '<br>')}</div>
      ${hint}
      ${body}
      ${answered && mode !== 'exam' ? feedbackHtml(q, result) : ''}
      ${mode === 'exam' && play.cardOpen ? examCardHtml() : ''}
    </section>
    <div class="play-footer">${playFooterHtml(answered, ordinal, total)}</div>
  </main>`;

  if (mode === 'exam') scheduleClock();
}

function renderExamReviewHtml(exam) {
  const cards = exam.questions.map((q, i) => {
    const resp = exam.responses[i];
    const graded = gradeQuestion(q, resp ?? []);
    const ok = resp != null && graded.correct;
    return `<article class="card review-card">
      <div class="q-meta"><span class="badge ${ok ? 'badge-good' : 'badge-bad'}">${ok ? '答对' : '答错'}</span><span class="note">第 ${i + 1} 题 · ${typeLabel(q)}</span></div>
      <h3>${esc(q.stem)}</h3>
      <p class="your-answer">你的答案：${esc(responseText(q, resp))}</p>
      <p>正确答案：${esc(correctText(q))}</p>
      ${q.explanation ? `<p class="note">${esc(q.explanation)}</p>` : ''}
    </article>`;
  }).join('');
  return `<main>
    <button class="back-link" type="button" data-action="exam-back">← 返回成绩</button>
    <div class="page-head"><div><h1>逐题回顾</h1><p class="note">共 ${exam.questions.length} 题 · 答对 ${exam.correctCount} 题 · ${exam.score} 分</p></div></div>
    <div class="review-list">${cards}</div>
    <div class="actions" style="margin-top:18px"><button class="btn" type="button" data-action="exam-back">返回成绩</button><button class="btn btn-primary" type="button" data-go="/">返回首页</button></div>
  </main>${nav('')}`;
}

function renderExamResult(exam) {
  if (exam.showReview) { $app.innerHTML = `${header()}${renderExamReviewHtml(exam)}`; return; }
  const mark = exam.score >= 60 ? 'good' : 'warn';
  $app.innerHTML = `${header()}<main>
    <section class="card result-card">
      <div class="result-mark ${mark}">${icon(exam.score >= 60 ? 'trophy' : 'edit', 30)}</div>
      <p class="result-kicker">${exam.auto ? '时间到，已自动交卷' : '模拟考试结束'}</p>
      <h1 class="result-title">${exam.score >= 60 ? '考试完成' : '继续加油'}</h1>
      <div class="result-score">${exam.score}<small>分</small></div>
      <p class="note">答对 ${exam.correctCount} / ${exam.questions.length} 题 · 答错的题已进入错题本</p>
      <div class="actions center">
        <button class="btn btn-primary" type="button" data-action="exam-review">逐题回顾</button>
        <button class="btn" type="button" data-go="/">返回首页</button>
        <button class="btn btn-ghost" type="button" data-go="/wrong">查看错题</button>
      </div>
    </section>
  </main>${nav('')}`;
}

// ---------------------------------------------------------------------------
// 渲染：一轮结束的成绩页
// ---------------------------------------------------------------------------

function renderSummary() {
  const f = lastFinished;
  if (!f) return go('/');
  const mode = f.mode, total = f.total, correct = f.correctCount, wrong = f.wrongCount;
  let mark = 'bg', iconName = 'check', title = '', detail = '';

  if (mode === 'chapter') {
    const cleared = f.run?.outcome === 'cleared';
    mark = cleared ? 'good' : 'warn';
    iconName = cleared ? 'trophy' : 'refresh';
    title = cleared ? '章节通关！' : '生命用完了';
    const stars = cleared ? '★'.repeat(Math.max(0, f.run.stars)) + '☆'.repeat(Math.max(0, 3 - f.run.stars)) : '☆☆☆';
    detail = `<p class="result-stars" aria-label="${cleared ? `获得 ${f.run.stars} 颗星` : '未通关'}">${stars}</p><p class="note">得分 ${f.run?.score ?? 0} · 最长连击 ${f.run?.bestCombo ?? 0} · 答对 ${correct} 题</p>`;
  } else if (mode === 'study') {
    iconName = 'check';
    title = '学习完成';
    detail = `<p class="note">答对 ${correct} 题 · 答错 ${wrong} 题${total ? ` · 正确率 ${Math.round(correct / total * 100)}%` : ''}</p>`;
  } else if (mode === 'wrong') {
    iconName = 'bookmark';
    title = '错题重练完成';
    detail = `<p class="note">答对 ${correct} 题 · 答错 ${wrong} 题。答对的题已移出错题本。</p>`;
  } else {
    iconName = 'check';
    title = '练习完成';
    detail = `<p class="note">答对 ${correct} 题 · 答错 ${wrong} 题${total ? ` · 正确率 ${Math.round(correct / total * 100)}%` : ''}</p>`;
  }

  const retryLabel = mode === 'study' ? '再学一遍' : '再练一次';
  const buttons = [];
  buttons.push(`<button class="btn btn-primary" type="button" data-action="retry">${retryLabel}</button>`);
  if (mode === 'wrong') {
    buttons.push('<button class="btn" type="button" data-go="/wrong">返回错题本</button>');
    buttons.push('<button class="btn btn-ghost" type="button" data-go="/">返回首页</button>');
  } else if (f.cid && findCourse(f.cid)) {
    buttons.push(`<button class="btn" type="button" data-go="/course/${esc(f.cid)}">返回课程</button>`);
    buttons.push('<button class="btn btn-ghost" type="button" data-go="/wrong">查看错题</button>');
  } else {
    buttons.push('<button class="btn" type="button" data-go="/">返回首页</button>');
    buttons.push('<button class="btn btn-ghost" type="button" data-go="/wrong">查看错题</button>');
  }

  $app.innerHTML = `${header()}<main>
    <section class="card result-card">
      <div class="result-mark ${mark}">${icon(iconName, 30)}</div>
      <p class="result-kicker">${MODE_TITLE[mode] || '练习'}</p>
      <h1 class="result-title">${title}</h1>
      ${detail}
      <div class="actions center">${buttons.join('')}</div>
    </section>
  </main>`;
}

// ---------------------------------------------------------------------------
// 渲染入口
// ---------------------------------------------------------------------------

function render() {
  if (!state) return;
  const r = route();
  if (r === '/') return renderHome();
  if (r.startsWith('/course/')) return renderCourse(decodeURIComponent(r.split('/')[2] || ''));
  if (r === '/play') { if (play) return renderPlay(); if (lastFinished) return renderSummary(); return go('/'); }
  if (r === '/practice') return renderPracticeSetup();
  if (r === '/exam') return renderExamSetup();
  if (r === '/wrong') return renderWrong();
  if (r === '/settings') return renderSettings();
  if (r === '/help') return renderHelp();
  go('/');
}

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

$app.addEventListener('click', async e => {
  const btn = e.target.closest('button');
  if (!btn || btn.disabled) return;
  if (btn.hasAttribute('data-option')) { chooseOption(btn.dataset.option); return; }
  if (btn.dataset.action) { await handleAction(btn.dataset.action, btn); return; }
  if (btn.hasAttribute('data-go')) { navigate(btn.dataset.go); return; }
});

async function handleAction(action, el) {
  switch (action) {
    case 'import': fileInput.dataset.kind = 'bank'; fileInput.click(); return;
    case 'paste-open': $app.querySelector('#paste-dialog')?.showModal(); return;
    case 'paste-close': $app.querySelector('#paste-dialog')?.close(); return;
    case 'paste-import': {
      const text = $app.querySelector('#paste-json')?.value || '';
      try {
        const parsed = JSON.parse(text);
        const res = await importAny(parsed);
        if (res.ok) $app.querySelector('#paste-dialog')?.close();
      } catch (err) { toast(`导入失败：${err.message}`); }
      return;
    }
    case 'demo': return loadDemo();
    case 'start':
      if (el.dataset.mode === 'wrong' && !el.dataset.cid) return startWrongAll();
      return startSession(el.dataset.mode, { cid: el.dataset.cid || '', chid: el.dataset.chid || '' });
    case 'translate': return translateChapter(el.dataset.cid, el.dataset.chid);
    case 'rename-course': return startRenameCourse(el.dataset.cid);
    case 'delete-course': return deleteCourse(el.dataset.cid);
    case 'review-one': return reviewOne(el.dataset.key);
    case 'clear-wrong': return clearWrongBook();
    case 'start-setup': return startFromSetup(el.dataset.mode);
    case 'exit': return exitPlay();
    case 'confirm': return confirmAnswer();
    case 'rate': return rateSelf(el.dataset.yes === '1');
    case 'next': return nextQuestion();
    case 'result': return finishPlay();
    case 'prev': if (play) examGoTo(play.index - 1); return;
    case 'jump': if (play) examGoTo(Number(el.dataset.index)); return;
    case 'card': if (play) { saveCurrentExamResponse(); play.cardOpen = !play.cardOpen; renderPlay(); } return;
    case 'submit-exam': return submitExam();
    case 'exam-review': if (play) { play.showReview = true; renderPlay(); } return;
    case 'exam-back': if (play) { play.showReview = false; renderPlay(); } return;
    case 'retry': return retryFinished();
    case 'sync-now': try { await engine.syncNow(); } catch { /* 状态已通过 onStatus 更新 */ } return;
    case 'logout': return logoutAccount();
    case 'delete-cloud': return deleteCloud();
    case 'login-send': return sendLoginCode();
    case 'login-verify': return verifyLoginCode();
    case 'login-reset': ui.login = { ...emptyLogin(), email: ui.login.email }; rerenderSettings(); return;
    case 'export-backup': return exportBackup();
    case 'import-backup': fileInput.dataset.kind = 'backup'; fileInput.click(); return;
    case 'reset-all': return resetAll();
    case 'ai-save': return aiSave();
    case 'ai-test': return aiTest();
    default: return;
  }
}

function startWrongAll() {
  const lookup = new Map(questionsInScope('').map(q => [qkey(q.courseId, q.chapterId, q.id), q]));
  const items = state.data.wrong.slice().sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0));
  const list = items.map(w => lookup.get(qkey(w.courseId, w.chapterId, w.questionId))).filter(Boolean);
  if (!list.length) return toast('错题本里没有可练习的题目。');
  startSession('wrong', { cid: '', chid: '', questions: list, count: 'all' });
}

function reviewOne(key) {
  const w = state.data.wrong.find(x => x.key === key);
  if (!w) return toast('这道错题已经不在错题本里了。');
  const q = questionsInScope(w.courseId, w.chapterId).find(x => x.id === w.questionId);
  if (!q) return toast('题库里找不到这道题了。');
  startSession('wrong', { cid: w.courseId, chid: w.chapterId, questions: [q], count: 'all' });
}

function startFromSetup(mode) {
  const cid = $app.querySelector('#scope-course')?.value || '';
  const chid = cid ? ($app.querySelector('#scope-chapter')?.value || '') : '';
  const count = $app.querySelector('#count')?.value || 'all';
  const duration = Number($app.querySelector('#duration')?.value || 0);
  startSession(mode, { cid, chid, count, duration });
}

$app.addEventListener('input', e => {
  const t = e.target;
  if (t.matches('[data-fill]') && play) {
    const i = Number(t.dataset.fill);
    if (!Array.isArray(play.selected)) play.selected = [];
    play.selected[i] = t.value;
  } else if (t.id === 'login-code') {
    const clean = t.value.replace(/\D/g, '').slice(0, 6);
    if (t.value !== clean) t.value = clean;
    ui.login.code = clean;
  } else if (t.id === 'login-email') {
    ui.login.email = t.value;
  }
});

$app.addEventListener('change', async e => {
  const t = e.target;
  if (t.id === 'set-theme') { await saveSettings({ theme: t.value }); applyTheme(); return; }
  if (t.id === 'set-sound') { await saveSettings({ sound: t.checked }); return; }
  if (t.id === 'set-shuffle') { await saveSettings({ shuffleOptions: t.checked }); return; }
  if (t.id === 'scope-course') {
    const chSel = $app.querySelector('#scope-chapter');
    if (chSel) chSel.innerHTML = chapterOptions(t.value, '');
    updatePoolInfo();
    return;
  }
  if (t.id === 'scope-chapter') { updatePoolInfo(); return; }
});

fileInput.addEventListener('change', async () => {
  const files = [...(fileInput.files || [])];
  const kind = fileInput.dataset.kind || 'bank';
  if (!files.length) return;
  try {
    if (kind === 'backup') {
      let parsed;
      try { parsed = JSON.parse(await files[0].text()); } catch { return toast('这个文件不是有效的 JSON 备份。'); }
      await importBackupFile(parsed);
      return;
    }
    let imported = 0, firstCid = '', lastError = '';
    for (const file of files) {
      let parsed;
      try { parsed = JSON.parse(await file.text()); } catch { toast(`${file.name} 不是有效的 JSON 文件`); continue; }
      if (/^chapter\d+$/i.test(parsed.chapter || '')) parsed.chapter = String(parsed.chapter).replace(/^chapter/i, '第') + '章';
      try {
        const res = await importAny(parsed, { navigate: files.length === 1 });
        if (res.ok) { imported += 1; if (!firstCid) firstCid = courseIdFor(String(parsed.course ?? '未命名课程').trim() || '未命名课程'); }
      } catch (err) {
        lastError = err.message || String(err);
        toast(files.length > 1 ? `${file.name}：${lastError}` : `导入失败：${lastError}`, 6000);
      }
    }
    if (!imported && lastError) return;
    if (files.length > 1) {
      if (imported) { toast(`已导入 ${imported} 个题库文件`); }
      if (firstCid) navigate(`/course/${firstCid}`); else render();
    }
  } catch (err) {
    toast(`导入失败：${err.message}`);
  } finally {
    fileInput.value = '';
  }
});

window.addEventListener('hashchange', () => {
  const r = route();
  if (r !== '/play') { play = null; lastFinished = null; clearTimeout(clockTimer); }
  render();
});

window.addEventListener('beforeunload', e => {
  if (play && play.mode === 'exam' && !play.reviewing) { e.preventDefault(); e.returnValue = ''; }
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function init() {
  state = await readState();
  if (state.isNewDevice) await saveDevice(state.device);
  engine = createSyncEngine(host, { config });
  syncStatus = engine.snapshot();
  applyTheme();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { if ((state?.data?.settings?.theme || 'auto') === 'auto') applyTheme(); });
  window.addEventListener('online', () => { engine.handleOnline(); updateSyncBadges(); });
  window.addEventListener('offline', () => { engine.handleOffline(); updateSyncBadges(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') engine.handleVisible(); });
  setInterval(() => { if (isSignedIn() && navigator.onLine !== false) engine.handleVisible(); }, 60000);
  render();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('./sw.js').catch(() => {});
}

init().catch(err => {
  $app.innerHTML = `<section class="card empty-state" style="margin-top:40px"><h2>应用无法启动</h2><p class="note">${esc(err?.message || '本地数据库暂时不可用。')}</p><div class="actions center"><button class="btn btn-primary" type="button" onclick="location.reload()">重新加载</button></div></section>`;
});
