// ==UserScript==
// @name         学习通整门课题库批量导出（刷题通关）
// @namespace    stxp
// @version      1.0.0
// @description  自动读取课程目录，逐节读取章节测验的题目与答案，导出为「刷题通关」可一键导入的 JSON 合集
// @match        *://*.chaoxing.com/*
// @grant        GM_addStyle
// @grant        GM_setClipboard
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      chaoxing.com
// @connect      *.chaoxing.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  // ---------------------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------------------
  const pageWin = (() => { try { return typeof unsafeWindow !== 'undefined' ? unsafeWindow : window; } catch { return window; } })();
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const clean = el => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const fmtSize = n => `${Math.round(n / 1024)}KB`;

  function toast(msg) {
    let el = document.querySelector('#stxp-batch-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'stxp-batch-toast';
      document.body.append(el);
    }
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  function httpGet(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'GET', url, timeout: 30000,
          headers: { Accept: 'text/html,application/json,*/*' },
          onload: r => {
            if (r.status >= 400) reject(new Error(`HTTP ${r.status}`));
            else resolve(r.responseText || '');
          },
          onerror: () => reject(new Error('网络请求失败')),
          ontimeout: () => reject(new Error('请求超时'))
        });
      } else {
        fetch(url, { credentials: 'include' })
          .then(async r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); resolve(await r.text()); })
          .catch(() => reject(new Error('网络请求失败')));
      }
    });
  }

  function setClipboard(text) {
    try {
      if (typeof GM_setClipboard === 'function') { GM_setClipboard(text); return true; }
    } catch { /* fall through */ }
    try { navigator.clipboard.writeText(text); return true; } catch { return false; }
  }

  // ---------------------------------------------------------------------------
  // 目录解析：posCatalog_select / getTeacherAjax(...)
  // ---------------------------------------------------------------------------
  function parseToc() {
    const out = [], seen = new Set();
    const candidates = [...document.querySelectorAll('.posCatalog_select, [onclick*="getTeacherAjax"]')];
    for (const el of candidates) {
      if (/\bfirstLayer\b/.test(String(el.className || ''))) continue;
      const link = el.matches('[onclick*="getTeacherAjax"]') ? el : el.querySelector('[onclick*="getTeacherAjax"]');
      if (!link) continue;
      const onclick = link.getAttribute('onclick') || '';
      let kid = '';
      const m = onclick.match(/getTeacherAjax\(\s*[^,]+,\s*[^,]+,\s*['"]?([^'",\s)]+)['"]?\s*(?=,|\))/);
      if (m && /^\d+$/.test(m[1])) kid = m[1];
      if (!kid) {
        const idm = String(el.id || '').match(/^cur(\d+)$/) || String(link.id || '').match(/^cur(\d+)$/);
        if (idm) kid = idm[1];
      }
      if (!kid && el.dataset?.chapterid) kid = el.dataset.chapterid;
      if (!kid || seen.has(kid)) continue;
      seen.add(kid);
      const named = el.querySelector('.posCatalog_name[title], .posCatalog_title[title], [title]');
      const title = (link.getAttribute('title') || named?.getAttribute('title') || clean(link) || clean(el) || kid)
        .replace(/\s+/g, ' ').trim();
      out.push({ kid, title, el: link });
    }
    return out;
  }

  function pageCourseName() {
    const pick = sel => clean(document.querySelector(sel));
    const name = pick('.classDl dd') || pick('.prev_title') || pick('.courseName') || pick('.course-name') || pick('[class*="courseName"]');
    if (name) return name.replace(/^(课程|章节)\s*[:：]?\s*/, '').trim();
    const t = (document.title || '').replace(/\s+/g, ' ').trim();
    return t.replace(/(学生学习页面|学生学习|章节学习|章节|课程|学习通|超星).*$/, '').trim() || '学习通课程';
  }

  // ---------------------------------------------------------------------------
  // 课程上下文（courseid / clazzid / cpi / enc）
  // ---------------------------------------------------------------------------
  function ctxFromUrl(href) {
    try {
      const q = new URL(href).searchParams;
      const pick = (...ks) => { for (const k of ks) { const v = q.get(k); if (v) return v; } return ''; };
      return {
        courseid: pick('courseid', 'courseId'),
        clazzid: pick('clazzid', 'clazzId', 'classId', 'classid'),
        cpi: pick('cpi'),
        enc: pick('enc'),
        t: pick('t'),
        stuenc: pick('stuenc')
      };
    } catch { return { courseid: '', clazzid: '', cpi: '', enc: '', t: '', stuenc: '' }; }
  }

  function hiddenValue(ids) {
    for (const id of ids) {
      const el = document.getElementById(id) || document.querySelector(`input[name="${id}"]`);
      if (el && el.value) return String(el.value);
    }
    return '';
  }

  function collectDocs() {
    const list = [document], seen = new Set([document]);
    let level = [document];
    for (let depth = 0; depth < 3; depth++) {
      const next = [];
      for (const doc of level) {
        for (const frame of doc.querySelectorAll('iframe')) {
          try {
            const cd = frame.contentDocument;
            if (cd && !seen.has(cd)) { seen.add(cd); next.push(cd); }
          } catch { /* 跨域 */ }
        }
      }
      list.push(...next);
      level = next;
    }
    return list;
  }

  function readCtx() {
    const c = ctxFromUrl(location.href);
    if (!c.courseid || !c.clazzid) {
      for (const doc of collectDocs()) {
        for (const frame of doc.querySelectorAll('iframe')) {
          try {
            const f = ctxFromUrl(frame.contentWindow.location.href);
            if (!c.courseid && f.courseid) c.courseid = f.courseid;
            if (!c.clazzid && f.clazzid) c.clazzid = f.clazzid;
            if (!c.cpi && f.cpi) c.cpi = f.cpi;
            if (!c.enc && f.enc) c.enc = f.enc;
          } catch { /* 忽略 */ }
        }
      }
    }
    c.courseid = c.courseid || hiddenValue(['courseid', 'courseId']);
    c.clazzid = c.clazzid || hiddenValue(['clazzid', 'clazzId', 'classId', 'classid']);
    c.cpi = c.cpi || hiddenValue(['cpi']);
    c.enc = c.enc || hiddenValue(['enc']);
    try { c.utenc = pageWin.utEnc || ''; } catch { c.utenc = ''; }
    return c;
  }

  // ---------------------------------------------------------------------------
  // 题目提取（与单页导出脚本同一套规则，按文档读取）
  // ---------------------------------------------------------------------------
  const SELECTORS = {
    stem: '[data-role="stem"],.question-stem,.questionStem,.question-content,.qtContent,.mark_name,.fontLabel,.subject-title,.subject',
    options: '.Zy_ulTop.qtDetail>li,.Zy_ulTop>li,.answerBg,.option-list>li,.mark_letter.qtDetail>li,.mark_letter>li,.options>li,li[role="option"],li[role="radio"],li[role="checkbox"]',
    correct: '.mark_answer .mark_key .colorGreen .stuAnswerContent,.mark_answer .mark_key .colorGreen,.newAnswerBx .correctAnswerBx .answerCon,.newAnswerBx .correctAnswer .answerCon,.correctAnswerBx .answerCon,.correctAnswerBx .correctAnswer,.correctAnswerContent,.correct-answer,.rightAnswer,[data-role="correct-answer"]',
    mine: '.mark_answer .mark_key .colorDeep .stuAnswerContent,.mark_answer .mark_key .colorDeep,.newAnswerBx .myAnswerBx .answerCon,.newAnswerBx .myAllAnswerBx .myAnswerBx,.myAnswerBx .answerCon,.myAnswer .answerCon,.myAnswer,.my-answer,[data-role="user-answer"]',
    explanation: '.newAnswerBx .answerKeyBx .answerCon,.answerKeyBx .answerCon,.newAnswerBx .analysisBx .answerCon,.analysisBx .answerCon,.mark_answer .mark_analysis,.mark_answer .analysis,.analysisDiv .qtAnalysis,.analysisDiv .analysis,.qtAnalysis,.answerAnalysis,.analysisContent,.answer-analysis,[data-role="analysis"]'
  };

  function firstText(scope, selector, labels = /^(正确答案|标准答案|参考答案|答案解析|解析|我的答案)\s*[:：]?\s*/i) {
    for (const el of scope.querySelectorAll(selector)) {
      const t = clean(el).replace(labels, '').trim();
      if (t) return t;
    }
    return '';
  }

  function containersIn(doc) {
    const all = [...doc.querySelectorAll('.TiMu,.questionLi,.mark_item,.singleQuesId')];
    return all
      .filter(el => !all.some(other => other !== el && el.contains(other) && other.matches('.TiMu,.questionLi,.singleQuesId')))
      .filter((el, i, arr) => arr.indexOf(el) === i && (el.matches('.TiMu,.questionLi,.singleQuesId') || el.querySelector('.questionLi,.TiMu,.singleQuesId')))
      .flatMap(el => el.matches('.mark_item') ? [...el.querySelectorAll('.questionLi,.TiMu,.singleQuesId')] : [el])
      .filter((el, i, arr) => arr.indexOf(el) === i);
  }

  function parseType(box, hint) {
    const text = `${box.getAttribute('typeName') || ''} ${box.getAttribute('data-type-name') || ''} ${hint} ${clean(box.querySelector('.newZy_TItle,.colorShallow'))}`;
    if (/多选|多项|不定项|multiple/i.test(text)) return 'multiple';
    if (/匹配|配伍|连线|配对/.test(text)) return 'multiple';
    if (/判断|是非|true or false/i.test(text)) return 'judge';
    if (/填空|完形|fill blank/i.test(text)) return 'fill';
    if (/简答|问答|论述|计算|名词解释|主观/i.test(text)) return 'essay';
    if (/单选|单项|选择|single/i.test(text)) return 'single';
    if (box.querySelector('input[type="checkbox"],li[role="checkbox"]')) return 'multiple';
    if (box.querySelector('textarea,[contenteditable="true"]')) return 'essay';
    const options = [...box.querySelectorAll(SELECTORS.options)];
    if (options.length === 2 && options.every(o => /^(对|错|正确|错误|√|×|true|false)$/i.test(clean(o).replace(/^[A-D][.、．]\s*/, '')))) return 'judge';
    return options.length ? 'single' : 'essay';
  }

  function parseAnswerText(text, type, options) {
    if (['single', 'multiple', 'judge'].includes(type)) {
      if (type === 'judge') {
        if (/^(对|正確|正确|√|T|true)$/i.test(text)) return ['A'];
        if (/^(错|錯|错误|×|F|false)$/i.test(text)) return ['B'];
      }
      const letters = text.toUpperCase().match(/[A-Z]/g)?.filter(k => options.some(o => o.key === k));
      if (letters?.length) return [...new Set(letters)].sort();
      const matched = options.filter(o => text.includes(o.text)).map(o => o.key);
      return matched.length ? [...new Set(matched)].sort() : [];
    }
    return text ? [text] : [];
  }

  function htmlFrom(el) {
    if (!el) return '';
    const copy = el.cloneNode(true);
    copy.querySelectorAll('script,style,iframe,object,embed,button,input,textarea,select').forEach(n => n.remove());
    for (const node of copy.querySelectorAll('*')) {
      for (const attr of [...node.attributes]) {
        if (/^on/i.test(attr.name) || !['src', 'alt', 'title', 'href', 'class'].includes(attr.name) || (['href', 'src'].includes(attr.name) && /^\s*javascript:/i.test(attr.value))) node.removeAttribute(attr.name);
      }
    }
    return copy.innerHTML;
  }

  function extractQuestion(box, index) {
    const hintBox = box.closest('.aiArea')?.querySelector('.newTestType,.type_tit') || box.previousElementSibling;
    const hint = hintBox ? (hintBox.innerText || hintBox.textContent || '') : '';
    const type = parseType(box, hint);
    const matching = /匹配|配伍|连线|配对/.test(`${box.getAttribute('typeName') || ''} ${box.getAttribute('data-type-name') || ''} ${hint} ${clean(box.querySelector('.newZy_TItle,.colorShallow'))}`);
    let stemEl = box.querySelector(SELECTORS.stem);
    if (!stemEl) stemEl = box.querySelector('.Zy_TItle,.question-title,h3');
    const stem = clean(stemEl).replace(/^\s*\d+[.、．)]\s*/, '').replace(/【[^】]*题】/g, '').replace(/\([^)]*题[^)]*\)/g, '').trim();
    const optionEls = [...box.querySelectorAll(SELECTORS.options)].filter(el => !el.querySelector(SELECTORS.options));
    const options = optionEls.map((el, i) => {
      const raw = clean(el);
      const key = el.querySelector('.num_option[data]')?.getAttribute('data') || el.querySelector('.option-letter')?.textContent?.trim() || raw.match(/^([A-H])\s*[.、．)]/)?.[1] || String.fromCharCode(65 + i);
      return { key: String(key).toUpperCase(), text: raw.replace(new RegExp(`^${key}\\s*[.、．)]\\s*`), '').trim() };
    });
    let correctText = firstText(box, SELECTORS.correct);
    if (type === 'fill') {
      const blanks = [...box.querySelectorAll('.mark_answer .mark_fill.colorGreen dd')].map(clean).filter(Boolean);
      if (blanks.length) correctText = blanks.join(' | ');
    }
    const myText = firstText(box, SELECTORS.mine);
    const status = [...box.querySelectorAll('[class*="marking_"],[aria-label],[data-result]')]
      .map(el => `${el.className?.baseVal || el.className || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-result') || ''}`.toLowerCase()).join(' ');
    const clearlyCorrect = /marking_dui(?:_true)?|icon_dui|答案正确|data-result\s+correct/.test(status) && !/marking_cuo|marking_bandui|wrong|error|fail|答案错误/.test(status);
    let answer = correctText ? parseAnswerText(correctText, type, options) : [];
    const inferred = !answer.length && clearlyCorrect && !!myText;
    if (inferred) answer = parseAnswerText(myText, type, options);
    const answerMissing = type !== 'essay' && answer.length === 0;
    const explanation = firstText(box, SELECTORS.explanation);
    const stemHtml = htmlFrom(stemEl);
    const images = [...(stemEl || box).querySelectorAll('img')].map(img => img.src).filter(Boolean);
    return {
      number: index + 1, type, rawType: type,
      ...(matching ? { matching: true } : {}),
      stem, ...(stemHtml ? { stemHtml } : {}),
      options, answer, answerText: correctText || (inferred ? myText : ''),
      answerInferred: inferred, answerMissing, explanation, images
    };
  }

  function extractFromDoc(doc) {
    const boxes = containersIn(doc);
    return boxes.map((box, i) => extractQuestion(box, i)).filter(q => q.stem);
  }

  // ---------------------------------------------------------------------------
  // 章节卡片与测验接口
  // ---------------------------------------------------------------------------
  function extractSettingJson(html) {
    if (!html) return null;
    const m = /(?:AttachmentSetting|mArg)\s*=\s*(?=\{)/.exec(html);
    const anchor = m ? m.index + m[0].length : html.indexOf('"hiddenConfig"');
    if (anchor < 0) return null;
    const open = html.lastIndexOf('{', anchor);
    if (open < 0) return null;
    let depth = 0, inStr = false, escaped = false;
    for (let i = open; i < html.length; i++) {
      const ch = html[i];
      if (inStr) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          try { return JSON.parse(html.slice(open, i + 1)); } catch { return null; }
        }
      }
    }
    return null;
  }

  function cardIds(html) {
    const ids = new Map();
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      for (const frame of doc.querySelectorAll('iframe[data]')) {
        let meta;
        try { meta = JSON.parse(frame.getAttribute('data') || '{}') || {}; } catch { continue; }
        const wid = String(meta.workid || meta.workId || '').trim();
        if (wid) ids.set(wid, { wid, title: meta.title || meta.name || meta.workName || '', enc: String(meta.enc || '') });
      }
    } catch { /* 忽略 */ }
    const setting = extractSettingJson(html);
    if (setting && Array.isArray(setting.attachments)) {
      for (const att of setting.attachments) {
        if (!att || !att.property) continue;
        const prop = att.property;
        let wid = String(prop.workid || prop.workId || '').trim();
        if (!wid && /^work-/i.test(String(att.jobid || ''))) wid = String(att.jobid).replace(/^work-/i, '');
        if (!wid) continue;
        const prev = ids.get(wid) || {};
        ids.set(wid, {
          wid,
          title: prev.title || prop.title || prop.name || att.title || '',
          enc: String(att.enc || prop.enc || prev.enc || '')
        });
      }
    }
    return ids;
  }

  function cardSignature(html) {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const ids = [];
      for (const frame of doc.querySelectorAll('iframe[data]')) {
        let meta;
        try { meta = JSON.parse(frame.getAttribute('data') || '{}') || {}; } catch { continue; }
        const id = String(meta.workid || meta.workId || meta.objectid || meta.objectId || '').trim();
        if (id) ids.push(id);
      }
      return ids.sort().join(',');
    } catch { return ''; }
  }

  // 一章可能有多张「卡片」（课件、视频、测验），num 从 0 往后取，遇到空页或重复页停止
  async function fetchChapterCards(ctx, kid) {
    const hosts = [...new Set([
      location.origin,
      ...['https://mooc1.chaoxing.com', 'https://mooc1-1.chaoxing.com', 'https://mooc2-ans.chaoxing.com']
        .filter(h => { try { return /chaoxing\.com$/i.test(new URL(h).hostname); } catch { return false; } })
    ])];
    for (const host of hosts) {
      for (const mooc2 of ['1', '0']) {
        const cardsUrl = num => `${host}/mooc-ans/knowledge/cards?` + new URLSearchParams({
          clazzid: ctx.clazzid, courseid: ctx.courseid, knowledgeid: kid,
          num: String(num), ut: 's', cpi: ctx.cpi || '', mooc2
        }).toString();
        let first = '';
        try { first = await httpGet(cardsUrl(0)); } catch { continue; }
        if (!first || first.length < 200) continue;
        if (!extractSettingJson(first) && cardIds(first).size === 0 && !cardSignature(first)) continue;
        const pages = [first];
        const seen = new Set([cardSignature(first)]);
        for (let num = 1; num <= 8; num++) {
          let html = '';
          try { html = await httpGet(cardsUrl(num)); } catch { break; }
          if (!html || html.length < 200) break;
          const sig = cardSignature(html);
          if (!sig || seen.has(sig)) break;
          if (!extractSettingJson(html) && cardIds(html).size === 0) break;
          seen.add(sig);
          pages.push(html);
        }
        const works = new Map();
        let defaults = {};
        for (const html of pages) {
          const setting = extractSettingJson(html);
          if (setting?.defaults && typeof setting.defaults === 'object') defaults = { ...defaults, ...setting.defaults };
          for (const [wid, info] of cardIds(html)) works.set(wid, { ...(works.get(wid) || {}), ...info });
        }
        return { host, defaults, works, pages: pages.length };
      }
    }
    throw new Error('未取到章节卡片（可能登录已过期或没有权限）');
  }

  function workApiUrl(ctx, host, defaults, kid, work) {
    const d = defaults || {};
    const wid = String(work.wid || '');
    const qs = new URLSearchParams({
      api: '1', workId: wid, jobid: `work-${wid}`, originJobId: `work-${wid}`,
      needRedirect: 'true', skipHeader: 'true', knowledgeid: String(kid),
      ktoken: String(d.ktoken || ''), cpi: String(d.cpi || ctx.cpi || ''), ut: 's',
      clazzId: String(d.clazzId || d.clazzid || ctx.clazzid || ''), type: '',
      enc: String(work.enc || ''),
      courseid: String(d.courseid || d.courseId || ctx.courseid || '')
    });
    if (ctx.utenc) qs.set('utenc', String(ctx.utenc));
    return `${host}/mooc-ans/api/work?${qs.toString()}`;
  }

  async function fetchWorkQuestions(ctx, host, defaults, kid, work) {
    const html = await httpGet(workApiUrl(ctx, host, defaults, kid, work));
    if (!html) throw new Error('接口没有返回内容');
    if (html.length < 6000 && /没有权限|无权限|\[3004\]|请先登录|统一身份认证|passport/.test(html)) {
      throw new Error('没有权限读取该测验（可能未登录或测验未开放）');
    }
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const questions = extractFromDoc(doc);
    if (!questions.length) {
      const title = clean(doc.querySelector('title')).slice(0, 24);
      throw new Error(`接口返回 ${fmtSize(html.length)}${title ? `「${title}」` : ''}，未识别出题目`);
    }
    return questions;
  }

  // ---------------------------------------------------------------------------
  // 页面状态与界面
  // ---------------------------------------------------------------------------
  const STYLE = `
#stxp-batch-launch{position:fixed;right:18px;bottom:18px;z-index:2147483647;border:0;border-radius:999px;background:#0e7c72;color:#fff;padding:13px 18px;font:600 15px/1.2 system-ui,sans-serif;cursor:pointer;box-shadow:0 6px 22px rgba(0,0,0,.22)}
#stxp-batch-panel{position:fixed;right:18px;bottom:72px;z-index:2147483647;width:min(420px,calc(100vw - 36px));max-height:min(78vh,720px);overflow:auto;box-sizing:border-box;background:#fff;color:#1c2b2a;border:1px solid #d7e2df;border-radius:16px;padding:16px;box-shadow:0 18px 48px rgba(0,0,0,.24);font:13px/1.5 system-ui,"Microsoft YaHei",sans-serif}
#stxp-batch-panel[hidden]{display:none}
#stxp-batch-panel header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
#stxp-batch-panel h2{margin:0;font-size:16px;color:#0e7c72}
#stxp-batch-panel .close{border:0;background:#eef4f2;color:#33524e;border-radius:8px;width:28px;height:28px;font-size:16px;cursor:pointer}
#stxp-batch-panel .muted{color:#5f746f;margin:4px 0 8px}
#stxp-batch-panel label{display:block;margin:6px 0;font-weight:600;color:#26413d}
#stxp-batch-panel input[type="text"],#stxp-batch-panel input[type="number"]{width:100%;box-sizing:border-box;padding:8px 10px;margin-top:4px;border:1px solid #cbd9d5;border-radius:8px;font:inherit;font-weight:400}
#stxp-batch-panel .inline{display:flex;align-items:center;gap:6px;font-weight:500}
#stxp-batch-panel .inline input{width:auto;margin:0}
#stxp-batch-panel .row{display:flex;align-items:center;gap:8px;margin:8px 0;flex-wrap:wrap}
#stxp-batch-panel button{border:1px solid #cbd9d5;background:#f4f8f7;color:#19413c;border-radius:8px;padding:7px 11px;font:600 13px system-ui,"Microsoft YaHei",sans-serif;cursor:pointer}
#stxp-batch-panel button.primary{background:#0e7c72;border-color:#0e7c72;color:#fff}
#stxp-batch-panel button:disabled{opacity:.5;cursor:not-allowed}
#stxp-batch-list{max-height:170px;overflow:auto;border:1px solid #e0eae7;border-radius:10px;padding:6px;margin:6px 0 8px;background:#fafcfc}
#stxp-batch-list label{display:flex;align-items:flex-start;gap:6px;font-weight:400;margin:3px 0;line-height:1.35;color:#253b38;cursor:pointer}
#stxp-batch-list input{width:auto;margin:2px 0 0}
#stxp-batch-bar{width:100%;height:8px;accent-color:#0e7c72}
#stxp-batch-log{margin:8px 0;padding:8px;max-height:140px;overflow:auto;background:#f4f7f6;border:1px solid #e0e8e6;border-radius:8px;font:11.5px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-word;color:#324945}
#stxp-batch-progress{min-height:18px;color:#27413d;font-weight:600}
#stxp-batch-toast{position:fixed;left:50%;bottom:96px;transform:translate(-50%,8px);z-index:2147483648;max-width:calc(100vw - 32px);padding:9px 14px;border-radius:10px;background:#173530;color:#fff;font:13px system-ui,"Microsoft YaHei",sans-serif;opacity:0;pointer-events:none;transition:.18s}
#stxp-batch-toast.show{opacity:1;transform:translate(-50%,0)}
`;

  function installStyle() {
    if (typeof GM_addStyle === 'function') { GM_addStyle(STYLE); return; }
    const style = document.createElement('style');
    style.textContent = STYLE;
    document.head.append(style);
  }

  function boot() {
    const toc = parseToc();
    if (!toc.length) return;
    installStyle();

    const ctx = readCtx();
    const storeKey = `stxp-batch-v1:${ctx.courseid || 'course'}:${ctx.clazzid || 'class'}`;
    const state = { running: false, stopRequested: false, results: [], failed: [], doneKids: new Set(), logs: [] };

    // ---------- DOM ----------
    const launch = document.createElement('button');
    launch.id = 'stxp-batch-launch';
    launch.type = 'button';
    launch.textContent = `批量导出题库（${toc.length} 节）`;
    document.body.append(launch);

    const panel = document.createElement('section');
    panel.id = 'stxp-batch-panel';
    panel.hidden = true;
    panel.innerHTML = `
      <header><h2>批量导出整门课题库</h2><button type="button" class="close" aria-label="关闭">×</button></header>
      <p class="muted">自动读取目录里选中的小节，从每个小节的「章节测验」中提取题目和答案。数据只在本机处理，不上传。</p>
      <label>课程名称<input id="stxp-batch-course" type="text" value="${esc(pageCourseName())}"></label>
      <div class="row">
        <button type="button" id="stxp-batch-all">全选</button>
        <button type="button" id="stxp-batch-none">全不选</button>
        <span class="muted" id="stxp-batch-count"></span>
      </div>
      <div id="stxp-batch-list">${toc.map((sec, i) => `<label title="${esc(sec.title)}"><input type="checkbox" data-kid="${esc(sec.kid)}" checked><span>${i + 1}. ${esc(sec.title)}</span></label>`).join('')}</div>
      <label class="inline"><input id="stxp-batch-skip-essay" type="checkbox" checked> 跳过作文 / 简答类主观题</label>
      <div class="row">
        <button type="button" class="primary" id="stxp-batch-start">开始批量提取</button>
        <button type="button" id="stxp-batch-stop" disabled>停止</button>
      </div>
      <div id="stxp-batch-progress">就绪</div>
      <progress id="stxp-batch-bar" max="1" value="0"></progress>
      <pre id="stxp-batch-log" hidden></pre>
      <div class="row">
        <button type="button" id="stxp-batch-export" disabled>下载 JSON 合集</button>
        <button type="button" id="stxp-batch-reset">清空结果</button>
        <button type="button" id="stxp-batch-copy-diag">复制诊断</button>
      </div>`;
    document.body.append(panel);

    const $ = sel => panel.querySelector(sel);
    const courseInput = $('#stxp-batch-course');
    const listBox = $('#stxp-batch-list');
    const countEl = $('#stxp-batch-count');
    const skipEssayBox = $('#stxp-batch-skip-essay');
    const startBtn = $('#stxp-batch-start');
    const stopBtn = $('#stxp-batch-stop');
    const exportBtn = $('#stxp-batch-export');
    const progressEl = $('#stxp-batch-progress');
    const barEl = $('#stxp-batch-bar');
    const logEl = $('#stxp-batch-log');

    function selectedKids() {
      return [...listBox.querySelectorAll('input[type="checkbox"]:checked')].map(el => el.dataset.kid);
    }
    function updateCount() {
      const n = selectedKids().length;
      countEl.textContent = `已选 ${n} / ${toc.length} 节`;
      if (state.doneKids.size) countEl.textContent += `（已完成 ${state.doneKids.size}）`;
    }
    function logLine(text) {
      state.logs.push(text);
      if (state.logs.length > 500) state.logs.shift();
      logEl.hidden = false;
      logEl.textContent = state.logs.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    }
    function saveStore() {
      try {
        localStorage.setItem(storeKey, JSON.stringify({
          course: courseInput.value.trim(), savedAt: Date.now(),
          doneKids: [...state.doneKids], failed: state.failed,
          results: state.results.map(r => ({ kid: r.kid, title: r.title, questions: r.questions }))
        }));
      } catch { /* 容量不足等忽略 */ }
    }
    function clearStore() { try { localStorage.removeItem(storeKey); } catch { /* 忽略 */ } }
    function totalQuestions() { return state.results.reduce((n, r) => n + r.questions.length, 0); }
    function refreshExportButton() { exportBtn.disabled = state.running || !state.results.some(r => r.questions.length); }

    // 恢复上次保存的结果（刷新 / 关闭后继续）
    try {
      const saved = JSON.parse(localStorage.getItem(storeKey) || 'null');
      if (saved && Array.isArray(saved.results)) {
        state.results = saved.results;
        state.failed = Array.isArray(saved.failed) ? saved.failed : [];
        state.doneKids = new Set(saved.doneKids || []);
        if (saved.course) courseInput.value = saved.course;
        if (state.results.length) {
          logLine(`已恢复上次结果：${state.results.length} 节，共 ${totalQuestions()} 题（重新开始时会跳过已完成的节；想全部重来可点「清空结果」）`);
        }
      }
    } catch { /* 忽略 */ }
    updateCount();
    refreshExportButton();
    if (state.results.length) progressEl.textContent = `已有 ${state.results.length} 节 / ${totalQuestions()} 题`;

    // ---------- 事件 ----------
    launch.addEventListener('click', () => { panel.hidden = !panel.hidden; });
    panel.querySelector('.close').addEventListener('click', () => { panel.hidden = true; });
    listBox.addEventListener('change', updateCount);
    $('#stxp-batch-all').addEventListener('click', () => { for (const el of listBox.querySelectorAll('input')) el.checked = true; updateCount(); });
    $('#stxp-batch-none').addEventListener('click', () => { for (const el of listBox.querySelectorAll('input')) el.checked = false; updateCount(); });
    exportBtn.addEventListener('click', () => downloadBatch(true));
    $('#stxp-batch-reset').addEventListener('click', () => {
      if (state.running) return;
      state.results = []; state.failed = []; state.doneKids.clear(); state.logs = [];
      logEl.textContent = ''; logEl.hidden = true;
      progressEl.textContent = '就绪'; barEl.value = 0; barEl.max = 1;
      clearStore(); updateCount(); refreshExportButton();
      toast('已清空本次提取结果');
    });
    $('#stxp-batch-copy-diag').addEventListener('click', () => {
      const diag = {
        时间: new Date().toISOString(), url: location.href, ctx,
        目录数量: toc.length, 已选: selectedKids().length,
        完成节数: state.doneKids.size, 结果: state.results.map(r => ({ 节: r.title, 题数: r.questions.length })),
        失败: state.failed.slice(0, 30), 日志尾部: state.logs.slice(-40)
      };
      if (setClipboard(JSON.stringify(diag, null, 2))) toast('诊断信息已复制');
      else toast('复制失败，请手动复制日志');
    });
    startBtn.addEventListener('click', () => { runBatch().catch(err => { console.error(err); finishWithError(err); }); });
    stopBtn.addEventListener('click', () => { state.stopRequested = true; progressEl.textContent = '正在停止…'; });

    function finishWithError(err) {
      state.running = false;
      startBtn.disabled = false; stopBtn.disabled = true;
      progressEl.textContent = `出错：${err.message}`;
      logLine(`出错：${err.message}`);
      refreshExportButton();
    }

    function courseNameNow() { return courseInput.value.trim() || pageCourseName() || '学习通课程'; }

    function batchPayload() {
      const course = courseNameNow();
      const exportedAt = new Date().toISOString();
      const skipEssay = skipEssayBox.checked;
      const banks = [];
      for (const r of state.results) {
        const questions = (r.questions || []).filter(q => q && q.stem && (!skipEssay || q.type !== 'essay'));
        if (!questions.length) continue;
        const missing = questions.filter(q => q.answerMissing).map(q => q.number);
        const warnings = missing.length ? [`第 ${missing.join('、')} 题未提取到标准答案；网站将按自评题处理。`] : [];
        banks.push({ schema: 'stxp-bank/v1', exportedAt, source: { name: '学习通', mode: 'chapter-batch' }, course, chapter: r.title, questions, warnings });
      }
      return { schema: 'stxp-batch/v1', exportedAt, course, source: { name: '学习通', mode: 'chapter-batch' }, banks };
    }

    function downloadBatch(manual) {
      const payload = batchPayload();
      if (!payload.banks.length) { toast('还没有可导出的题目'); return; }
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `刷题通关-${payload.course}-整章题库.json`.replace(/[\\/:*?"<>|]/g, '_');
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      toast(manual ? `已下载：${payload.banks.length} 节，共 ${payload.banks.reduce((n, b) => n + b.questions.length, 0)} 题` : '提取完成，已自动下载 JSON 合集');
    }

    async function runBatch() {
      if (state.running) return;
      const kids = selectedKids().filter(kid => !state.doneKids.has(kid));
      if (!kids.length) {
        if (state.results.some(r => r.questions.length)) { toast('所选小节都已完成，可直接下载 JSON 合集'); downloadBatch(true); }
        else toast('请至少选择一个小节');
        return;
      }
      const freshCtx = readCtx();
      if (!freshCtx.courseid || !freshCtx.clazzid) { logLine('未读取到 courseId / clazzid，请刷新学习通页面后重试'); toast('缺少课程参数，请刷新页面'); return; }
      state.running = true; state.stopRequested = false;
      startBtn.disabled = true; stopBtn.disabled = false; exportBtn.disabled = true;
      logEl.hidden = false;
      logLine(`开始：共 ${kids.length} 节待读取（课程 ${freshCtx.courseid || '?'}）`);
      let processed = 0;
      for (const kid of kids) {
        if (state.stopRequested) break;
        const sec = toc.find(t => t.kid === kid);
        if (!sec) continue;
        processed += 1;
        progressEl.textContent = `[${processed}/${kids.length}] ${sec.title}`;
        barEl.max = kids.length; barEl.value = processed - 1;
        logLine(`[${processed}/${kids.length}] ${sec.title}`);
        try {
          state.failed = state.failed.filter(f => f.kid !== kid);
          const cards = await fetchChapterCards(freshCtx, kid);
          const works = [...cards.works.values()];
          if (!works.length) {
            logLine('  本节没有章节测验，跳过');
            state.doneKids.add(kid);
            saveStore(); updateCount(); refreshExportButton();
            if (processed < kids.length && !state.stopRequested) await sleep(500 + Math.random() * 500);
            continue;
          }
          let chapterQuestions = [];
          let sectionFailed = false;
          for (const work of works) {
            if (state.stopRequested) break;
            try {
              const qs = await fetchWorkQuestions(freshCtx, cards.host, cards.defaults, kid, work);
              chapterQuestions.push(...qs);
              logLine(`  测验 ${String(work.wid).slice(-6)}：${qs.length} 题`);
            } catch (err) {
              logLine(`  测验 ${String(work.wid).slice(-6)} 失败：${err.message}`);
              state.failed.push({ kid, section: sec.title, work: work.wid, message: err.message });
              sectionFailed = true;
            }
            await sleep(250 + Math.random() * 350);
          }
          // 同一节内按题干+选项去重（同题多次出现只留一道）
          const seen = new Set();
          chapterQuestions = chapterQuestions.filter(q => {
            const sig = `${q.type}|${q.stem}|${(q.options || []).map(o => `${o.key}:${o.text}`).join('|')}`;
            if (seen.has(sig)) return false;
            seen.add(sig); return true;
          });
          const prevIndex = state.results.findIndex(r => r.kid === kid);
          const entry = { kid, title: sec.title, questions: chapterQuestions };
          if (chapterQuestions.length) {
            if (prevIndex >= 0) state.results[prevIndex] = entry; else state.results.push(entry);
          } else if (prevIndex >= 0) {
            state.results.splice(prevIndex, 1);
          }
          // 有测验失败的节不算完成：再次点「开始」只重试这些节
          if (!sectionFailed) state.doneKids.add(kid);
          logLine(`  本节共收集 ${chapterQuestions.length} 题${sectionFailed ? '（有测验失败，再次点「开始」只重试失败的节）' : ''}`);
        } catch (err) {
          logLine(`  读取失败：${err.message}`);
          state.failed = state.failed.filter(f => f.kid !== kid);
          state.failed.push({ kid, section: sec.title, message: err.message });
        }
        saveStore();
        updateCount();
        refreshExportButton();
        if (processed < kids.length && !state.stopRequested) await sleep(500 + Math.random() * 500);
      }
      state.running = false;
      startBtn.disabled = false; stopBtn.disabled = true;
      barEl.value = barEl.max;
      const payload = batchPayload();
      const total = payload.banks.reduce((n, b) => n + b.questions.length, 0);
      if (state.stopRequested) {
        progressEl.textContent = `已停止：已完成 ${state.doneKids.size} 节，共 ${total} 题（可稍后继续或直接下载）`;
        logLine(progressEl.textContent);
      } else if (total) {
        progressEl.textContent = `完成：${payload.banks.length} 节，共 ${total} 题${state.failed.length ? `；${state.failed.length} 个测验读取失败（再点「开始」只重试失败的节）` : ''}`;
        logLine(progressEl.textContent);
        downloadBatch(false);
      } else {
        progressEl.textContent = `没有提取到题目${state.failed.length ? `（${state.failed.length} 项失败，可点「复制诊断」发我）` : ''}`;
        logLine(progressEl.textContent);
      }
      if (state.failed.length) {
        const first = state.failed[0];
        logLine(`失败示例：${first.section}${first.message ? `（${first.message}）` : ''}`);
      }
      refreshExportButton();
    }
  }

  if (parseToc().length) {
    boot();
  } else {
    // 目录可能是异步渲染的，最多等待 15 秒
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      if (parseToc().length) { clearInterval(timer); boot(); }
      else if (tries >= 30) clearInterval(timer);
    }, 500);
  }
})();
