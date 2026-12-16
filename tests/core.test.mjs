import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeText, normalizeQuestion, questionId, gradeQuestion, shuffle, answerChapter, createChapterRun, normalizeBank } from '../core.js';

test('normalization handles width, whitespace and case', () => assert.equal(normalizeText(' Ａ  B。 '), 'a b'));
test('question IDs ignore answer and explanation changes', () => {
  const a = normalizeQuestion({ type: 'single', stem: '题干', options: [{ key: 'A', text: '甲' }], answer: ['A'] });
  const b = normalizeQuestion({ type: 'single', stem: '题干', options: [{ key: 'A', text: '甲' }], answer: ['B'], explanation: '变化' });
  assert.equal(questionId(a), questionId(b));
});
test('choice grading requires exact set; order is irrelevant', () => {
  const q = { type: 'multiple', answer: ['A', 'C'] };
  assert.equal(gradeQuestion(q, ['C', 'A']).correct, true);
  assert.equal(gradeQuestion(q, ['A']).correct, false);
  assert.equal(gradeQuestion(q, ['A', 'B', 'C']).correct, false);
});
test('missing answer and essay require self rating', () => {
  assert.equal(gradeQuestion({ type: 'single', answerMissing: true }, ['A']).needsSelfRating, true);
  assert.equal(gradeQuestion({ type: 'essay' }, '').needsSelfRating, true);
});
test('fill answers normalize width and allow variants', () => {
  assert.equal(gradeQuestion({ type: 'fill', answer: [['北京', 'Beijing']] }, [' ＢＥＩＪＩＮＧ ']).correct, true);
  assert.equal(gradeQuestion({ type: 'fill', answer: ['你好'] }, ['']).correct, false);
  assert.equal(gradeQuestion({ type: 'fill', answer: ['1984'] }, ['1984']).correct, true);
  assert.equal(gradeQuestion({ type: 'fill', answer: ['1984'] }, ['1、1984']).correct, true);
});
test('shuffle returns each input once', () => assert.deepEqual(shuffle([1,2,3], () => 0), [2,3,1]));
test('chapter retries wrong answers and tracks hp, combo and stars', () => {
  const a = { id: 'a' }, b = { id: 'b' }, run = createChapterRun([a, b]);
  answerChapter(run, a, false); assert.equal(run.hp, 2); assert.equal(run.queue.at(-1), a);
  answerChapter(run, b, true); assert.equal(run.combo, 1);
  const result = answerChapter(run, a, true); assert.equal(result.outcome, 'cleared'); assert.equal(result.stars, 2);
});
test('bank validates schema and deduplicates repeated questions', () => {
  const q = { type: 'single', stem: 'x', options: [], answer: [] };
  assert.equal(normalizeBank({ schema: 'stxp-bank/v1', questions: [q,q] }).questions.length, 1);
  assert.throws(() => normalizeBank({ schema: 'other', questions: [q] }));
});
