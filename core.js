export const SCHEMA = 'stxp-bank/v1';
export const TYPES = new Set(['single', 'multiple', 'judge', 'fill', 'essay']);

export function normalizeText(value = '') {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
    .replace(/[。．.，,；;：:]$/u, '').toLocaleLowerCase();
}

function hashText(value) {
  let h = 2166136261;
  for (const ch of value) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export function questionFingerprint(q) {
  return `${q.type}|${normalizeText(q.stem)}|${(q.options || []).map(o => `${o.key}:${normalizeText(o.text)}`).join('|')}`;
}

export function questionId(q) { return `q_${hashText(questionFingerprint(q))}`; }

// 跨设备稳定 ID：同名课程/章节在不同设备上独立导入后得到相同 ID，同步时自然合并。
export function courseIdFor(name) { return `c_${hashText(normalizeText(name))}`; }
export function chapterIdFor(name) { return `ch_${hashText(normalizeText(name))}`; }

export function normalizeQuestion(input, index = 0) {
  if (!input || typeof input !== 'object') throw new Error(`第 ${index + 1} 题格式无效`);
  let type = TYPES.has(input.type) ? input.type : 'essay';
  const stem = String(input.stem ?? '').trim();
  if (!stem) throw new Error(`第 ${index + 1} 题缺少题干`);
  const options = Array.isArray(input.options) ? input.options.map((o, i) => ({
    key: String(o?.key ?? String.fromCharCode(65 + i)).trim().toUpperCase(),
    text: String(o?.text ?? '').trim(),
    ...(o?.html ? { html: String(o.html) } : {})
  })) : [];
  let answer = Array.isArray(input.answer) ? structuredClone(input.answer) : [];
  if (['single', 'multiple', 'judge'].includes(type)) answer = [...new Set(answer.map(x => String(x).trim().toUpperCase()))].sort();
  // 兼容旧导出：部分“匹配题 / 配伍题”被旧版提取器当成单选题，若标准答案包含多个选项字母则按多选处理
  if (type === 'single' && answer.length > 1) type = 'multiple';
  const q = {
    id: questionId({ type, stem, options }), type,
    rawType: String(input.rawType ?? type), stem,
    ...(input.matching ? { matching: true } : {}),
    ...(input.stemHtml ? { stemHtml: String(input.stemHtml) } : {}),
    options, answer, answerText: String(input.answerText ?? ''),
    answerMissing: Boolean(input.answerMissing), answerInferred: Boolean(input.answerInferred),
    explanation: String(input.explanation ?? ''),
    translation: input.translation && typeof input.translation === 'object' ? {
      stem: String(input.translation.stem ?? ''),
      options: input.translation.options && typeof input.translation.options === 'object' ? Object.fromEntries(Object.entries(input.translation.options).map(([k,v]) => [String(k),String(v)])) : {},
      updatedAt: Number(input.translation.updatedAt) || 0
    } : null,
    ...(input.explanationHtml ? { explanationHtml: String(input.explanationHtml) } : {}),
    referenceAnswer: String(input.referenceAnswer ?? ''),
    images: Array.isArray(input.images) ? input.images.map(String) : []
  };
  return q;
}

export function normalizeBank(input) {
  if (!input || input.schema !== SCHEMA) {
    const found = input && typeof input.schema === 'string' ? input.schema : String(input?.schema ?? '无');
    throw new Error(`题库格式不正确：文件里是「${found}」，需要 ${SCHEMA}${found === BATCH_SCHEMA ? '（整门课合集请刷新页面后再导入）' : ''}`);
  }
  if (!Array.isArray(input.questions) || input.questions.length > 5000) throw new Error('题目列表无效或超过 5000 题');
  const seen = new Set(), questions = [];
  for (const [i, raw] of input.questions.entries()) {
    const q = normalizeQuestion(raw, i);
    if (seen.has(q.id)) continue;
    seen.add(q.id); questions.push(q);
  }
  if (!questions.length) throw new Error('题库没有可导入的题目');
  return { schema: SCHEMA, exportedAt: String(input.exportedAt ?? new Date().toISOString()),
    source: input.source && typeof input.source === 'object' ? input.source : {},
    course: String(input.course ?? '未命名课程').trim() || '未命名课程',
    chapter: String(input.chapter ?? '未命名章节').trim() || '未命名章节',
    questions, warnings: Array.isArray(input.warnings) ? input.warnings.map(String) : [] };
}

export const BATCH_SCHEMA = 'stxp-batch/v1';

// 整门课程的多章题库合集：一键导入时按章拆开，与逐个文件导入等价。
export function normalizeBatch(input) {
  if (!input || input.schema !== BATCH_SCHEMA) throw new Error(`题库合集格式不正确，需为 ${BATCH_SCHEMA}`);
  if (!Array.isArray(input.banks) || !input.banks.length) throw new Error('题库合集里没有章节');
  if (input.banks.length > 300) throw new Error('题库合集章节太多（最多 300 章），请分批导入');
  const banks = input.banks.map(bank => normalizeBank(bank));
  return {
    schema: BATCH_SCHEMA,
    exportedAt: String(input.exportedAt ?? ''),
    course: String(input.course ?? banks[0].course ?? '').trim(),
    source: input.source && typeof input.source === 'object' ? input.source : {},
    banks
  };
}

// 作文 / 简答等主观题（essay）：网站导入时默认不收录，避免无法自动判分的题目混进闯关、随机练习和考试。
export function splitEssayQuestions(questions = []) {
  const kept = [], skipped = [];
  for (const q of questions) (q?.type === 'essay' ? skipped : kept).push(q);
  return { kept, skipped };
}

export function normalizeAnswerValue(value) {
  return normalizeText(value).replace(/^\d+\s*[、)）]\s*/u, '').replace(/^\d+\.\s+(?=\D)/u, '').replace(/[。．.，,；;：:]$/u, '');
}

