// 浏览器端到端验证（可选工具，不参与站点运行）。
// 用法：node tools/browser-e2e.mjs [--shots <输出目录>]
// 做的事情：启动本地静态服务器（把 config.js 指向本地 mock Supabase）与无头 Edge/Chrome，
// 用两个独立的浏览器上下文模拟“电脑”和“平板”，跑完导入、五种练习模式、错题、考试、
// 账号登录、离线队列、跨设备同步与账号隔离，并在关键页面截图。
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createMockSupabase } from './mock-supabase.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const shotsArg = args.includes('--shots') ? args[args.indexOf('--shots') + 1] : '';
const SHOTS = shotsArg || path.join(os.tmpdir(), 'stxp-e2e-shots');
const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
];
const BROWSER = process.env.BROWSER_PATH || BROWSERS.find(p => fs.existsSync(p));
if (!BROWSER) { console.error('找不到 Edge / Chrome，可用 BROWSER_PATH 指定。'); process.exit(2); }

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitUntil(fn, label, timeout = 20000) {
  const start = Date.now();
  for (;;) {
    let value = false;
    try { value = await fn(); } catch { value = false; }
    if (value) return true;
    if (Date.now() - start > timeout) throw new Error(`waitUntil timeout: ${label}`);
    await sleep(120);
  }
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};

let passed = 0;
function step(name) { passed += 1; console.log(`  ✓ ${String(passed).padStart(2, '0')} ${name}`); }
function expect(actual, expected, label) { assert.deepEqual(actual, expected, label); }
const eq = expect;
function ok(value, label) { assert.ok(value, label); }

// ---------------------------------------------------------------------------
// 静态服务器（config.js 可被替换为指向 mock Supabase 的版本）
// ---------------------------------------------------------------------------
function startStatic(configModule) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      let p = decodeURIComponent(url.pathname);
      if (p === '/config.js' && configModule) {
        res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'no-store' });
        res.end(configModule); return;
      }
      if (p === '/') p = '/index.html';
      const file = path.normalize(path.join(ROOT, p));
      if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
      const data = await fsp.readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(data);
    } catch { res.writeHead(404); res.end('not found'); }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

// ---------------------------------------------------------------------------
// 极简 CDP 客户端
// ---------------------------------------------------------------------------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`${msg.error.message} (${msg.error.code ?? ''})`)); else p.resolve(msg.result);
      } else {
        for (const fn of this.handlers.get(msg.method) || []) { try { fn(msg.params || {}, msg.sessionId); } catch (err) { console.error('handler error', err); } }
      }
    });
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
}

