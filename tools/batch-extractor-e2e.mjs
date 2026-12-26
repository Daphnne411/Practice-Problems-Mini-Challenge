// 批量提取油猴脚本的离线夹具测试（可选工具，不参与站点运行）。
// 用法：node tools/batch-extractor-e2e.mjs
// 做的事情：起一个本地假学习通站点（课程目录页 + 章节卡片页 + 测验接口），
// 用无头 Edge/Chrome 打开目录页，注入批量脚本并以桩函数替代 GM_* API，
// 点「开始批量提取」，检查自动下载的 stxp-batch/v1 JSON 合集内容是否正确。
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'extractor', 'chaoxing-batch-extractor.user.js');
const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
];
const BROWSER = process.env.BROWSER_PATH || BROWSERS.find(p => fs.existsSync(p));
if (!BROWSER) { console.error('找不到 Edge / Chrome，可用 BROWSER_PATH 指定。'); process.exit(2); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = v => String(v).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

// ---------------------------------------------------------------------------
// 夹具 HTML
// ---------------------------------------------------------------------------
const TOC = [
  { kid: '1001', title: '第一章 绪论' },
  { kid: '1002', title: '第二章 只有视频' },
  { kid: '1003', title: '第三章 没有权限' },
  { kid: '1004', title: '第四章 判断与缺答案' }
];

function coursePage() {
  const items = TOC.map(s => `<div class="posCatalog_select" id="cur${s.kid}"><a href="javascript:void(0)" onclick="getTeacherAjax('100','200','${s.kid}')"><span class="posCatalog_name" title="${esc(s.title)}">${esc(s.title)}</span></a></div>`).join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><title>章节学习 - 测试课程</title></head><body>
<div class="prev_title">测试课程</div>
<input type="hidden" id="courseid" value="100"><input type="hidden" id="clazzid" value="200">
<div class="posCatalog">${items}</div></body></html>`;
}

function cardsPage(kid) {
  if (kid === '1001') {
    return `<!doctype html><html><head><title>章节测验</title></head><body>
<script>var AttachmentSetting = {"defaults":{"ktoken":"KT","cpi":"CPI","clazzId":"200","courseid":"100"},"attachments":[{"jobid":"work-9001","enc":"ENC1","title":"第一章 章节测验","property":{"workid":"9001","workId":"9001","title":"第一章 章节测验"}}]};</script>
<iframe data='{"workid":"9001","title":"第一章 章节测验","objectid":"9001"}'></iframe></body></html>`;
  }
  if (kid === '1002') {
    return `<!doctype html><html><head><title>视频</title></head><body>
<script>var AttachmentSetting = {"defaults":{"ktoken":"KT","cpi":"CPI","clazzId":"200","courseid":"100"},"attachments":[]};</script>
<div class="video">只有视频，没有测验</div></body></html>`;
  }
  if (kid === '1003') {
    return `<!doctype html><html><head><title>章节测验</title></head><body>
<script>var AttachmentSetting = {"defaults":{"ktoken":"KT","cpi":"CPI","clazzId":"200","courseid":"100"},"attachments":[{"jobid":"work-9002","enc":"ENC2","title":"第三章 章节测验","property":{"workid":"9002","title":"第三章 章节测验"}}]};</script>
<iframe data='{"workid":"9002","title":"第三章 章节测验"}'></iframe></body></html>`;
  }
  return `<!doctype html><html><head><title>章节测验</title></head><body>
<script>var AttachmentSetting = {"defaults":{"ktoken":"KT","cpi":"CPI","clazzId":"200","courseid":"100"},"attachments":[{"jobid":"work-9003","enc":"ENC3","title":"第四章 章节测验","property":{"workid":"9003","title":"第四章 章节测验"}}]};</script>
<iframe data='{"workid":"9003","title":"第四章 章节测验"}'></iframe></body></html>`;
}

function option(key, text) {
  return `<li><span class="num_option" data="${key}">${key}.</span>${esc(text)}</li>`;
}
function question(typeName, stem, options, correct, analysis, mine) {
  return `<div class="questionLi TiMu" typeName="${typeName}">
  <div class="Zy_TItle"><div class="mark_name">${esc(stem)}</div></div>
  <ul class="Zy_ulTop">${options.map(o => option(o[0], o[1])).join('')}</ul>
  <div class="mark_answer"><div class="mark_key">${correct ? `<span class="colorGreen">正确答案：${esc(correct)}</span>` : ''}${mine ? `<span class="colorDeep">我的答案：${esc(mine)}</span>` : ''}</div>${analysis ? `<div class="mark_analysis">${esc(analysis)}</div>` : ''}</div>
</div>`;
}
const wrapWork = (title, inner) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title></head><body><div class="workWrap">${inner}</div></body></html>`;

function workPage(wid) {
  if (wid === '9001') {
    return wrapWork('第一章 章节测验', [
      question('单选题', '以下哪个选项是正确的？', [['A', '甲选项'], ['B', '乙选项'], ['C', '丙选项']], 'A', '甲是正确项'),
      question('多选题', '以下哪些是正确项？', [['A', '甲选项'], ['B', '乙选项'], ['C', '丙选项']], 'A、C', '甲和丙都对'),
      `<div class="questionLi TiMu" typeName="简答题"><div class="Zy_TItle"><div class="mark_name">请简述你的理解。</div></div><textarea></textarea></div>`
    ].join('\n'));
  }
  if (wid === '9002') {
    return '<html><head><title>提示</title></head><body><div class="err">没有权限访问该页面 [3004]</div></body></html>';
  }
  return wrapWork('第四章 章节测验', [
    question('判断题', '学习通可以导出整章题目。', [['A', '对'], ['B', '错']], '对', '脚本只读页面'),
    question('单选题', '这道题没有给出标准答案。', [['A', '甲选项'], ['B', '乙选项']], '', '', 'B')
  ].join('\n'));
}

// ---------------------------------------------------------------------------
// 本地假学习通
// ---------------------------------------------------------------------------
function startFixture() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const send = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(body); };
    if (url.pathname === '/course.html') return send(coursePage());
    if (url.pathname === '/mooc-ans/knowledge/cards') {
      const kid = url.searchParams.get('knowledgeid');
      if (url.searchParams.get('num') !== '0') return send('');
      return send(cardsPage(kid));
    }
    if (url.pathname === '/mooc-ans/api/work') return send(workPage(url.searchParams.get('workId')));
    return send('not found', 404);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

// ---------------------------------------------------------------------------
// 极简 CDP
// ---------------------------------------------------------------------------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (!msg.id) return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code ?? ''})`)); else p.resolve(msg.result);
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify(payload)); });
  }
}

