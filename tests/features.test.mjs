import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeQuestion, normalizeBank, normalizeBatch, shuffledOptions, gradeQuestion, shuffle, splitEssayQuestions } from '../core.js';
import { normalizeSecrets } from '../store.js';

test('legacy matching questions imported as single with multiple answer letters become multiple choice', () => {
  const raw = {
    type: 'single', rawType: '匹配题', stem: 'Match the terms.',
    options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }, { key: 'C', text: 'c' }],
    answer: ['A', 'B', 'C'], explanation: ''
  };
  const q = normalizeQuestion(raw, 0);
  assert.equal(q.type, 'multiple');
  // 判分按多选全集：少选、多选都错
  assert.equal(gradeQuestion(q, ['A', 'B', 'C']).correct, true);
  assert.equal(gradeQuestion(q, ['A', 'B']).correct, false);
  assert.equal(gradeQuestion(q, ['A', 'B', 'C', 'D']).correct, false);

  // 正常单选、判断题不受影响
  assert.equal(normalizeQuestion({ type: 'single', stem: 'x', options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }], answer: ['A'] }).type, 'single');
  assert.equal(normalizeQuestion({ type: 'judge', stem: 'x', options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }], answer: ['A'] }).type, 'judge');

  // 新版提取器直接输出 multiple + matching 标记，规范化后保留
  const flagged = normalizeQuestion({ type: 'multiple', matching: true, stem: 'Match.', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], answer: ['A', 'B'] }, 0);
  assert.equal(flagged.type, 'multiple');
  assert.equal(flagged.matching, true);
  assert.equal('matching' in normalizeQuestion({ type: 'single', stem: 'y', options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }], answer: ['A'] }, 0), false);
});

test('shuffledOptions permutes display order only; keys, answers and grading stay intact', () => {
  const q = normalizeQuestion({
    type: 'multiple', stem: 'Pick letters.',
    options: [{ key: 'A', text: 'alpha' }, { key: 'B', text: 'beta' }, { key: 'C', text: 'gamma' }, { key: 'D', text: 'delta' }],
    answer: ['A', 'C'], explanation: ''
  }, 0);
  const beforeOrder = q.options.map(o => o.key);
  // 用确定性随机数模拟打乱
  let seed = 7;
  const random = () => { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
  const shuffled = shuffledOptions(q, random);
  assert.deepEqual(q.options.map(o => o.key), beforeOrder, 'original object must not be mutated');
  assert.deepEqual([...shuffled.options.map(o => o.key)].sort(), [...beforeOrder].sort(), 'every option appears exactly once');
  assert.notDeepEqual(shuffled.options.map(o => o.key), beforeOrder, 'order should actually change for this seed');
  assert.deepEqual(shuffled.answer, ['A', 'C']);
  const optionText = Object.fromEntries(shuffled.options.map(o => [o.key, o.text]));
  assert.equal(optionText[shuffled.answer[0]], 'alpha');
  assert.equal(optionText[shuffled.answer[1]], 'gamma');
  assert.equal(gradeQuestion(shuffled, ['C', 'A']).correct, true);
  assert.equal(gradeQuestion(shuffled, ['A']).correct, false);

  // 判断题、填空题、主观题、少于 3 个选项的题不打乱
  const judge = normalizeQuestion({ type: 'judge', stem: 'j', options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }], answer: ['A'] }, 0);
  assert.equal(shuffledOptions(judge), judge);
  const fill = normalizeQuestion({ type: 'fill', stem: 'f', options: [], answer: [['x']] }, 0);
  assert.equal(shuffledOptions(fill), fill);
  const pair = normalizeQuestion({ type: 'single', stem: 's', options: [{ key: 'A', text: '1' }, { key: 'B', text: '2' }], answer: ['A'] }, 0);
  assert.equal(shuffledOptions(pair), pair);
  // shuffle 不修改输入
  const items = [1, 2, 3, 4, 5];
  const out = shuffle(items, random);
  assert.deepEqual(items, [1, 2, 3, 4, 5]);
  assert.deepEqual([...out].sort(), [1, 2, 3, 4, 5]);
});

test('AI secrets: normalizeSecrets returns flat ai object and recovers previously nested shape', () => {
  // 正常形状
  const normal = normalizeSecrets({ ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: 'sk-test' } });
  assert.equal(normal.ai.apiKey, 'sk-test');
  assert.equal(normal.ai.ai, undefined);
  // 旧版本误套娃保存的 { ai: { ai: {...} } } 也能读回 Key
  const nested = normalizeSecrets({ ai: { ai: { endpoint: 'https://api.deepseek.com/chat/completions', model: 'deepseek-chat', apiKey: 'sk-old' } } });
  assert.equal(nested.ai.apiKey, 'sk-old');
  assert.equal(nested.ai.model, 'deepseek-chat');
  assert.equal(nested.ai.ai, undefined);
  // 空值回退默认接口与模型
  assert.equal(normalizeSecrets(undefined).ai.endpoint, 'https://api.deepseek.com/chat/completions');
  assert.equal(normalizeSecrets({}).ai.apiKey, '');
});

test('essay (composition / short answer) questions are split out on import', () => {
  const bank = normalizeBank({
    schema: 'stxp-bank/v1', course: 'C', chapter: 'Ch', warnings: [],
    questions: [
      { type: 'single', stem: 'Pick one', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], answer: ['A'] },
      { type: 'essay', rawType: '作文题', stem: 'Write an essay about your hometown.', options: [], answer: [] },
      { type: 'fill', stem: '2 + 2 = ___', answer: [['4']] }
    ]
  });
  const { kept, skipped } = splitEssayQuestions(bank.questions);
  assert.deepEqual(kept.map(q => q.type), ['single', 'fill']);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].stem, /Write an essay/);
});

test('batch bundle normalization validates schema and normalizes every chapter', () => {
  const batch = normalizeBatch({
    schema: 'stxp-batch/v1', course: 'Batch Course',
    banks: [
      { schema: 'stxp-bank/v1', course: 'Batch Course', chapter: '1.1 One', questions: [{ type: 'single', stem: 'Q1?', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }], answer: ['A'] }] },
      { schema: 'stxp-bank/v1', course: 'Batch Course', chapter: '1.2 Two', questions: [{ type: 'judge', stem: 'Q2.', options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }], answer: ['B'] }] }
    ]
  });
  assert.equal(batch.banks.length, 2);
  assert.deepEqual(batch.banks.map(b => b.chapter), ['1.1 One', '1.2 Two']);
  assert.equal(batch.banks[0].questions[0].id.startsWith('q_'), true);
  assert.throws(() => normalizeBatch({ schema: 'stxp-batch/v1', banks: [] }), /没有章节/);
  assert.throws(() => normalizeBatch({ schema: 'other', banks: [] }), /格式不正确/);
});