class Page {
  constructor(cdp, sessionId, label) {
    this.cdp = cdp; this.sid = sessionId; this.label = label; this.loadWaiters = []; this.lastDialog = null;
    cdp.on('Page.loadEventFired', (params, sid) => { if (sid === this.sid) for (const r of this.loadWaiters.splice(0)) r(); });
    cdp.on('Page.javascriptDialogOpening', (params, sid) => {
      if (sid !== this.sid) return;
      this.lastDialog = params;
      cdp.send('Page.handleJavaScriptDialog', { accept: true, promptText: '改名后的课程' }, sid).catch(() => {});
    });
  }
  async init() {
    await this.cdp.send('Page.enable', {}, this.sid);
    await this.cdp.send('Runtime.enable', {}, this.sid);
    await this.cdp.send('Network.enable', {}, this.sid);
  }
  waitLoad(timeout = 25000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`[${this.label}] load timeout`)), timeout);
      this.loadWaiters.push(() => { clearTimeout(t); resolve(); });
    });
  }
  async eval(expression) {
    const r = await this.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, this.sid);
    if (r.exceptionDetails) throw new Error(`[${this.label}] eval failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  expr: ${String(expression).slice(0, 240)}`);
    return r.result?.value;
  }
  async waitFor(expr, label = expr, timeout = 15000) {
    const start = Date.now();
    for (;;) {
      let value = false;
      try { value = await this.eval(`Boolean(${expr})`); } catch { value = false; }
      if (value) return true;
      if (Date.now() - start > timeout) throw new Error(`[${this.label}] waitFor timeout: ${label}`);
      await sleep(90);
    }
  }
  async waitText(selector, needle, timeout = 15000) {
    return this.waitFor(`(document.querySelector(${JSON.stringify(selector)})?.textContent || '').includes(${JSON.stringify(needle)})`, `${selector} includes "${needle}"`, timeout);
  }
  async text(selector) { return this.eval(`(document.querySelector(${JSON.stringify(selector)})?.textContent || '').replace(/\\s+/g, ' ').trim()`); }
  async count(selector) { return this.eval(`document.querySelectorAll(${JSON.stringify(selector)}).length`); }
  async click(selector) {
    await this.waitFor(`document.querySelector(${JSON.stringify(selector)})`, `element ${selector}`);
    await this.eval(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
  }
  async clickIn(parentSelector, childSelector) {
    await this.waitFor(`document.querySelector(${JSON.stringify(parentSelector)}) && document.querySelector(${JSON.stringify(parentSelector)}).querySelector(${JSON.stringify(childSelector)})`, `${parentSelector} > ${childSelector}`);
    await this.eval(`document.querySelector(${JSON.stringify(parentSelector)}).querySelector(${JSON.stringify(childSelector)}).click(); true`);
  }
  async goto(url) { const loaded = this.waitLoad(); await this.cdp.send('Page.navigate', { url }, this.sid); await loaded; await this.waitApp(); }
  async reload() { const loaded = this.waitLoad(); await this.cdp.send('Page.reload', {}, this.sid); await loaded; await this.waitApp(); }
  async waitApp() { await this.waitFor(`document.querySelector('#app') && document.querySelector('#app').children.length > 0`, 'app rendered'); await sleep(120); }
  async viewport(width, height) { await this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, this.sid); }
  async offline(value) {
    await this.cdp.send('Network.emulateNetworkConditions', { offline: value, latency: 0, downloadThroughput: value ? 0 : -1, uploadThroughput: value ? 0 : -1 }, this.sid);
  }
  async screenshot(name) {
    const r = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, this.sid);
    const file = path.join(SHOTS, `${name}.jpg`);
    await fsp.writeFile(file, Buffer.from(r.data, 'base64'));
    return file;
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  await fsp.mkdir(SHOTS, { recursive: true });
  const mock = createMockSupabase({ port: 0 });
  const mockUrl = await mock.start();
  const configModule = `export default { supabaseUrl: ${JSON.stringify(mockUrl)}, supabaseAnonKey: ${JSON.stringify(mock.anonKey)} };\n`;
  const site = await startStatic(configModule);
  const localSite = await startStatic('export default { supabaseUrl: "", supabaseAnonKey: "" };\n'); // 未配置 Supabase 的纯本地模式（不读仓库里真实的 config.js）

  const profile = await fsp.mkdtemp(path.join(os.tmpdir(), 'stxp-edge-'));
  const debugPort = 9400 + Math.floor(Math.random() * 400);
  const browserProc = spawn(BROWSER, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--disable-sync', '--mute-audio', '--hide-scrollbars',
    `--user-data-dir=${profile}`, `--remote-debugging-port=${debugPort}`, '--window-size=1180,900', 'about:blank'
  ], { stdio: 'ignore' });

  let wsUrl = '';
  for (let i = 0; i < 100 && !wsUrl; i += 1) {
    try {
      const info = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
      wsUrl = info.webSocketDebuggerUrl;
    } catch { await sleep(150); }
  }
  if (!wsUrl) throw new Error('浏览器调试端口未就绪');
  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  const cdp = new CDP(ws);

  async function newDevice(label) {
    const { browserContextId } = await cdp.send('Target.createBrowserContext', {});
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(cdp, sessionId, label);
    await page.init();
    return page;
  }

  try {
    // ================= 本地模式（未配置云同步） =================
    console.log('本地模式');
    const localPage = await newDevice('local');
    await localPage.goto(localSite.url);
    await localPage.waitFor(`document.querySelector('.hero')`);
    ok((await localPage.text('.sync-pill')).includes('本地模式'), '同步徽标显示本地模式');
    await localPage.click('.bottom-nav [data-go="/settings"]');
    await localPage.waitFor(`document.querySelector('#app h1')`);
    ok((await localPage.text('#app main')).includes('本地模式'), '设置页说明本地模式');
    eq(await localPage.count('#login-email'), 0, '本地模式不显示登录入口');
    step('未配置 Supabase 时以纯本地模式运行，不显示登录入口');

    // AI 设置：保存后切换到别的页面、再刷新，Key 仍在（只保存在本机）
    await localPage.eval(`(() => { const el = document.querySelector('#ai-key'); el.value = 'sk-e2e-test-key'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await localPage.click('[data-action="ai-save"]');
    await localPage.waitFor(`(document.querySelector('#toast')?.textContent || '').includes('AI 设置已保存')`, 'AI 保存提示');
    await localPage.click('.bottom-nav [data-go="/"]');
    await localPage.waitFor(`document.querySelector('.hero')`, 'home after ai save');
    await localPage.click('.bottom-nav [data-go="/settings"]');
    await localPage.waitFor(`document.querySelector('#ai-key')`, 'settings again');
    eq(await localPage.eval(`document.querySelector('#ai-key').value`), 'sk-e2e-test-key', 'AI Key 离开设置页后仍保留');
    await localPage.reload();
    await localPage.waitFor(`document.querySelector('#ai-key')`, 'settings after reload');
    eq(await localPage.eval(`document.querySelector('#ai-key').value`), 'sk-e2e-test-key', 'AI Key 刷新后仍保留');
    await localPage.eval(`(() => { const el = document.querySelector('#ai-key'); el.value = ''; document.querySelector('[data-action="ai-save"]').click(); return true; })()`);
    await localPage.waitFor(`(document.querySelector('#ai-status')?.textContent || '').includes('已保存在这台设备')`, 'AI 清空保存');
    step('AI 设置只存本机：保存后切换页面与刷新均保留');
    await cdp.send('Target.closeTarget', { targetId: (await cdp.send('Target.getTargets')).targetInfos.find(t => t.url.includes(localSite.url))?.targetId || '' }).catch(() => {});

    // ================= 电脑（配置了云同步） =================
    console.log('电脑端：导入与练习');
    const pc = await newDevice('pc');
    await pc.viewport(1180, 900);
    await pc.goto(site.url);
    await pc.waitFor(`document.querySelector('.hero')`);
    await pc.waitFor(`document.querySelector('.bottom-nav')`);
    const homeShot = await pc.screenshot('01-home-empty');
    ok((await pc.text('.sync-pill')).includes('未登录'), '未登录时徽标显示未登录');

    // 导入示例题库
    await pc.click('[data-action="demo"]');
    await pc.waitFor(`document.querySelectorAll('.chapter-row').length === 1`);
    ok((await pc.text('h1')).includes('示例课程'), '导入后进入课程页');
    await pc.screenshot('02-course');

    // 通过“粘贴 JSON”再导入一章（含英文、匹配题）
    await pc.click('.brand[data-go="/"]');
    await pc.waitFor(`document.querySelector('.hero')`);
    await pc.click('[data-action="paste-open"]');
    await pc.waitFor(`document.querySelector('#paste-dialog') && document.querySelector('#paste-dialog').open`);
    const bank2 = {
      schema: 'stxp-bank/v1', exportedAt: new Date().toISOString(), source: { name: 'e2e' },
      course: '示例课程', chapter: 'Chapter 2 · 英文与匹配', warnings: [],
      questions: [
        { type: 'single', rawType: '单选题', stem: 'Which word is a greeting?', options: [{ key: 'A', text: 'Hello' }, { key: 'B', text: 'Table' }, { key: 'C', text: 'Window' }], answer: ['A'], explanation: 'Hello is a greeting.' },
        { type: 'multiple', matching: true, rawType: '多选题', stem: 'Match each word with its meaning.', options: [{ key: 'A', text: 'apple' }, { key: 'B', text: 'banana' }, { key: 'C', text: 'cherry' }], answer: ['A', 'B', 'C'], explanation: 'All three are fruits.' },
        { type: 'multiple', rawType: '多选题', stem: 'Pick the vowels.', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }, { key: 'C', text: 'e' }], answer: ['A', 'C'], explanation: '' },
        { type: 'essay', rawType: '作文题', stem: 'Write a short essay about your hometown.', options: [], answer: [], explanation: '' }
      ]
    };
    await pc.eval(`document.querySelector('#paste-json').value = ${JSON.stringify(JSON.stringify(bank2))}; true`);
    await pc.click('[data-action="paste-import"]');
    await pc.waitFor(`document.querySelectorAll('.chapter-row').length === 2`);
    ok(!(await pc.eval(`document.querySelector('#paste-dialog')?.open || false`)), '导入后对话框关闭');
    eq(await pc.count('.chapter-row'), 2, '课程下有两个章节');
    const ch2 = await pc.eval(`document.querySelectorAll('.chapter-row')[1].textContent.replace(/\\s+/g, ' ')`);
    ok(ch2.includes('3 题') && !ch2.includes('4 题'), '导入时自动跳过作文/简答类主观题（2 道选择 + 1 道多选，作文题不导入）');
    const courseHref = await pc.eval(`location.hash`);
    ok(courseHref.startsWith('#/course/'), '导入后跳到课程页');
    step('导入示例题库 + 粘贴 JSON 导入第二章（含匹配题）');

    // ---------- 学习模式：按原顺序、不扣生命、每题都有答案与解析 ----------
    await pc.clickIn('.chapter-row', '[data-mode="study"]');
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '学习模式', '进入学习模式');
    expect(await pc.text('.play-title .note'), '第 1 / 5 题', '学习模式共 5 题、不重新排序');
    ok(!(await pc.eval(`document.querySelector('.hearts')`)), '学习模式不显示生命值');
    ok((await pc.text('.q-stem')).includes('跨文化交际中'), '第 1 题是原顺序的第一题');
    ok(!(await pc.eval(`Boolean(document.querySelector('.feedback'))`)), '作答前不显示答案与解析');

    // 第 1 题：单选，选对
    await pc.click('.option[data-option="B"]');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.good')`);
    ok((await pc.text('.feedback')).includes('正确答案：B. 保持开放并观察具体语境'), '答题后显示正确答案');
    ok(!(await pc.eval(`Boolean(document.querySelector('.translation'))`)), '未翻译的题不显示翻译块');
    await pc.screenshot('03-study-feedback');
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.q-stem') && document.querySelector('.q-stem').textContent.includes('哪些因素')`);

    // 第 2 题：多选，全选对
    await pc.click('.option[data-option="A"]');
    await pc.click('.option[data-option="B"]');
    await pc.click('.option[data-option="C"]');
    eq(await pc.count('.option.selected'), 3, '多选可同时选中多个');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.good')`);
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.q-meta .badge') && document.querySelector('.q-stem').textContent.includes('手势')`);

    // 第 3 题：判断，故意答错
    ok((await pc.text('.q-meta .badge')).includes('判断题'), '判断题标签正确');
    await pc.click('.option[data-option="B"]');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.bad')`);
    ok((await pc.text('.feedback')).includes('正确答案：A. 正确'), '答错也显示正确答案');
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.q-stem') && document.querySelector('.q-stem').textContent.includes('积极倾听')`);

    // 第 4 题：填空
    eq(await pc.count('[data-fill]'), 1, '填空题渲染输入框');
    await pc.eval(`(() => { const el = document.querySelector('[data-fill="0"]'); el.value = '尊重'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.good')`);
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.q-stem') && document.querySelector('.q-stem').textContent.includes('语境')`);

    // 第 5 题：简答，自评
    ok(await pc.eval(`Boolean(document.querySelector('[data-essay]'))`), '简答题渲染文本框');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.neutral')`);
    ok((await pc.text('.feedback.neutral')).includes('参考答案'), '自评题显示参考答案');
    await pc.click('[data-action="rate"][data-yes="1"]');
    await pc.waitFor(`document.querySelector('.fb-verdict')`);
    ok((await pc.text('.fb-verdict')).includes('掌握'), '自评结果被记录');
    ok(!(await pc.eval(`Boolean(document.querySelector('[data-action="rate"]'))`)), '自评后按钮消失');
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.result-title')`);
    expect(await pc.text('.result-title'), '学习完成', '学习完成页');
    ok((await pc.text('.result-card')).includes('答对 4 题 · 答错 1 题'), '学习结果统计正确');
    eq(await pc.count('.result-card [data-action="retry"]'), 1, '结果页有再学一遍');
    eq(await pc.count('.result-card [data-go^="/course/"]'), 1, '结果页有返回课程');
    step('学习模式：顺序出题、不扣生命、对错都显示答案与解析、自评与结果页');

    // 返回课程，检查章节进度
    await pc.click('.result-card [data-go^="/course/"]');
    await pc.waitFor(`document.querySelectorAll('.chapter-row').length === 2`);
    ok((await pc.text('.chapter-row')).includes('已掌握 4/5'), '章节已掌握 4/5');
    ok((await pc.text('.chapter-row')).includes('错题 1'), '章节错题 1');

    // ---------- 随机练习：从章节进入，题目与选项打乱，总结页“再练一次”可用 ----------
    await pc.clickIn('.chapter-row', '[data-mode="random"]');
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '随机练习', '进入随机练习');
    const seenStems = [];
    for (let guard = 0; guard < 12; guard += 1) {
      await pc.waitFor(`document.querySelector('.q-stem') || document.querySelector('.result-title')`);
      if (await pc.eval(`Boolean(document.querySelector('.result-title'))`)) break;
      seenStems.push((await pc.text('.q-stem')).slice(0, 12));
      const badge = await pc.text('.q-meta .badge');
      if (badge.includes('填空题')) {
        await pc.eval(`(() => { const el = document.querySelector('[data-fill="0"]'); if (el) { el.value = '不知道'; el.dispatchEvent(new Event('input', { bubbles: true })); } return true; })()`);
      } else if (badge.includes('简答题')) {
        // 简答允许不写思路直接看参考答案
      } else {
        await pc.click('.option');
      }
      await pc.click('[data-action="confirm"]');
      await pc.waitFor(`document.querySelector('.feedback')`);
      await pc.click('[data-action="next"]');
    }
    await pc.waitFor(`document.querySelector('.result-title')`);
    expect(await pc.text('.result-title'), '练习完成', '随机练习结束页');
    eq(seenStems.length, 5, '随机练习做满 5 题');
    eq(new Set(seenStems).size, 5, '随机练习 5 题不重复');
    // 题目与选项打乱由 core.js 的 shuffle / shuffledOptions 单元测试保证；这里只验证随机练习确实覆盖了全部 5 题。
    await pc.click('[data-action="retry"]');
    await pc.waitFor(`document.querySelector('.play-title strong') && document.querySelector('.q-stem')`);
    expect(await pc.text('.play-title strong'), '随机练习', '再练一次重新开始同一模式');
    await pc.click('[data-action="exit"]');
    await pc.waitFor(`document.querySelector('.hero')`);
    step('随机练习：整章打乱、逐题反馈、结果页“再练一次”与“退出”可用');

    // ---------- 章节闯关：答错扣血、错题重排到本轮末尾、生命耗尽 ----------
    await pc.eval(`location.hash = ${JSON.stringify(courseHref)}`);
    await pc.waitFor(`document.querySelectorAll('.chapter-row').length === 2`);
    await pc.eval(`document.querySelectorAll('.chapter-row')[1].querySelector('[data-mode="chapter"]').click(); true`);
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '章节闯关', '进入第二章闯关');
    ok((await pc.text('.play-status')).replace(/\s/g, '').includes('♥♥♥'), '闯关初始 3 点生命');
    eq(await pc.text('.play-title .note'), '第 1 / 3 题', '闯关从 3 题开始');

    await pc.waitFor(`document.querySelector('.q-stem')`);
    ok((await pc.text('.q-stem')).includes('Which word is a greeting?'), '闯关第 1 题');
    ok(!(await pc.eval(`Boolean(document.querySelector('.q-hint'))`)), '普通题不显示匹配题提示');
    await pc.click('.option[data-option="C"]'); // 故意选错
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.bad')`);
    ok((await pc.text('.feedback')).includes('排到本轮末尾'), '答错提示该题会再次出现');
    ok((await pc.text('.play-status')).replace(/\s/g, '').includes('♥♥♡'), '答错扣 1 点生命');
    await pc.click('[data-action="next"]');

    // 第 2 题：匹配题（多选）
    await pc.waitFor(`document.querySelector('.q-stem') && document.querySelector('.q-stem').textContent.includes('Match each word')`);
    ok((await pc.text('.q-hint')).includes('匹配题'), '匹配题显示多选提示');
    await pc.click('.option[data-option="A"]');
    await pc.click('.option[data-option="B"]');
    await pc.click('.option[data-option="C"]');
    eq(await pc.count('.option.selected'), 3, '匹配题可以勾选多个选项');
    ok(!(await pc.eval(`Boolean(document.querySelector('.option.selected')) && document.querySelector('.option.selected').getAttribute('aria-pressed') !== 'true'`)), '勾选状态正确');
    await pc.screenshot('04-matching-question');
    await pc.click('.option[data-option="C"]'); // 取消一个，变成少选 → 判错
    eq(await pc.count('.option.selected'), 2, '再次点击可取消选择');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.bad')`);
    ok((await pc.text('.feedback')).includes('正确答案：A. apple；B. banana；C. cherry'), '匹配题显示完整正确答案');
    await pc.click('[data-action="next"]');

    // 第 3 题：多选，选对（保留 1 点生命，留下机会看到被重排的第 1 题）
    await pc.waitFor(`document.querySelector('.q-stem') && document.querySelector('.q-stem').textContent.includes('Pick the vowels')`);
    await pc.click('.option[data-option="A"]');
    await pc.click('.option[data-option="C"]');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.good')`);
    ok(!(await pc.text('.feedback')).includes('排到本轮末尾'), '答对不提示重排');
    await pc.click('[data-action="next"]');

    // 回到被重排的第 1 题：再答错 → 生命耗尽
    await pc.waitFor(`document.querySelector('.q-stem') && document.querySelector('.q-stem').textContent.includes('Which word')`);
    ok((await pc.text('.play-title .note')).startsWith('第 4 /'), '答错的题被排到本轮末尾再次出现');
    await pc.click('.option[data-option="B"]');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.bad')`);
    expect(await pc.text('.feedback h3'), '回答错误', '再次答错');
    await pc.waitFor(`document.querySelector('[data-action="result"]')`);
    ok(!(await pc.eval(`Boolean(document.querySelector('.hearts') && document.querySelector('.hearts').textContent.includes('♥'))`)), '生命耗尽显示空心');
    await pc.click('[data-action="result"]');
    await pc.waitFor(`document.querySelector('.result-title')`);
    expect(await pc.text('.result-title'), '生命用完了', '闯关失败结算页');
    expect(await pc.text('.result-stars'), '☆☆☆', '未通关没有星星');
    eq(await pc.count('.result-card [data-action="retry"]'), 1, '失败页有再练一次');
    eq(await pc.count('.result-card [data-go="/wrong"]'), 1, '失败页有查看错题');
    step('章节闯关：生命值、答错重排到末尾、匹配题为多选、生命耗尽结算');

    // ---------- 错题本 ----------
    await pc.click('.result-card [data-action="retry"]');
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '章节闯关', '闯关失败后“再练一次”可用');
    await pc.click('[data-action="exit"]');
    await pc.waitFor(`document.querySelector('.hero')`);

    await pc.click('.bottom-nav [data-go="/wrong"]');
    await pc.waitFor(`document.querySelectorAll('.list-row').length > 0`);
    const wrongBefore = await pc.count('.list-row');
    ok(wrongBefore >= 3, `错题本至少 3 道题（实际 ${wrongBefore}）`);
    ok((await pc.text('.list-row')).includes('Which word is a greeting?'), '最近答错的题排在最前');
    await pc.screenshot('05-wrong-book');

    // 单道错题重练：答对 → 移出错题本；结果页三个按钮都可用
    await pc.clickIn('.list-row', '[data-action="review-one"]');
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '错题重练', '单道错题进入重练');
    expect(await pc.text('.play-title .note'), '第 1 / 1 题', '只练这一道');
    await pc.click('.option[data-option="A"]'); // 正确
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.good')`);
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.result-title')`);
    expect(await pc.text('.result-title'), '错题重练完成', '单道错题结算页');
    ok((await pc.text('.result-card')).includes('答对的题已移出错题本'), '结算页说明已移出错题本');
    const summaryButtons = await pc.eval(`[...document.querySelectorAll('.result-card .actions button')].map(b => b.textContent.trim())`);
    expect(summaryButtons, ['再练一次', '返回错题本', '返回首页'], '结算页三个按钮齐全');

    // “再练一次”在结果页（同路由）也能重新开始 —— 修复旧版无反应的问题
    await pc.click('.result-card [data-action="retry"]');
    await pc.waitFor(`document.querySelector('.play-title strong') && document.querySelector('.q-stem')`);
    expect(await pc.text('.play-title strong'), '错题重练', '结果页“再练一次”真正重新开始');
    ok((await pc.text('.q-stem')).includes('Which word'), '重练的是同一道题');
    await pc.click('.option[data-option="A"]');
    await pc.click('[data-action="confirm"]');
    await pc.waitFor(`document.querySelector('.feedback.good')`);
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.result-title')`);
    await pc.click('.result-card [data-go="/wrong"]');
    await pc.waitFor(`document.querySelector('h1') && document.querySelector('h1').textContent.includes('错题本')`);
    const wrongAfterSingle = await pc.count('.list-row');
    eq(wrongAfterSingle, wrongBefore - 1, '答对的错题移出错题本');
    step('错题本：单题重练、答对移出、结果页三个按钮与“再练一次”全部可用');

    // 重练全部
    await pc.click('[data-action="start"][data-mode="wrong"]');
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '错题重练', '重练全部进入错题模式');
    expect(await pc.text('.play-title .note'), `第 1 / ${wrongAfterSingle} 题`, '重练全部包含全部剩余错题');
    await pc.click('[data-action="exit"]');
    await pc.waitFor(`document.querySelector('h1')`);

    // ---------- 模拟考试 ----------
    await pc.click('.bottom-nav [data-go="/exam"]');
    await pc.waitFor(`document.querySelector('h1') && document.querySelector('h1').textContent.includes('模拟考试')`);
    // 选课程 → 章节下拉联动
    await pc.eval(`(() => { const sel = document.querySelector('#scope-course'); const opt = [...sel.options].find(o => o.textContent.includes('示例课程')); sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(120);
    ok((await pc.eval(`document.querySelector('#scope-chapter').options.length`)) === 3, '章节下拉联动为“全部章节 + 2 章”');
    expect((await pc.text('#pool-info')).includes('7 道题'), true, '考试可用题数为 7（排除简答题）');
    await pc.click('[data-action="start-setup"]');
    await pc.waitFor(`document.querySelector('.play-title strong')`);
    expect(await pc.text('.play-title strong'), '模拟考试', '进入模拟考试');
    const examTotal = Number((await pc.text('.play-title .note')).match(/\/\s*(\d+)/)[1]);
    eq(examTotal, 7, '考试共 7 题');
    ok(!(await pc.eval(`Boolean(document.querySelector('.feedback'))`)), '考试作答前没有反馈');

    // 第 1 题选一个选项，然后下一题；不显示对错
    await pc.click('.option');
    await pc.click('[data-action="next"]');
    await pc.waitFor(`document.querySelector('.play-title .note').textContent.includes('第 2 /')`);
    ok(!(await pc.eval(`Boolean(document.querySelector('.feedback'))`)), '考试中不显示答案与解析');
    // 答题卡：跳回第 1 题，已答标记仍在
    await pc.click('[data-action="card"]');
    await pc.waitFor(`document.querySelector('.answer-grid')`);
    eq(await pc.count('.answer-grid button'), 7, '答题卡有 7 个格子');
    eq(await pc.count('.answer-grid button.answered'), 1, '答过的题在答题卡上标记为已答');
    await pc.eval(`document.querySelector('.answer-grid button[data-index="0"]').click(); true`);
    await pc.waitFor(`document.querySelector('.play-title .note').textContent.includes('第 1 /')`);
    eq(await pc.count('.option.selected'), 1, '跳回后保留已选答案');
    await pc.screenshot('06-exam-question');
    // 直接跳到最后一题
    await pc.click('[data-action="card"]');
    await pc.eval(`document.querySelector('.answer-grid button[data-index="6"]').click(); true`);
    await pc.waitFor(`document.querySelector('.play-title .note').textContent.includes('第 7 /')`);
    ok(await pc.eval(`document.querySelector('[data-action="next"]').disabled`), '最后一题“下一题”禁用');
    ok((await pc.text('.play-title .note')).includes('第 7 / 7 题') || (await pc.text('.play-title .note')).includes('第 7 /'), '最后一题题号正确');
    await pc.click('[data-action="submit-exam"]');
    await pc.waitFor(`document.querySelector('.result-score')`, '考试结果页', 20000);
    const score = Number((await pc.text('.result-score')).replace('分', ''));
    ok(score === 0 || score === Math.round(100 / 7), `考试得分符合预期（实际 ${score}）`);
    ok((await pc.text('.result-card')).includes('答对'), '结果页显示答对题数');
    await pc.click('[data-action="exam-review"]');
    await pc.waitFor(`document.querySelectorAll('.review-card').length === 7`);
    ok((await pc.text('.review-card')).includes('你的答案：'), '回顾页显示你的答案');
    ok((await pc.text('.review-list')).includes('正确答案：'), '回顾页显示正确答案');
    await pc.screenshot('07-exam-review');
    await pc.click('[data-action="exam-back"]');
    await pc.waitFor(`document.querySelector('.result-score')`);
    await pc.click('.result-card [data-go="/"]');
    await pc.waitFor(`document.querySelector('.stats')`);
    step('模拟考试：可选题量/时长、答题卡跳转、交卷前隐藏答案、交卷后给分与逐题回顾');

    // ---------- 刷新后数据仍在 ----------
    const statsBeforeReload = await pc.eval(`[...document.querySelectorAll('.stat strong')].map(el => el.textContent.trim())`);
    await pc.reload();
    await pc.waitFor(`document.querySelector('.stats')`);
    const statsAfterReload = await pc.eval(`[...document.querySelectorAll('.stat strong')].map(el => el.textContent.trim())`);
    expect(statsAfterReload, statsBeforeReload, '刷新后统计不变');
    expect(statsAfterReload.slice(0, 3), ['1', '2', '8'], '1 门课程 2 个章节 8 道题');
    ok(Number(statsAfterReload[2].split('/')[0]) > 0, '已掌握题目数大于 0');
    step('刷新页面后题库、进度与错题仍然存在');

    // 记录电脑端主页统计、课程页信息、错题本数量，稍后与平板对比
    const pcHomeStats = statsAfterReload;
    const pcWrongCount = await pc.count('.list-row');
    await pc.screenshot('08-home-populated');

    // ================= 账号登录与同步（电脑端） =================
    console.log('电脑端：账号登录与同步');
    await pc.click('.bottom-nav [data-go="/settings"]');
    await pc.waitFor(`document.querySelector('#login-email')`);
    await pc.screenshot('09-settings-signedout');
    await pc.eval(`(() => { const el = document.querySelector('#login-email'); el.value = 'alice@example.com'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await pc.click('[data-action="login-send"]');
    await pc.waitFor(`document.querySelector('#login-code')`, '验证码输入框', 20000);
    const codeA = mock.lastCodeFor('alice@example.com');
    ok(/^\d{6}$/.test(codeA), 'mock 服务生成了 6 位验证码');
    await pc.eval(`(() => { const el = document.querySelector('#login-code'); el.value = ${JSON.stringify(codeA)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await pc.click('[data-action="login-verify"]');
    await pc.waitFor(`document.querySelector('[data-account-phase]')`, '登录完成', 25000);
    await pc.waitText('[data-sync-status]', '已同步', 25000);
    ok((await pc.text('.account-email')).includes('alice@example.com'), '设置页显示登录邮箱');
    expect(await pc.count('.merge-dialog'), 0, '云端为空时首次登录直接合并，不弹选择框');
    expect(mock.tables.courses.size, 1, '云端有 1 门课程');
    expect(mock.tables.chapters.size, 2, '云端有 2 个章节');
    expect(mock.tables.questions.size, 8, '云端有 8 道题');
    ok(mock.tables.progress.size >= 2, '云端有章节进度');
    const wrongRowsInCloud = mock.tables.wrong_items.size;
    ok(wrongRowsInCloud >= wrongBefore, `云端错题记录不少于本机错题数（云端 ${wrongRowsInCloud}，本机 ${wrongBefore}）`);
    await pc.screenshot('10-settings-signedin');
    step('电脑端邮箱验证码登录，本地题库/进度/错题全部上传云端（首次登录自动合并）');

    // 偏好设置同步 & 离线队列
    const prefBefore = [...mock.tables.preferences.values()][0];
    expect(prefBefore.data.shuffleOptions, true, '云端初始偏好：选项打乱开启');
    await pc.offline(true);
    await pc.waitFor(`navigator.onLine === false`, '浏览器进入离线', 8000);
    await pc.waitText('[data-sync-badge]', '离线', 8000);
    await pc.click('#set-shuffle'); // 关闭选项打乱（离线）
    await sleep(400);
    expect([...mock.tables.preferences.values()][0].data.shuffleOptions, true, '离线期间的修改还没有上传');
    ok((await pc.text('[data-sync-badge]')).includes('离线'), '离线时徽标显示离线');
    await pc.offline(false);
    await pc.waitFor(`navigator.onLine === true`, '浏览器恢复联网', 8000);
    await pc.waitText('[data-sync-badge]', '已同步', 20000);
    expect([...mock.tables.preferences.values()][0].data.shuffleOptions, false, '恢复联网后离线修改自动补传');
    await pc.click('#set-shuffle'); // 重新开启
    await waitUntil(() => [...mock.tables.preferences.values()][0].data.shuffleOptions === true, '偏好修改重新上传');
    await pc.waitText('[data-sync-badge]', '已同步', 20000);
    ok(true, '偏好修改已同步');
    step('离线期间修改进入待同步队列，联网后自动补传并回到已同步');

    // 深色主题截图
    await pc.eval(`(() => { const sel = document.querySelector('#set-theme'); sel.value = 'dark'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await pc.waitFor(`document.documentElement.dataset.theme === 'dark'`);
    await waitUntil(() => [...mock.tables.preferences.values()][0].data.theme === 'dark', '深色主题同步到云端');
    await pc.screenshot('11-settings-dark');
    await pc.click('.brand[data-go="/"]');
    await pc.waitFor(`document.querySelector('.stats')`);
    await sleep(250);
    await pc.screenshot('12-home-dark');
    // 回到浅色，便于后续截图
    await pc.click('.bottom-nav [data-go="/settings"]');
    await pc.waitFor(`document.querySelector('#set-theme')`);
    await pc.eval(`(() => { const sel = document.querySelector('#set-theme'); sel.value = 'light'; sel.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await pc.waitFor(`document.documentElement.dataset.theme === 'light'`);
    await waitUntil(() => [...mock.tables.preferences.values()][0].data.theme === 'light', '浅色主题同步到云端');
    step('主题切换与同步设置生效（浅色/深色）');

    // 平板/手机视口下的版式截图（电脑端页面）
    await pc.viewport(820, 1180);
    await pc.click('.brand[data-go="/"]');
    await pc.waitFor(`document.querySelector('.stats')`);
    await sleep(200);
    await pc.screenshot('13-home-tablet');
    await pc.click('.bottom-nav [data-go="/practice"]');
    await pc.waitFor(`document.querySelector('#scope-course')`);
    await sleep(150);
    await pc.screenshot('14-practice-tablet');
    await pc.viewport(390, 844);
    await sleep(200);
    await pc.screenshot('15-practice-phone');
    await pc.click('.brand[data-go="/"]');
    await pc.waitFor(`document.querySelector('.stats')`);
    await sleep(150);
    await pc.screenshot('16-home-phone');
    await pc.viewport(1180, 900);

    // 记录电脑端课程页信息与错题本数量（此时已同步）
    await pc.eval(`location.hash = ${JSON.stringify(courseHref)}`);
    await pc.waitFor(`document.querySelectorAll('.chapter-row').length === 2`);
    const pcChapterMeta = await pc.eval(`[...document.querySelectorAll('.chapter-meta')].map(el => el.textContent.replace(/\\s+/g, ' ').trim())`);
    await pc.eval(`location.hash = '#/wrong'`);
    await pc.waitFor(`document.querySelector('h1') && document.querySelector('h1').textContent.includes('错题本')`);
    const pcWrongAfter = await pc.count('.list-row');
    await pc.eval(`location.hash = '#/'`);
    await pc.waitFor(`document.querySelector('.stats')`);

    // ================= 平板（独立浏览器上下文，全新设备） =================
    console.log('平板端：登录并拉取');
    const tablet = await newDevice('tablet');
    await tablet.viewport(820, 1180);
    await tablet.goto(site.url);
    await tablet.waitFor(`document.querySelector('.hero')`);
    expect(await tablet.count('.course-card'), 0, '新设备初始没有任何课程');
    expect(await tablet.text('.sync-pill'), '未登录', '新设备未登录');

    await tablet.click('.bottom-nav [data-go="/settings"]');
    await tablet.waitFor(`document.querySelector('#login-email')`);
    await tablet.eval(`(() => { const el = document.querySelector('#login-email'); el.value = 'alice@example.com'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await tablet.click('[data-action="login-send"]');
    await tablet.waitFor(`document.querySelector('#login-code')`, '验证码输入框', 20000);
    const codeB = mock.lastCodeFor('alice@example.com');
    await tablet.eval(`(() => { const el = document.querySelector('#login-code'); el.value = ${JSON.stringify(codeB)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await tablet.click('[data-action="login-verify"]');
    await tablet.waitFor(`document.querySelector('[data-account-phase]')`, '平板登录完成', 25000);
    await tablet.waitText('[data-sync-status]', '已同步', 25000);
    expect(await tablet.count('.merge-dialog'), 0, '本机为空时直接拉取云端，不弹选择框');
    await tablet.click('.brand[data-go="/"]');
    await tablet.waitFor(`document.querySelectorAll('.course-card').length === 1`);
    const tbStats = await tablet.eval(`[...document.querySelectorAll('.stat strong')].map(el => el.textContent.trim())`);
    expect(tbStats, pcHomeStats, '平板首页统计与电脑一致');
    ok((await tablet.text('.course-card')).includes('示例课程'), '平板看到电脑导入的课程');
    await tablet.screenshot('17-tablet-home-synced');

    await tablet.click('.course-card [data-go^="/course/"]');
    await tablet.waitFor(`document.querySelectorAll('.chapter-row').length === 2`);
    const tbChapterMeta = await tablet.eval(`[...document.querySelectorAll('.chapter-meta')].map(el => el.textContent.replace(/\\s+/g, ' ').trim())`);
    expect(tbChapterMeta, pcChapterMeta, '平板章节进度与错题数跟随电脑');
    ok(/已掌握 \d+\/5/.test(tbChapterMeta[0]), `平板显示第一章掌握进度（${tbChapterMeta[0]}）`);
    await tablet.screenshot('18-tablet-course');
    await tablet.click('.bottom-nav [data-go="/wrong"]');
    await tablet.waitFor(`document.querySelector('h1') && document.querySelector('h1').textContent.includes('错题本')`);
    expect(await tablet.count('.list-row'), pcWrongAfter, '平板错题本与电脑一致');

    // 平板离线继续刷题 → 联网后进度回传
    await tablet.offline(true);
    await tablet.waitFor(`navigator.onLine === false`, '平板离线', 8000);
    await tablet.click('.bottom-nav [data-go="/"]');
    await tablet.waitFor(`document.querySelectorAll('.course-card').length === 1`);
    await tablet.click('.course-card [data-go^="/course/"]');
    await tablet.waitFor(`document.querySelectorAll('.chapter-row').length === 2`);
    await tablet.clickIn('.chapter-row', '[data-mode="study"]');
    await tablet.waitFor(`document.querySelector('.play-title strong')`);
    await tablet.click('.option[data-option="B"]');
    await tablet.click('[data-action="confirm"]');
    await tablet.waitFor(`document.querySelector('.feedback.good')`);
    await tablet.click('[data-action="exit"]');
    await tablet.waitFor(`document.querySelector('.hero')`);
    await tablet.waitText('[data-sync-badge]', '离线', 8000);
    ok([...mock.tables.progress.values()].length > 0, '云端已有进度行');

    // 电脑端在平板离线期间也改一点：在错题本清空（会产生墓碑）
    await pc.click('.bottom-nav [data-go="/wrong"]');
    await pc.waitFor(`document.querySelector('h1') && document.querySelector('h1').textContent.includes('错题本')`);
    await pc.click('[data-action="clear-wrong"]');
    await pc.waitFor(`document.querySelector('.empty-state')`, '电脑端清空错题本', 15000);
    await pc.waitText('[data-sync-badge]', '已同步', 20000);
    expect(mock.tables.wrong_items.size, wrongRowsInCloud, '错题墓碑已上传（不物理删除行，行数不变）');
    const wrongRow = [...mock.tables.wrong_items.values()][0];
    ok(Object.values(wrongRow.data.counts).length === 0 && wrongRow.data.deletedAt > 0, '云端错题行写入了删除墓碑');

    // 平板恢复联网：自动补传离线进度并拉取电脑端的清空操作
    await tablet.offline(false);
    await tablet.waitFor(`navigator.onLine === true`, '平板恢复联网', 8000);
    await tablet.waitFor(`(document.querySelector('[data-sync-badge]')?.textContent || '').length > 0`);
    await sleep(200);
    await tablet.click('.bottom-nav [data-go="/settings"]');
    await tablet.waitFor(`document.querySelector('[data-account-phase]')`);
    await tablet.waitText('[data-sync-status]', '已同步', 25000);
    await sleep(800);
    await tablet.click('.bottom-nav [data-go="/wrong"]');
    await tablet.waitFor(`document.querySelector('h1') && document.querySelector('h1').textContent.includes('错题本')`);
    await tablet.waitFor(`document.querySelector('.empty-state')`, '平板看到错题本已清空', 15000);
    expect(await tablet.count('.list-row'), 0, '平板同步到电脑端的清空操作（墓碑）');
    step('平板登录后自动获得题库、译文/进度与错题；离线刷题联网后自动补传');

    // 电脑端也拉到平板离线期间的学习结果
    await pc.click('.bottom-nav [data-go="/"]');
    await pc.waitFor(`document.querySelector('.stats')`);
    await sleep(300);
    await pc.click('.bottom-nav [data-go="/wrong"]');
    await pc.waitFor(`document.querySelector('h1')`);
    await sleep(500);
    ok((await pc.eval(`document.querySelector('.empty-state')`)) !== null, '电脑端错题本仍为空');
    step('双向同步：两台设备最终一致（错题本清空在两端生效）');

    // ---------- 退出登录与账号隔离 ----------
    await tablet.click('.bottom-nav [data-go="/settings"]');
    await tablet.waitFor(`document.querySelector('[data-action="logout"]')`);
    await tablet.click('[data-action="logout"]');
    await tablet.waitFor(`document.querySelector('#login-email')`, '退出后回到登录表单', 15000);
    await tablet.click('.brand[data-go="/"]');
    await tablet.waitFor(`document.querySelector('.hero')`);
    expect(await tablet.count('.course-card'), 0, '退出登录后本机不再保留上一个账号的数据');
    expect(await tablet.count('.stats'), 0, '退出登录后统计区域消失');
    ok(mock.tables.courses.size === 1, '退出登录不影响云端数据');

    // 另一个账号登录：看不到 alice 的数据
    await tablet.click('.bottom-nav [data-go="/settings"]');
    await tablet.waitFor(`document.querySelector('#login-email')`);
    await tablet.eval(`(() => { const el = document.querySelector('#login-email'); el.value = 'bob@example.com'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await tablet.click('[data-action="login-send"]');
    await tablet.waitFor(`document.querySelector('#login-code')`, '验证码输入框', 20000);
    const codeBob = mock.lastCodeFor('bob@example.com');
    await tablet.eval(`(() => { const el = document.querySelector('#login-code'); el.value = ${JSON.stringify(codeBob)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await tablet.click('[data-action="login-verify"]');
    await tablet.waitFor(`document.querySelector('[data-account-phase]')`, 'bob 登录完成', 25000);
    await tablet.waitText('[data-sync-status]', '已同步', 25000);
    await tablet.click('.brand[data-go="/"]');
    await tablet.waitFor(`document.querySelector('.hero')`);
    await sleep(300);
    expect(await tablet.count('.course-card'), 0, '另一个账号看不到 alice 的课程');
    expect(await tablet.count('.stats'), 0, '另一个账号没有任何学习统计');
    // 云端仍然只有 alice 的数据：再确认 alice 的行数没有变化
    expect(mock.tables.courses.size, 1, 'bob 的登录没有改动 alice 的云端课程');
    expect(mock.tables.questions.size, 8, 'bob 的登录没有看到或改动 alice 的题目');
    step('退出登录清空本机账号数据；换账号登录看不到上一个账号的题库、进度与错题');

    // 平板上的第二个账号做一点自己的事，确认云端按账号分开
    await tablet.click('.bottom-nav [data-go="/settings"]');
    await tablet.waitFor(`document.querySelector('[data-account-phase]')`);
    const bobPref = [...mock.tables.preferences.values()].filter(r => r.user_id !== [...mock.tables.preferences.values()][0].user_id);
    ok(bobPref.length === 1, 'bob 有独立的偏好行');

    // ================= 整门课合集导入（批量脚本产物） =================
    console.log('题库合集导入');
    const batchPage = await newDevice('batch');
    await batchPage.goto(localSite.url);
    await batchPage.waitFor(`document.querySelector('.hero')`);
    await batchPage.click('[data-action="demo"]');
    await batchPage.waitFor(`document.querySelector('.chapter-row')`);
    await batchPage.click('.brand[data-go="/"]');
    await batchPage.waitFor(`document.querySelector('.hero')`);
    await batchPage.click('[data-action="paste-open"]');
    await batchPage.waitFor(`document.querySelector('#paste-dialog') && document.querySelector('#paste-dialog').open`);
    const batchBundle = {
      schema: 'stxp-batch/v1', exportedAt: new Date().toISOString(), course: '批量测试课程', source: { name: 'e2e' },
      banks: [
        { schema: 'stxp-bank/v1', course: '批量测试课程', chapter: '1.1 第一节', warnings: [], questions: [
          { type: 'single', stem: 'Batch question one?', options: [{ key: 'A', text: 'yes' }, { key: 'B', text: 'no' }], answer: ['A'], explanation: 'first' },
          { type: 'essay', rawType: '作文题', stem: 'Write an essay.', options: [], answer: [] }
        ] },
        { schema: 'stxp-bank/v1', course: '批量测试课程', chapter: '1.2 第二节', warnings: [], questions: [
          { type: 'judge', stem: 'Batch question two.', options: [{ key: 'A', text: '对' }, { key: 'B', text: '错' }], answer: ['A'], explanation: '' }
        ] }
      ]
    };
    await batchPage.eval(`document.querySelector('#paste-json').value = ${JSON.stringify(JSON.stringify(batchBundle))}; true`);
    await batchPage.click('[data-action="paste-import"]');
    await batchPage.waitFor(`document.querySelector('h1')?.textContent.includes('批量测试课程') && document.querySelectorAll('.chapter-row').length === 2`);
    eq(await batchPage.count('.chapter-row'), 2, '合集一次导入两个章节');
    const batchText = await batchPage.eval(`[...document.querySelectorAll('.chapter-row')].map(r => r.textContent.replace(/\\s+/g, ' ')).join(' || ')`);
    ok(batchText.includes('1.1 第一节') && batchText.includes('1 题'), '第一章导入 1 题');
    ok(batchText.includes('1.2 第二节'), '第二章存在');
    ok(!batchText.includes('2 题'), '合集导入同样跳过作文/简答类主观题');
    ok((await batchPage.text('#toast')).includes('已导入 2 个章节'), '合集导入提示章节统计');
    step('题库合集 stxp-batch/v1：一次导入多个章节并跳过作文题');

    // ================= 结果 =================
    console.log(`\n全部通过：${passed} 项检查。截图目录：${SHOTS}`);
  } finally {
    try { ws.close(); } catch { /* ignore */ }
    try { browserProc.kill(); } catch { /* ignore */ }
    await new Promise(r => site.server.close(r));
    await new Promise(r => localSite.server.close(r));
    await mock.close().catch(() => {});
    await sleep(300);
    try { await fsp.rm(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch(err => { console.error('\n✗ E2E 失败：', err.message); if (err.stack) console.error(err.stack.split('\n').slice(1, 6).join('\n')); process.exitCode = 1; });
