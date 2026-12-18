// ==UserScript==
// @name         学习通作业题库提取（刷题通关）
// @namespace    stxp
// @version      1.2.0
// @description  读取当前已登录学习通页面中可见的作业题目并在本机导出 JSON
// @match        *://*.chaoxing.com/*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_setClipboard
// ==/UserScript==

(function () {
  'use strict';
  const root = document;
  const selectors = {
    stem: '[data-role="stem"],.question-stem,.questionStem,.question-content,.qtContent,.mark_name,.fontLabel,.subject-title,.subject',
    options: '.Zy_ulTop.qtDetail>li,.Zy_ulTop>li,.answerBg,.option-list>li,.mark_letter.qtDetail>li,.mark_letter>li,.options>li,li[role="option"],li[role="radio"],li[role="checkbox"]',
    correct: '.mark_answer .mark_key .colorGreen .stuAnswerContent,.mark_answer .mark_key .colorGreen,.newAnswerBx .correctAnswerBx .answerCon,.newAnswerBx .correctAnswer .answerCon,.correctAnswerBx .answerCon,.correctAnswerBx .correctAnswer,.correctAnswerContent,.correct-answer,.rightAnswer,[data-role="correct-answer"]',
    mine: '.mark_answer .mark_key .colorDeep .stuAnswerContent,.mark_answer .mark_key .colorDeep,.newAnswerBx .myAnswerBx .answerCon,.newAnswerBx .myAllAnswerBx .myAnswerBx,.myAnswerBx .answerCon,.myAnswer .answerCon,.myAnswer,.my-answer,[data-role="user-answer"]',
    explanation: '.newAnswerBx .answerKeyBx .answerCon,.answerKeyBx .answerCon,.newAnswerBx .analysisBx .answerCon,.analysisBx .answerCon,.mark_answer .mark_analysis,.mark_answer .analysis,.analysisDiv .qtAnalysis,.analysisDiv .analysis,.qtAnalysis,.answerAnalysis,.analysisContent,.answer-analysis,[data-role="analysis"]'
  };
  const clean = el => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const firstText = (scope, selector, labels = /^(正确答案|标准答案|参考答案|答案解析|解析|我的答案)\s*[:：]?\s*/i) => {
    for (const el of scope.querySelectorAll(selector)) { const t = clean(el).replace(labels, '').trim(); if (t) return t; }
    return '';
  };
  function containers() {
    const all = [...root.querySelectorAll('.TiMu,.questionLi,.mark_item,.singleQuesId')];
    return all.filter(el => !all.some(other => other !== el && el.contains(other) && other.matches('.TiMu,.questionLi,.singleQuesId')))
      .filter((el, i, arr) => arr.indexOf(el) === i && (el.matches('.TiMu,.questionLi,.singleQuesId') || el.querySelector('.questionLi,.TiMu,.singleQuesId')))
      .flatMap(el => el.matches('.mark_item') ? [...el.querySelectorAll('.questionLi,.TiMu,.singleQuesId')] : [el])
      .filter((el, i, arr) => arr.indexOf(el) === i);
  }
  function parseType(box, hint) {
    const text = `${box.getAttribute('typeName') || ''} ${box.getAttribute('data-type-name') || ''} ${hint} ${clean(box.querySelector('.newZy_TItle,.colorShallow'))}`;
    if (/多选|多项|不定项|multiple/i.test(text)) return 'multiple';
    // 匹配题 / 配伍题 / 连线题：标准答案通常是多个选项字母，先按多选导入以支持勾选全部正确字母
    if (/匹配|配伍|连线|配对/.test(text)) return 'multiple';
    if (/判断|是非|true or false/i.test(text)) return 'judge';
    if (/填空|完形|fill blank/i.test(text)) return 'fill';
    if (/简答|问答|论述|计算|名词解释|主观/i.test(text)) return 'essay';
    if (/单选|单项|选择|single/i.test(text)) return 'single';
    if (box.querySelector('input[type="checkbox"],li[role="checkbox"]')) return 'multiple';
    if (box.querySelector('textarea,[contenteditable="true"]')) return 'essay';
    const options = [...box.querySelectorAll(selectors.options)];
    if (options.length === 2 && options.every(o => /^(对|错|正确|错误|√|×|true|false)$/i.test(clean(o).replace(/^[A-D][.、．]\s*/, '')))) return 'judge';
    return options.length ? 'single' : 'essay';
  }
  function parseAnswerText(text, type, options) {
    if (['single','multiple','judge'].includes(type)) {
      if (type === 'judge') { if (/^(对|正確|正确|√|T|true)$/i.test(text)) return ['A']; if (/^(错|錯|错误|×|F|false)$/i.test(text)) return ['B']; }
      const letters = text.toUpperCase().match(/[A-Z]/g)?.filter(k => options.some(o => o.key === k));
      if (letters?.length) return [...new Set(letters)].sort();
      const matched = options.filter(o => text.includes(o.text)).map(o => o.key);
      return matched.length ? [...new Set(matched)].sort() : [];
    }
    return text ? [text] : [];
  }
  function extractQuestion(box, index) {
    const hint = box.closest('.aiArea')?.querySelector('.newTestType,.type_tit')?.innerText || box.previousElementSibling?.innerText || '';
    const type = parseType(box, hint);
    // 匹配 / 配伍 / 连线题：标准答案通常是多个选项字母，导入为多选并在界面给出提示
    const matching = /匹配|配伍|连线|配对/.test(`${box.getAttribute('typeName') || ''} ${box.getAttribute('data-type-name') || ''} ${hint} ${clean(box.querySelector('.newZy_TItle,.colorShallow'))}`);
    let stemEl = box.querySelector(selectors.stem);
    if (!stemEl) stemEl = box.querySelector('.Zy_TItle,.question-title,h3');
    let stem = clean(stemEl).replace(/^\s*\d+[.、．)]\s*/, '').replace(/【[^】]*题】/g, '').replace(/\([^)]*题[^)]*\)/g, '').trim();
    const options = [...box.querySelectorAll(selectors.options)].filter(el => !el.querySelector(selectors.options));
    const normalizedOptions = options.map((el, i) => {
      const raw = clean(el), key = el.querySelector('.num_option[data]')?.getAttribute('data') || el.querySelector('.option-letter')?.textContent?.trim() || raw.match(/^([A-H])\s*[.、．)]/)?.[1] || String.fromCharCode(65 + i);
      return { key: String(key).toUpperCase(), text: raw.replace(new RegExp(`^${key}\\s*[.、．)]\\s*`), '').trim() };
    });
    let correctText = firstText(box, selectors.correct);
    if (type === 'fill') {
      const blanks = [...box.querySelectorAll('.mark_answer .mark_fill.colorGreen dd')].map(clean).filter(Boolean);
      if (blanks.length) correctText = blanks.join(' | ');
    }
    const myText = firstText(box, selectors.mine);
    const status = [...box.querySelectorAll('[class*="marking_"],[aria-label],[data-result]')].map(el => `${el.className?.baseVal || el.className || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-result') || ''}`.toLowerCase()).join(' ');
    const clearlyCorrect = /marking_dui(?:_true)?|icon_dui|答案正确|data-result\s+correct/.test(status) && !/marking_cuo|marking_bandui|wrong|error|fail|答案错误/.test(status);
    let answer = correctText ? parseAnswerText(correctText, type, normalizedOptions) : [];
    const inferred = !answer.length && clearlyCorrect && !!myText;
    if (inferred) answer = parseAnswerText(myText, type, normalizedOptions);
    const answerMissing = type !== 'essay' && answer.length === 0;
    const explanation = firstText(box, selectors.explanation);
    const htmlFrom = el => {
      if (!el) return '';
      const copy = el.cloneNode(true);
      copy.querySelectorAll('script,style,iframe,object,embed,button,input,textarea,select').forEach(n => n.remove());
      for (const node of copy.querySelectorAll('*')) for (const attr of [...node.attributes]) {
        if (/^on/i.test(attr.name) || !['src','alt','title','href','class'].includes(attr.name) || (['href','src'].includes(attr.name) && /^\s*javascript:/i.test(attr.value))) node.removeAttribute(attr.name);
      }
      return copy.innerHTML;
    };
    const stemHtml = htmlFrom(stemEl);
    const imgs = [...(stemEl || box).querySelectorAll('img')].map(img => img.src).filter(Boolean);
    return { number: index + 1, type, rawType: type, ...(matching ? { matching: true } : {}), stem, ...(stemHtml ? { stemHtml } : {}), options: normalizedOptions, answer, answerText: correctText || (inferred ? myText : ''), answerInferred: inferred, answerMissing, explanation, images: imgs };
  }
  const qs = containers().map(extractQuestion).filter(q => q.stem);
  if (!qs.length || window.top !== window.self && !root.querySelector('.TiMu,.questionLi,.singleQuesId')) return;
  const css = '#stxp-launch{position:fixed;right:18px;bottom:18px;z-index:2147483647;border:0;border-radius:999px;background:#0f766e;color:#fff;padding:13px 18px;font:600 15px system-ui;box-shadow:0 5px 22px #0003}#stxp-panel{position:fixed;right:18px;bottom:76px;z-index:2147483647;width:min(390px,calc(100vw - 36px));max-height:75vh;overflow:auto;background:#fff;color:#173530;border:1px solid #d8e5df;border-radius:18px;padding:18px;box-shadow:0 12px 40px #0003;font:14px system-ui}#stxp-panel[hidden]{display:none}#stxp-panel input{width:100%;box-sizing:border-box;padding:9px;margin:4px 0 10px;border:1px solid #ccd8d4;border-radius:8px}#stxp-panel button{background:#0f766e;color:white;border:0;border-radius:8px;padding:10px;margin:6px 6px 0 0;font:600 14px system-ui}#stxp-panel .stxp-muted{color:#61736e}';
  if (typeof GM_addStyle === 'function') GM_addStyle(css); else { const s = document.createElement('style'); s.textContent = css; document.head.append(s); }
  const launch = document.createElement('button'); launch.id = 'stxp-launch'; launch.textContent = '导出题库'; document.body.append(launch);
  const panel = document.createElement('section'); panel.id = 'stxp-panel'; panel.hidden = true;
  const title = document.title.replace(/\s+/g, ' ').trim();
  const essayCount = qs.filter(q => q.type === 'essay').length;
  panel.innerHTML = `<h2>导出已打开的作业</h2><p class="stxp-muted">${qs.length} 题（其中作文 / 简答类 ${essayCount} 题）；未识别标准答案 ${qs.filter(q => q.answerMissing).length} 题。数据只在本机生成，不会上传。</p><label>课程名<input id="stxp-course" value=""></label><label>作业/章节名<input id="stxp-chapter" value=""></label><label><input id="stxp-skip-essay" type="checkbox" style="width:auto"> 跳过作文 / 简答类主观题（不导出）</label><label><input id="stxp-images" type="checkbox" style="width:auto"> 将可访问图片转为 Base64（会增大文件）</label><p class="stxp-muted">预览：${qs.slice(0,3).map(q => `${q.number}. ${q.stem}`).join('<br>')}</p><button id="stxp-copy">复制 JSON</button><button id="stxp-download">下载 JSON</button><button id="stxp-close">关闭</button>`;
  document.body.append(panel);
  const course = panel.querySelector('#stxp-course'), chapter = panel.querySelector('#stxp-chapter');
  const skipEssayBox = panel.querySelector('#stxp-skip-essay');
  skipEssayBox.checked = localStorage.getItem('stxp-skip-essay') !== '0';
  skipEssayBox.onchange = () => localStorage.setItem('stxp-skip-essay', skipEssayBox.checked ? '1' : '0');
  course.value = localStorage.getItem('stxp-course') || document.querySelector('.courseName,.course-name,[class*="courseName"]')?.textContent?.trim() || '学习通课程';
  chapter.value = document.querySelector('.workName,.taskName,.title,.bread-crumb li:last-child')?.textContent?.trim() || title || '已完成作业';
  async function build() {
    const picked = skipEssayBox.checked ? qs.filter(q => q.type !== 'essay') : qs;
    if (!picked.length) { alert('这一页除了作文 / 简答类主观题外没有可导出的题目。取消勾选「跳过作文 / 简答类主观题」可以导出全部。'); return null; }
    const data = { schema: 'stxp-bank/v1', exportedAt: new Date().toISOString(), source: { name: '学习通', title, url: location.href }, course: course.value.trim() || '学习通课程', chapter: chapter.value.trim() || '作业', questions: structuredClone(picked), warnings: [] };
    if (panel.querySelector('#stxp-images').checked) {
      for (const q of data.questions) if (q.stemHtml) for (const img of q.images || []) {
        try {
          const response = await fetch(img, { credentials: 'include' });
          if (!response.ok) throw new Error('图片不可访问');
          const blob = await response.blob(), dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(blob); });
          q.stemHtml = q.stemHtml.replaceAll(img, String(dataUrl)); q.images = q.images.map(src => src === img ? String(dataUrl) : src);
        } catch { data.warnings.push(`第 ${q.number} 题有图片无法转换为 Base64：${img}`); }
      }
    }
    const missing = picked.filter(q => q.answerMissing).map(q => q.number);
    if (missing.length) data.warnings.push(`第 ${missing.join('、')} 题未提取到标准答案；网站将按自评题处理。`);
    if (document.querySelector('#cxSecretStyle,.font-cxsecret')) data.warnings.push('检测到字体加密，部分文字可能乱码。');
    localStorage.setItem('stxp-course', data.course);
    return JSON.stringify(data, null, 2);
  }
  launch.addEventListener('click', () => { panel.hidden = !panel.hidden; });
  panel.querySelector('#stxp-close').onclick = () => { panel.hidden = true; };
  panel.querySelector('#stxp-copy').onclick = async () => { const json = await build(); if (!json) return; try { if (typeof GM_setClipboard === 'function') GM_setClipboard(json); else await navigator.clipboard.writeText(json); alert('JSON 已复制，可粘贴到平板上的刷题通关。'); } catch { alert('复制失败，请使用下载 JSON。'); } };
  panel.querySelector('#stxp-download').onclick = async () => { const json = await build(); if (!json) return; const blob = new Blob([json], { type: 'application/json;charset=utf-8' }), a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `学习通-${course.value}-${chapter.value}.json`.replace(/[\\/:*?"<>|]/g, '_'); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); };
})();