export function gradeQuestion(q, response) {
  if (q.type === 'essay' || q.answerMissing) return { needsSelfRating: true, correct: null };
  if (['single', 'multiple', 'judge'].includes(q.type)) {
    const got = [...new Set((Array.isArray(response) ? response : response == null ? [] : [response]).map(String))].sort();
    const expected = [...new Set((q.answer || []).map(String))].sort();
    return { needsSelfRating: false, correct: got.length === expected.length && got.every((x, i) => x === expected[i]) };
  }
  const answers = Array.isArray(q.answer) ? q.answer : [];
  const values = Array.isArray(response) ? response : [response ?? ''];
  const correct = answers.length === values.length && answers.every((accepted, i) => {
    const choices = Array.isArray(accepted) ? accepted : [accepted];
    const got = normalizeAnswerValue(values[i]);
    return got !== '' && choices.some(item => normalizeAnswerValue(item) === got);
  });
  return { needsSelfRating: false, correct };
}

export function shuffle(items, random = Math.random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

export function sampleQuestions(items, count, random = Math.random) {
  return shuffle(items, random).slice(0, Math.max(0, Math.min(items.length, Number(count) || 0)));
}

// 打乱选项显示顺序：只调换选项数组顺序，选项原始字母（key）保持不变，
// 因此标准答案、译文映射都无需改写，判分逻辑不受影响。判断题与少于 3 个选项的题不打乱。
export function shuffledOptions(question, random = Math.random) {
  if (!question || !['single', 'multiple'].includes(question.type)) return question;
  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length < 3) return question;
  return { ...question, options: shuffle(options, random) };
}

export function createChapterRun(questions) {
  return { queue: [...questions], cursor: 0, hp: 3, combo: 0, score: 0, bestCombo: 0, clearedIds: new Set(), wrongIds: new Set(), finished: false };
}

export function answerChapter(run, question, correct) {
  if (run.finished) return { ...run, outcome: 'finished' };
  if (correct) {
    run.combo += 1; run.bestCombo = Math.max(run.bestCombo, run.combo);
    run.score += 100 + 20 * Math.min(run.combo, 5); run.clearedIds.add(question.id);
  } else {
    run.hp -= 1; run.combo = 0; run.wrongIds.add(question.id);
    if (run.hp > 0) run.queue.push(question);
  }
  run.cursor += 1;
  if (run.hp <= 0) { run.finished = true; run.outcome = 'failed'; }
  else if ([...new Set(run.queue.map(q => q.id))].every(id => run.clearedIds.has(id))) { run.finished = true; run.outcome = 'cleared'; }
  else if (run.cursor >= run.queue.length) { run.finished = true; run.outcome = 'cleared'; }
  return { ...run, outcome: run.outcome ?? 'continue', stars: run.outcome === 'cleared' ? run.hp : 0 };
}

export function sanitizeHtml(html) {
  if (typeof document === 'undefined') return String(html ?? '').replace(/<\/?(?:script|style|iframe|object|embed)[^>]*>/gi, '');
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  doc.querySelectorAll('script,style,iframe,object,embed,form,input,button,svg').forEach(n => n.remove());
  for (const el of doc.body.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name) || (['href', 'src'].includes(attr.name) && /^\s*javascript:/i.test(attr.value)) || !['href', 'src', 'alt', 'title', 'class'].includes(attr.name)) el.removeAttribute(attr.name);
    }
  }
  return doc.body.innerHTML;
}