let passed = 0;
function step(name) { passed += 1; console.log(`  ✓ ${String(passed).padStart(2, '0')} ${name}`); }

async function main() {
  const fixture = await startFixture();
  const downloads = await fsp.mkdtemp(path.join(os.tmpdir(), 'stxp-batch-dl-'));
  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'stxp-batch-profile-'));
  const debugPort = 9400 + Math.floor(Math.random() * 400);
  const browserProc = spawn(BROWSER, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--mute-audio', '--hide-scrollbars',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--window-size=1180,900', 'about:blank'
  ], { stdio: 'ignore' });

  let wsUrl = '';
  for (let i = 0; i < 100 && !wsUrl; i += 1) {
    try { wsUrl = (await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json()).webSocketDebuggerUrl; } catch { await sleep(150); }
  }
  if (!wsUrl) throw new Error('浏览器调试端口未就绪');
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  const cdp = new CDP(ws);

  try {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
    const { targetId } = await cdp.send('Target.createTarget', { url: `${fixture.url}/course.html?courseid=100&clazzid=200&cpi=CPI` });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.navigate', { url: `${fixture.url}/course.html?courseid=100&clazzid=200&cpi=CPI` }, sessionId);
    await sleep(400);

    const evalJs = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
      if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  expr: ${String(expression).slice(0, 200)}`);
      return r.result?.value;
    };
    const waitFor = async (expr, label, timeout = 20000) => {
      const start = Date.now();
      for (;;) {
        let ok = false;
        try { ok = await evalJs(`Boolean(${expr})`); } catch { ok = false; }
        if (ok) return;
        if (Date.now() - start > timeout) throw new Error(`waitFor timeout: ${label}`);
        await sleep(100);
      }
    };

    // 注入 GM_* 桩：同源 fetch 代替跨域请求，记录剪贴板
    await evalJs(`(() => {
      window.__clip = '';
      window.GM_xmlhttpRequest = (opts) => {
        fetch(opts.url, { credentials: 'include' }).then(r => r.text().then(text => {
          if (opts.onload) opts.onload({ status: r.status, responseText: text });
        })).catch(() => { if (opts.onerror) opts.onerror(); });
      };
      window.GM_addStyle = (css) => { const s = document.createElement('style'); s.textContent = css; document.head.append(s); };
      window.GM_setClipboard = (t) => { window.__clip = String(t); };
      return true;
    })()`);

    const source = await fsp.readFile(SCRIPT, 'utf8');
    await evalJs(source);
    await waitFor(`document.querySelector('#stxp-batch-launch')`, '批量导出按钮出现');
    step('目录页注入后出现「批量导出题库（4 节）」按钮');

    await evalJs(`document.querySelector('#stxp-batch-launch').click(); true`);
    await waitFor(`!document.querySelector('#stxp-batch-panel').hidden`, '面板打开');
    const countText = await evalJs(`document.querySelector('#stxp-batch-count').textContent`);
    assert.match(countText, /已选 4 \/ 4 节/);
    step('面板打开，4 个小节默认全选');

    // 桩里把 9002 之外都放行；点击开始，等全部跑完
    await evalJs(`document.querySelector('#stxp-batch-start').click(); true`);
    await waitFor(`/完成：|没有提取到题目|出错：/.test(document.querySelector('#stxp-batch-progress').textContent)`, '批量提取结束', 30000);

    const progress = await evalJs(`document.querySelector('#stxp-batch-progress').textContent`);
    const log = await evalJs(`document.querySelector('#stxp-batch-log').textContent`);
    assert.match(progress, /完成：2 节，共 4 题；1 个测验读取失败/, `progress=${progress}\nlog=\n${log}`);
    assert.match(log, /本节没有章节测验，跳过/);
    assert.match(log, /没有权限读取该测验/);
    step('提取完成：无测验的节跳过、无权限的测验记为失败并继续，进度与日志正确');

    // 等自动下载的 JSON 合集
    let file = '';
    for (let i = 0; i < 80 && !file; i += 1) {
      const names = (await fsp.readdir(downloads)).filter(n => n.endsWith('.json'));
      if (names.length) file = path.join(downloads, names[0]);
      else await sleep(150);
    }
    assert.ok(file, `未找到下载的 JSON，目录内容：${(await fsp.readdir(downloads)).join(', ')}`);
    assert.match(path.basename(file), /^刷题通关-测试课程-整章题库\.json$/);
    const batch = JSON.parse(await fsp.readFile(file, 'utf8'));
    assert.equal(batch.schema, 'stxp-batch/v1');
    assert.equal(batch.course, '测试课程');
    assert.equal(batch.banks.length, 2);
    step('结束后自动下载「刷题通关-测试课程-整章题库.json」合集');

    const [b1, b2] = batch.banks;
    assert.equal(b1.chapter, '第一章 绪论');
    assert.deepEqual(b1.questions.map(q => q.type), ['single', 'multiple']);
    assert.deepEqual(b1.questions[0].answer, ['A']);
    assert.deepEqual(b1.questions[0].options.map(o => o.key + o.text), ['A甲选项', 'B乙选项', 'C丙选项']);
    assert.equal(b1.questions[0].explanation, '甲是正确项');
    assert.deepEqual(b1.questions[1].answer, ['A', 'C']);
    assert.equal(b1.questions[1].type, 'multiple');
    assert.equal(b1.questions[1].explanation, '甲和丙都对');
    assert.equal(b1.warnings.length, 0);
    step('第一章：单选/多选提取正确，答案、选项、解析齐全，作文题被跳过');

    assert.equal(b2.chapter, '第四章 判断与缺答案');
    assert.deepEqual(b2.questions.map(q => q.type), ['judge', 'single']);
    assert.deepEqual(b2.questions[0].answer, ['A']);
    assert.equal(b2.questions[0].explanations ?? b2.questions[0].explanation, '脚本只读页面');
    assert.deepEqual(b2.questions[1].answer, []);
    assert.equal(b2.questions[1].answerMissing, true);
    assert.equal(b2.warnings.length, 1);
    assert.match(b2.warnings[0], /第 2 题/);
    step('第四章：判断题映射为 A/B，缺答案的题标记 answerMissing 并写入 warnings');

    // 诊断复制
    await evalJs(`document.querySelector('#stxp-batch-copy-diag').click(); true`);
    const diag = JSON.parse(await evalJs(`window.__clip`));
    assert.equal(diag.失败.length, 1);
    assert.match(diag.失败[0].section, /第三章/);
    step('「复制诊断」输出失败小节与日志，便于排查');

    console.log(`\n全部通过：${passed} 项检查。`);
  } finally {
    try { browserProc.kill(); } catch { /* 忽略 */ }
    fixture.server.close();
    await sleep(200);
    for (const dir of [downloads, profile]) { try { await fsp.rm(dir, { recursive: true, force: true }); } catch { /* 忽略 */ } }
  }
}

main().catch(err => { console.error('\n失败：', err); process.exit(1); });
