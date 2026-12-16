import { normalizeBank, normalizeQuestion, gradeQuestion, sampleQuestions, createChapterRun, answerChapter, sanitizeHtml } from './core.js';
import { readAll, writeAll, DEFAULTS } from './store.js';
import { demoBank } from './demo-data.js';
import { translateQuestion } from './ai.js';

const app = document.querySelector('#app'), toastEl = document.querySelector('#toast'), fileInput = document.querySelector('#file-import');
let data = structuredClone(DEFAULTS), play = null, toastTimer;
const id = prefix => `${prefix}_${crypto.randomUUID?.() || Math.random().toString(36).slice(2)}`;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const route = () => location.hash.slice(1) || '/';
const findCourse = cid => data.banks.find(c => c.id === cid);
const findChapter = (cid, chid) => findCourse(cid)?.chapters.find(ch => ch.id === chid);
const allQuestions = () => data.banks.flatMap(c => c.chapters.flatMap(ch => ch.questions.map(q => ({...q, courseId:c.id, courseName:c.name, chapterId:ch.id, chapterName:ch.name}))));
const progressKey = (cid, chid) => `${cid}|${chid}`;
function notify(message) { toastEl.textContent = message; toastEl.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600); }
function playTone(correct) {
  if (!data.settings.sound) return;
  try {
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    const context = new Audio(), oscillator = context.createOscillator(), gain = context.createGain();
    oscillator.frequency.value = correct ? 660 : 220; gain.gain.value = 0.045;
    oscillator.connect(gain); gain.connect(context.destination); oscillator.start(); oscillator.stop(context.currentTime + 0.12);
    oscillator.onended = () => context.close();
  } catch { /* audio is an optional cue */ }
}
function go(path) { location.hash = path; }
function nav(active) { return `<nav class="nav" aria-label="主导航">${[['/','首页','⌂'],['/wrong','错题','↺'],['/random','随机','✦'],['/exam','考试','▤'],['/settings','设置','⚙']].map(([r,n,i])=>`<button class="${active===r?'active':''}" data-go="${r}"><span>${i}</span><br>${n}</button>`).join('')}</nav>`; }
function header(sub='本地题库 · 离线可用') { return `<header class="topbar"><div class="brand"><div class="brand-mark">刷</div><div><h1>刷题通关</h1><p>${esc(sub)}</p></div></div><button class="secondary" data-go="/settings">备份</button></header>`; }
function questionCounts() { return data.banks.reduce((n,c)=>n+c.chapters.reduce((m,ch)=>m+ch.questions.length,0),0); }
function masterCount() { return Object.values(data.progress).reduce((n,p)=>n+Object.keys(p.mastery||{}).length,0); }
function renderHome() {
  const active = route(), questions = questionCounts(), chapters = data.banks.reduce((n,c)=>n+c.chapters.length,0);
  const cards = data.banks.map(c=>`<article class="card"><div class="card-top"><span class="pill">${c.demo?'示例课程':'课程'}</span><span class="muted small">${c.chapters.length} 个作业</span></div><h3>${esc(c.name)}</h3><p>${c.chapters.reduce((n,ch)=>n+ch.questions.length,0)} 道题 · 最近导入 ${new Date(c.updatedAt||c.createdAt).toLocaleDateString('zh-CN')}</p><button class="primary" data-course="${c.id}">打开课程</button> ${c.demo?`<button class="secondary" data-delete-course="${c.id}">删除示例</button>`:''}</article>`).join('');
  app.innerHTML = `${header()}<section class="hero"><span class="eyebrow">Study · Review · Clear</span><h2>把复习变成一场通关游戏</h2><p>导入你在电脑浏览器中已经打开的学习通作业题库，在平板上空白作答、即时反馈，离线也能继续练习。</p><div class="actions"><button class="primary" data-import>导入题库</button><button class="secondary" data-demo>加载示例题库</button><button class="secondary" data-paste>粘贴 JSON</button></div></section><section class="stats"><div class="stat"><strong>${data.banks.length}</strong><span>门课程</span></div><div class="stat"><strong>${chapters}</strong><span>个作业</span></div><div class="stat"><strong>${questions}</strong><span>道题目</span></div><div class="stat"><strong>${data.wrong.length}</strong><span>道错题</span></div></section><div class="section-head"><h2>我的课程</h2><span class="muted">掌握 ${masterCount()} 题</span></div>${cards?`<div class="grid">${cards}</div>`:`<section class="panel empty"><div class="emoji">📚</div><h2>题库还在等你</h2><p class="muted">电脑安装油猴脚本，在已登录的学习通作业页面导出题库，再传到这里导入。</p><div class="actions" style="justify-content:center"><button class="primary" data-import>选择 JSON 文件</button><button class="secondary" data-paste>粘贴 JSON</button><button class="secondary" data-go="/help">查看使用步骤</button></div></section>`}<dialog id="paste-dialog"><h2>粘贴题库 JSON</h2><textarea id="paste-json" class="field" rows="12" placeholder="粘贴油猴脚本导出的 stxp-bank/v1 JSON"></textarea><div class="actions"><button class="primary" data-paste-import>校验并导入</button><button class="secondary" data-paste-close>取消</button></div></dialog>${nav(active)}`;
}
function renderCourse(cid) {
  const course = findCourse(cid); if (!course) return go('/');
  const rows = course.chapters.map(ch=>{ const p=data.progress[progressKey(cid,ch.id)]||{}; const wrong=data.wrong.filter(w=>w.courseId===cid&&w.chapterId===ch.id).length;
    const translatable=ch.questions.filter(q=>/[A-Za-z]{2}/.test(q.stem)||q.options.some(o=>/[A-Za-z]{2}/.test(o.text))).length, translated=ch.questions.filter(q=>q.translation?.stem).length;
    return `<div class="chapter"><div><h3>${esc(ch.name)}</h3><span class="muted small">${ch.questions.length} 题 · 已掌握 ${Object.keys(p.mastery||{}).length}/${ch.questions.length} · ${wrong} 道错题 · 已翻译 ${translated}/${translatable}</span>${p.cleared?`<div class="pill" style="margin-top:7px">已通关 ${'★'.repeat(p.bestStars||0)}</div>`:''}</div><div class="actions"><button class="primary" data-play="chapter" data-cid="${cid}" data-chid="${ch.id}">开始闯关</button><button class="secondary" data-play="random-chapter" data-cid="${cid}" data-chid="${ch.id}">随机练习</button><button class="secondary" data-translate="${ch.id}" data-cid="${cid}">联网翻译</button></div></div>`;
  }).join('');
  app.innerHTML = `${header(course.name)}<button class="secondary" data-go="/">← 返回课程</button><section class="panel" style="margin-top:16px"><span class="eyebrow">课程题库</span><div class="toolbar"><h2>${esc(course.name)}</h2><button class="secondary" data-rename-course="${cid}">修改课程名</button></div><p class="muted">${course.chapters.length} 个作业 · ${course.chapters.reduce((n,ch)=>n+ch.questions.length,0)} 道题</p><div class="section-head"><h2>章节与作业</h2></div>${rows||'<p class="muted">还没有作业题目。</p>'}</section>${nav('')}`;
}
function begin(mode, {cid, chid, items, duration=0}={}) {
  let qs = items || (chid ? findChapter(cid,chid)?.questions.map(q=>({...q,courseId:cid,chapterId:chid})) : allQuestions());
  if (!qs?.length) return notify('当前范围没有可练习的题目。');
  if (mode==='exam') qs=qs.filter(q=>['single','multiple','judge','fill'].includes(q.type)&&!q.answerMissing);
  if (!qs.length) return notify('当前范围没有可自动判分的题目。');
  play = { mode, cid, chid, questions: mode==='chapter'?[...qs]:sampleQuestions(qs,qs.length), index:0, selected:[], submitted:false, responses:Array(qs.length).fill(null), correctCount:0, wrongCount:0, timer:duration?Date.now()+duration*60000:0 };
  if(mode==='chapter') play.run=createChapterRun(play.questions);
  if(mode==='wrong') play.questions=qs;
  go('/play');
}
function responseText(q, response) {
  if (response == null) return '未作答';
  if (['single','multiple','judge'].includes(q.type)) return (Array.isArray(response)?response:[response]).map(k=>`${k}${q.options.find(o=>o.key===k)?.text?'. '+q.options.find(o=>o.key===k).text:''}`).join('、')||'未作答';
  return Array.isArray(response)?response.join(' / '):String(response);
}
function renderPlay() {
  if(!play) return go('/');
  const q=play.mode==='chapter'?(play.answeredQuestion||play.run.queue[play.run.cursor]):play.questions[play.index];
  if(!q) return finishPlay();
  const total=play.mode==='chapter'?play.run.queue.length:play.questions.length, index=play.mode==='chapter'?(play.answeredQuestion?play.run.cursor-1:play.run.cursor):play.index;
  const multi=q.type==='multiple', choice=['single','multiple','judge'].includes(q.type), value=play.selected;
  const answered=play.submitted, result=play.result;
  const options=choice?q.options.map(o=>{let cls='option';if(value.includes(o.key))cls+=' selected';if(answered&&!result?.needsSelfRating){if((q.answer||[]).includes(o.key))cls+=' correct';else if(value.includes(o.key))cls+=' incorrect';}return `<button class="${cls}" data-option="${esc(o.key)}" ${answered?'disabled':''}><span class="option-key">${esc(o.key)}</span><span>${esc(o.text)}</span>${answered&&q.answerInferred&&(q.answer||[]).includes(o.key)?'<span class="small">推断</span>':''}</button>`}).join(''):
    q.type==='fill'?Array.from({length:Math.max(1,q.answer?.length||1)},(_,i)=>`<input class="fill-input" data-fill="${i}" ${answered?'disabled':''} value="${esc(play.selected[i]||'')}" placeholder="第 ${i+1} 空" autocomplete="off">`).join(''):`<p class="feedback neutral">主观题请自行作答，再选择是否掌握。</p><textarea class="field" rows="4" data-essay ${answered?'disabled':''} placeholder="可在这里记录你的思路"></textarea>`;
  const score=play.mode==='chapter'?play.run.score:0, hp=play.mode==='chapter'?play.run.hp:0;
  app.innerHTML=`${header(play.mode==='exam'?'模拟考试':play.mode==='chapter'?'章节闯关':play.mode==='wrong'?'错题重练':'随机练习')}<div class="toolbar"><button class="secondary" data-exit>退出</button><span>第 ${index+1} / ${total} 题</span>${play.mode==='chapter'?`<span class="heart">${'♥'.repeat(Math.max(0,hp))}${'♡'.repeat(Math.max(0,3-hp))}</span><span>连击 ${play.run.combo} · ${score} 分</span>`:play.mode==='exam'?`<span id="exam-clock"></span>`:`<span>正确 ${play.correctCount}</span>`}</div><div class="progress-track"><span style="width:${Math.min(100,(index+1)/Math.max(total,1)*100)}%"></span></div><section class="question-card"><div class="q-meta"><span class="pill">${esc(q.rawType||q.type)}</span><span>题目 ${index+1}</span></div><div class="q-stem">${q.stemHtml?sanitizeHtml(q.stemHtml):esc(q.stem)}</div>${options}${answered?play.mode==='exam'?'':`<div class="feedback ${result?.needsSelfRating?'neutral':result?.correct?'good':'bad'}"><strong>${result?.needsSelfRating?'自我评估':result?.correct?'回答正确':'回答错误'}</strong>${result?.needsSelfRating?`<p>参考答案：${esc(q.referenceAnswer||q.answerText||'页面未提供标准答案')}</p><p>你掌握了吗？</p><button class="primary" data-rate="yes">掌握了</button> <button class="secondary" data-rate="no">还不熟</button>`:`<p>正确答案：${esc(q.answerText||((q.answer||[]).map(a=>q.options?.find(o=>o.key===a)?.text?`${a}. ${q.options.find(o=>o.key===a).text}`:a).join('、'))||'暂无')}</p><p>${esc(q.explanation||'暂无解析')}</p>`}${q.translation?.stem?`<div class="translation"><strong>中文翻译</strong><p>${esc(q.translation.stem)}</p>${q.options?.length?`<ul>${q.options.map(o=>`<li><strong>${esc(o.key)}.</strong> ${esc(q.translation.options?.[o.key]||'暂无翻译')}</li>`).join('')}</ul>`:''}</div>`:''}${q.answerInferred?'<p>标准答案根据本题“答对”状态推断，请核对。</p>':''}</div>`:''}</section><div class="toolbar">${play.mode==='exam'?`<button class="secondary" data-prev ${index===0?'disabled':''}>上一题</button><button class="secondary" data-card>答题卡</button><button class="primary" data-next>下一题</button><button class="danger" data-submit-exam>交卷</button>`:answered?`<button class="primary" data-next>${index>=total-1?'查看结果':'下一题'}</button>`:`<button class="primary" data-confirm>确定</button>`}</div>${play.mode==='exam'&&play.cardOpen?`<div class="answer-grid">${play.questions.map((_,i)=>`<button class="${play.responses[i]!==null?'done':''}" data-jump="${i}">${i+1}</button>`).join('')}</div>`:''}${nav('')}`;
  if(play.mode==='exam') updateClock();
}
function captureResponse() {
  const q=play.mode==='chapter'?play.run.queue[play.run.cursor]:play.questions[play.index];
  if(['single','multiple','judge'].includes(q.type)) return [...play.selected];
  if(q.type==='fill') return [...app.querySelectorAll('[data-fill]')].map(el=>el.value.trim());
  return app.querySelector('[data-essay]')?.value||'';
}
async function record(q,response,correct) {
  const now=Date.now(), key=`${q.courseId||play.cid}|${q.chapterId||play.chid}|${q.id}`;
  const isWrong=!correct;
  if(isWrong){ const entry=data.wrong.find(w=>w.key===key); if(entry){entry.count++;entry.lastAt=now;entry.lastAnswer=response;}else data.wrong.push({key,courseId:q.courseId||play.cid,chapterId:q.chapterId||play.chid,questionId:q.id,count:1,lastAt:now,lastAnswer:response}); }
  if(correct){const pkey=progressKey(q.courseId||play.cid,q.chapterId||play.chid);data.progress[pkey]??={mastery:{}};data.progress[pkey].mastery[q.id]=true;}
  if(play.mode==='wrong'&&correct)data.wrong=data.wrong.filter(w=>w.key!==key);
  await writeAll(data);
}
async function confirmAnswer() {
  const q=play.mode==='chapter'?play.run.queue[play.run.cursor]:play.questions[play.index], response=captureResponse();
  if((q.type!=='essay'&&response==='')||Array.isArray(response)&&response.every(v=>!v)) return notify('请先作答，再点击确定。');
  play.selected=Array.isArray(response)?response:[]; play.response=response;
  play.result=gradeQuestion(q,response); play.submitted=true;
  if(play.mode==='exam'){play.responses[play.index]=response; renderPlay();return;}
  if(play.result.needsSelfRating){renderPlay();return;}
  applyAnswered(q,response,play.result.correct);
}
async function applyAnswered(q,response,correct){
  playTone(correct);
  if(correct)play.correctCount++;else play.wrongCount++;
  if(play.mode==='chapter'){
    await record(q,response,correct);
    answerChapter(play.run,q,correct);play.answeredQuestion=q;
    if(play.run.finished)await saveChapterResult();
    renderPlay();return;
  }
  await record(q,response,correct);renderPlay();
}
async function saveChapterResult(){
  const pkey=progressKey(play.cid,play.chid), old=data.progress[pkey]||{}, run=play.run;
  data.progress[pkey]={...old,cleared:run.outcome==='cleared'||Boolean(old.cleared),bestStars:Math.max(old.bestStars||0,run.stars||0),bestScore:Math.max(old.bestScore||0,run.score),bestCombo:Math.max(old.bestCombo||0,run.bestCombo),attempts:(old.attempts||0)+1,lastPlayedAt:Date.now(),mastery:{...(old.mastery||{}),...Object.fromEntries([...run.clearedIds].map(x=>[x,true]))}};
  await writeAll(data);
}
async function rateSelf(yes){
  const q=play.mode==='chapter'?play.run.queue[play.run.cursor]:play.questions[play.index], correct=!!yes;
  play.result={needsSelfRating:true,correct};
  if(play.mode==='chapter'){if(!correct)play.result={...play.result,reviewing:true};}
  await record(q,play.response,correct);
  if(play.mode==='chapter'){
    play.correctCount+=correct?1:0;play.wrongCount+=correct?0:1;
    answerChapter(play.run,q,correct);play.answeredQuestion=q;
    if(play.run.finished)await saveChapterResult();
    return renderPlay();
  }
  if(correct)play.correctCount++;else play.wrongCount++;
  if(play.index>=play.questions.length-1)return finishPlay();
  play.index++;play.selected=[];play.submitted=false;play.result=null;renderPlay();
}
function finishPlay(){
  if(play?.mode==='exam') return finishExam(false);
  if(!play)return;
  const passed=play.mode==='chapter'?play.run.outcome==='cleared':true;
  app.innerHTML=`${header('本轮练习已结束')}<section class="panel empty ${passed?'confetti':''}"><div class="emoji">${play.mode==='chapter'?(passed?'🏆':'💪'):'✨'}</div><h2>${play.mode==='chapter'?(passed?'章节通关！':'再接再厉'):'练习完成'}</h2>${play.mode==='chapter'?`<p class="pill">${passed?'★'.repeat(play.run.stars)+'　':''}${play.run.score} 分</p><p class="muted">剩余生命 ${play.run.hp} · 最长连击 ${play.run.bestCombo}</p>`:''}<p>答对 ${play.correctCount} 题 · 需复习 ${play.wrongCount} 题</p><div class="actions" style="justify-content:center"><button class="primary" data-retry>再练一次</button><button class="secondary" data-go="/wrong">查看错题</button><button class="secondary" data-course="${play.cid||''}">返回课程</button></div></section>${nav('')}`;
}
function updateClock(){
  const el=app.querySelector('#exam-clock');if(!el||!play?.timer)return;
  const left=Math.max(0,Math.ceil((play.timer-Date.now())/1000));el.textContent=`剩余 ${Math.floor(left/60)}:${String(left%60).padStart(2,'0')}`;
  if(!left){finishExam(true);return;}setTimeout(()=>{if(route()==='/play'&&play?.mode==='exam')updateClock();},1000);
}
async function finishExam(auto){
  if(!play||play.mode!=='exam')return;
  for(const [i,q] of play.questions.entries()){
    const response=play.responses[i], result=gradeQuestion(q,response??[]);
    if(response==null||!result.correct) await record(q,response??[],false); else await record(q,response,true);
  }
  const correct=play.questions.reduce((n,q,i)=>n+(play.responses[i]!=null&&gradeQuestion(q,play.responses[i]).correct?1:0),0);
  const pct=Math.round(correct/play.questions.length*100), old=play;
  app.innerHTML=`${header('模拟考试结束')}<section class="panel empty"><div class="emoji">${pct>=60?'🎓':'📝'}</div><h2>${auto?'时间到，已自动交卷':'考试完成'}</h2><p class="q-stem">${pct} 分</p><p>答对 ${correct} / ${old.questions.length} 题</p><button class="primary" data-review-exam>逐题回顾</button> <button class="secondary" data-go="/">返回首页</button></section>${nav('')}`;
  play.reviewingExam=true;play.examScore=pct;
}
function renderWrong(){
  const rows=data.wrong.slice().sort((a,b)=>b.lastAt-a.lastAt).map(w=>{const q=allQuestions().find(x=>x.id===w.questionId&&x.chapterId===w.chapterId);if(!q)return '';return `<div class="list-row"><div><strong>${esc(q.stem.slice(0,90))}</strong><p class="muted small">${esc(q.courseName)} · ${esc(q.chapterName)} · 错 ${w.count} 次</p></div><button class="secondary" data-review-one="${esc(w.key)}">练习</button></div>`}).join('');
  app.innerHTML=`${header('复习薄弱的题目')}<section class="panel"><div class="section-head"><h2>错题本 · ${data.wrong.length}</h2><div><button class="primary" data-play="wrong">重练全部</button> <button class="danger" data-clear-wrong>清空</button></div></div>${rows||'<div class="empty"><div class="emoji">🌱</div><h3>错题都清掉啦</h3><p class="muted">练习中答错的题会出现在这里。</p></div>'}</section>${nav('/wrong')}`;
}
function renderSetup(kind){
  const exams=kind==='exam', eligible=allQuestions().filter(q=>['single','multiple','judge','fill'].includes(q.type)&&!q.answerMissing).length;
  app.innerHTML=`${header(exams?'模拟考试设置':'随机练习设置')}<section class="panel"><span class="eyebrow">${exams?'No answers until submit':'Practice your way'}</span><h2>${exams?'模拟考试':'随机练习'}</h2><p class="muted">${exams?`可自动判分题目 ${eligible} 道。考试中不显示答案或解析。`:'选择练习数量，答题后立即反馈。'}</p><label class="settings-row">练习范围<select class="field" id="scope"><option value="all">全部课程</option>${data.banks.map(c=>`<option value="${c.id}">${esc(c.name)}</option>${c.chapters.map(ch=>`<option value="${c.id}|${ch.id}">　${esc(ch.name)}</option>`).join('')}`).join('')}</select></label><label class="settings-row">题量<select id="count" class="field">${[10,20,30,50].map(n=>`<option value="${n}">${n} 题</option>`).join('')}<option value="all">全部可用题目</option></select></label>${exams?`<label class="settings-row">时长<select id="duration" class="field"><option value="0">不限时</option><option value="10">10 分钟</option><option value="15">15 分钟</option><option value="20">20 分钟</option></select></label><p class="muted small">模拟考试只包含单选、多选、判断和填空题，缺少标准答案的题目会跳过。</p>`:''}<button class="primary" data-start-setup="${kind}" ${exams&&!eligible?'disabled':''}>开始${exams?'考试':'练习'}</button></section>${nav(exams?'/exam':'/random')}`;
}
function renderSettings(){
 const ai=data.settings.ai||{endpoint:'https://api.deepseek.com/chat/completions',model:'deepseek-chat',apiKey:''};
 app.innerHTML=`${header('数据只保存在此设备')}<section class="panel"><h2>备份与设置</h2><div class="settings-row"><label>主题</label><select id="theme" class="field"><option value="auto">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></div><div class="settings-row"><label><input id="sound" type="checkbox" ${data.settings.sound?'checked':''}> 开启轻提示音</label></div><div class="settings-row"><h3>DeepSeek 英文翻译（可选）</h3><p class="muted small">默认使用 DeepSeek 官方 OpenAI 兼容接口和 deepseek-chat 模型。只发送英文题干和选项，不发送答案、解析、课程名或来源链接。API Key 留存在本机浏览器，不会进入备份文件。请勿在公用设备保存密钥。</p><label class="small">接口地址<input id="ai-endpoint" class="field" type="url" value="${esc(ai.endpoint||'') }" placeholder="https://api.deepseek.com/chat/completions"></label><label class="small">模型名称<input id="ai-model" class="field" value="${esc(ai.model||'')}" placeholder="deepseek-chat"></label><label class="small">API Key<input id="ai-key" class="field" type="password" value="${esc(ai.apiKey||'')}" autocomplete="off" placeholder="粘贴你新生成的 DeepSeek API Key"></label><div class="actions"><button class="primary" data-save-ai>保存 AI 设置</button><button class="secondary" data-test-ai>测试连接</button></div><p id="ai-status" class="muted small" aria-live="polite"></p></div><div class="actions"><button class="primary" data-export-backup>导出整包备份</button><button class="secondary" data-import-backup>导入备份</button><button class="danger" data-reset>清空全部数据</button></div><p class="muted small">题库、进度、错题和设置都存于本机 IndexedDB。iOS Safari 可能清理长期未使用的网站数据，请定期导出备份。</p></section><section class="panel" style="margin-top:14px"><h2>本地预览与部署</h2><p>首次联网打开后会缓存站点外壳；题库和进度仍留在本设备。</p><p class="muted small">更新站点文件后，请在 sw.js 中递增 CACHE_VERSION。</p></section>${nav('/settings')}`;
 app.querySelector('#theme').value=data.settings.theme||'auto';
}
function renderHelp(){
 app.innerHTML=`${header('快速开始')}<section class="panel"><h2>从学习通导入题库</h2><ol><li>在电脑浏览器安装 Tampermonkey 或 Violentmonkey。</li><li>安装项目中的 <code>extractor/chaoxing-extractor.user.js</code>。</li><li>用浏览器正常登录学习通，打开你有权限查看的作业页面，点击“导出题库”。脚本只读当前页面 DOM，文件在本机生成。</li><li>把 JSON 传到平板，在这里选择“导入题库”。</li></ol><p class="muted">应用不要求学习通账号密码，也不读取或上传 Cookie。页面没有提供的标准答案会作为自评题处理。</p><h3>平板安装</h3><p>iPad Safari：分享 → 添加到主屏幕。Android Chrome/Edge：菜单 → 安装应用或添加到主屏幕。</p><h3>离线与图片</h3><p>首次通过 HTTPS 打开后会缓存应用。远程图片需要网络；提取时可选择尝试转成 Base64。</p><button class="secondary" data-go="/">返回首页</button></section>${nav('')}`;
}
function render(){
 const r=route(); if(r==='/')return renderHome();if(r.startsWith('/course/'))return renderCourse(r.split('/')[2]);if(r==='/play')return renderPlay();if(r==='/wrong')return renderWrong();if(r==='/random'||r==='/exam')return renderSetup(r.slice(1));if(r==='/settings')return renderSettings();if(r==='/help')return renderHelp();go('/');
}
function parseScope(scope){ if(!scope||scope==='all')return allQuestions(); const [cid,chid]=scope.split('|');return chid?findChapter(cid,chid)?.questions.map(q=>({...q,courseId:cid,chapterId:chid}))||[]:findCourse(cid)?.chapters.flatMap(ch=>ch.questions.map(q=>({...q,courseId:cid,chapterId:ch.id})))||[]; }
async function importBank(raw){
 const bank=normalizeBank(raw);let course=data.banks.find(c=>c.name.trim()===bank.course.trim()),now=Date.now();
 if(!course){course={id:id('c'),name:bank.course,createdAt:now,updatedAt:now,chapters:[]};data.banks.push(course);}
 let chapter=course.chapters.find(ch=>ch.name.trim()===bank.chapter.trim());
 if(chapter){const oldSet=new Set(chapter.questions.map(q=>q.id)),newSet=new Set(bank.questions.map(q=>q.id)),same=oldSet.size===newSet.size&&[...oldSet].every(qid=>newSet.has(qid));
   if(!confirm(`已存在同名作业“${bank.chapter}”。覆盖题目吗？${same?'题目相同，进度将保留。':'题目变化时掌握记录按相同题目保留，通关成绩会重置。'}`))return;
   if(!same){const valid=newSet;data.wrong=data.wrong.filter(w=>w.courseId!==course.id||w.chapterId!==chapter.id||valid.has(w.questionId));const p=data.progress[progressKey(course.id,chapter.id)];if(p){const mastery={};for(const qid of valid)if(p.mastery?.[qid])mastery[qid]=true;data.progress[progressKey(course.id,chapter.id)]={attempts:p.attempts||0,mastery};}}
 }else{chapter={id:id('ch'),name:bank.chapter,questions:[]};course.chapters.push(chapter);}
 const qids=new Set(chapter.questions.map(q=>q.id));chapter.questions=bank.questions.map(q=>normalizeQuestion(q)).map(q=>({...q,courseId:course.id,chapterId:chapter.id}));course.updatedAt=now;
 await writeAll(data);notify(`导入成功：${bank.questions.length} 题${bank.warnings.length?'；请查看题库提示':''}`);if(route()!==`/course/${course.id}`)go(`/course/${course.id}`);else renderCourse(course.id);
}
function download(name,content,type='application/json'){const a=document.createElement('a'),url=URL.createObjectURL(new Blob([content],{type}));a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
app.addEventListener('click',async e=>{
 const b=e.target.closest('button');if(!b)return;
 if(b.dataset.go){if(play&&route()==='/play'&&!confirm('退出后本轮未完成进度不会保存，确定退出吗？'))return;play=null;go(b.dataset.go);return;}
 if(b.hasAttribute('data-import')){fileInput.dataset.kind='bank';fileInput.click();return;}
 if(b.hasAttribute('data-paste')){app.querySelector('#paste-dialog')?.showModal();return;}
 if(b.hasAttribute('data-paste-close')){app.querySelector('#paste-dialog')?.close();return;}
 if(b.hasAttribute('data-paste-import')){try{await importBank(JSON.parse(app.querySelector('#paste-json').value));}catch(err){notify(`导入失败：${err.message}`);}return;}
 if(b.hasAttribute('data-demo')){try{await importBank(demoBank);const c=data.banks.find(x=>x.name===demoBank.course);if(c)c.demo=true;await writeAll(data);render();}catch(err){notify(err.message);}return;}
 if(b.dataset.course){if(route()==='/play'&&play?.reviewingExam){renderExamReview();return;}go(`/course/${b.dataset.course}`);return;}
 if(b.dataset.renameCourse){const course=findCourse(b.dataset.renameCourse),name=prompt('输入课程显示名称：',course?.name||'');if(name?.trim()&&course){course.name=name.trim();await writeAll(data);renderCourse(course.id);}return;}
 if(b.dataset.deleteCourse){if(confirm('删除示例课程和相关练习记录？')){data.banks=data.banks.filter(c=>c.id!==b.dataset.deleteCourse);data.wrong=data.wrong.filter(w=>w.courseId!==b.dataset.deleteCourse);for(const key of Object.keys(data.progress))if(key.startsWith(b.dataset.deleteCourse+'|'))delete data.progress[key];await writeAll(data);render();}return;}
 if(b.dataset.play){const mode=b.dataset.play;begin(mode==='random-chapter'?'random':mode,{cid:b.dataset.cid,chid:b.dataset.chid});return;}
 if(b.dataset.option){const q=play.mode==='chapter'?play.run.queue[play.run.cursor]:play.questions[play.index];if(q.type==='multiple'){play.selected=play.selected.includes(b.dataset.option)?play.selected.filter(k=>k!==b.dataset.option):[...play.selected,b.dataset.option];}else play.selected=[b.dataset.option];renderPlay();return;}
 if(b.hasAttribute('data-confirm')){confirmAnswer();return;}
 if(b.dataset.rate){rateSelf(b.dataset.rate==='yes');return;}
 if(b.hasAttribute('data-next')){if(play.mode==='exam'){play.responses[play.index]=captureResponse();play.index=Math.min(play.questions.length-1,play.index+1);play.selected=Array.isArray(play.responses[play.index])?play.responses[play.index]:[];renderPlay();return;}if(play.mode==='chapter'&&play.run.finished)return finishPlay();if(play.index>=play.questions.length-1&&play.mode!=='chapter')return finishPlay();play.index++;play.answeredQuestion=null;play.selected=[];play.submitted=false;play.result=null;renderPlay();return;}
 if(b.hasAttribute('data-exit')){if(confirm('退出本轮练习？未完成进度不会保存。')){play=null;go('/');}return;}
 if(b.hasAttribute('data-prev')){play.responses[play.index]=captureResponse();play.index=Math.max(0,play.index-1);play.selected=Array.isArray(play.responses[play.index])?play.responses[play.index]:[];renderPlay();return;}
 if(b.hasAttribute('data-card')){play.responses[play.index]=captureResponse();play.cardOpen=!play.cardOpen;renderPlay();return;}
 if(b.dataset.jump!==undefined){play.responses[play.index]=captureResponse();play.index=Number(b.dataset.jump);play.selected=Array.isArray(play.responses[play.index])?play.responses[play.index]:[];renderPlay();return;}
 if(b.hasAttribute('data-submit-exam')){play.responses[play.index]=captureResponse();const unanswered=play.responses.filter(x=>x===null).length;if(confirm(`还有 ${unanswered} 题未作答，确认交卷？`))finishExam(false);return;}
 if(b.dataset.startSetup){const scope=app.querySelector('#scope').value, pool=parseScope(scope), count=app.querySelector('#count').value==='all'?pool.length:Number(app.querySelector('#count').value), duration=Number(app.querySelector('#duration')?.value||0);begin(b.dataset.startSetup==='exam'?'exam':'random',{items:sampleQuestions(b.dataset.startSetup==='exam'?pool.filter(q=>['single','multiple','judge','fill'].includes(q.type)&&!q.answerMissing):pool,count),duration});return;}
 if(b.hasAttribute('data-export-backup')){const backup=structuredClone(data);if(backup.settings?.ai)backup.settings.ai.apiKey='';download(`刷题通关备份-${new Date().toISOString().slice(0,10)}.json`,JSON.stringify({schema:'stxp-backup/v1',exportedAt:new Date().toISOString(),...backup},null,2));notify('备份已下载；为保护密钥，API Key 未包含在备份中。');return;}
 if(b.hasAttribute('data-import-backup')){fileInput.dataset.kind='backup';fileInput.click();return;}
 if(b.hasAttribute('data-reset')){if(confirm('确定清空本设备中的全部题库、进度、错题和设置？此操作不可撤销。')){data=structuredClone(DEFAULTS);await writeAll(data);render();}return;}
 if(b.hasAttribute('data-save-ai')){data.settings.ai={endpoint:app.querySelector('#ai-endpoint').value.trim(),model:app.querySelector('#ai-model').value.trim(),apiKey:app.querySelector('#ai-key').value.trim()};await writeAll(data);app.querySelector('#ai-status').textContent='AI 设置已保存在此浏览器。';return;}
 if(b.hasAttribute('data-test-ai')){const config={endpoint:app.querySelector('#ai-endpoint').value.trim(),model:app.querySelector('#ai-model').value.trim(),apiKey:app.querySelector('#ai-key').value.trim()};const status=app.querySelector('#ai-status');status.textContent='正在发送一条简单测试请求…';try{const sample={stem:'Hello.',options:[]};await translateQuestion(sample,config);data.settings.ai=config;await writeAll(data);status.textContent='连接成功，翻译接口可用。';}catch(err){status.textContent=`测试失败：${err.message}`;}return;}
 if(b.dataset.translate){const cid=b.dataset.cid,chid=b.dataset.translate,chapter=findChapter(cid,chid);if(!chapter)return;const config=data.settings.ai||{};if(!config.apiKey||!config.model||!config.endpoint){notify('请先到“设置”填写 AI 服务配置。');go('/settings');return;}const todo=chapter.questions.filter(q=>(/[A-Za-z]{2}/.test(q.stem)||q.options.some(o=>/[A-Za-z]{2}/.test(o.text)))&&!q.translation?.stem);if(!todo.length){notify('本章英文题目都已经翻译过了。');return;}if(!confirm(`将本章 ${todo.length} 道未翻译题目的英文题干和选项发送给你配置的 AI 服务。不会发送答案、解析或课程信息。继续？`))return;b.disabled=true;let done=0;for(const q of todo){try{q.translation=await translateQuestion(q,config);done++;await writeAll(data);notify(`翻译进度 ${done}/${todo.length}`);}catch(err){notify(`第 ${q.number||''} 题翻译失败：${err.message}`);break;}}render();return;}
 if(b.hasAttribute('data-clear-wrong')){if(confirm('清空全部错题记录？')){data.wrong=[];await writeAll(data);render();}return;}
 if(b.dataset.reviewOne){const w=data.wrong.find(x=>x.key===b.dataset.reviewOne),q=allQuestions().find(x=>x.id===w?.questionId&&x.chapterId===w.chapterId);if(q)begin('wrong',{cid:q.courseId,chid:q.chapterId,items:[q]});return;}
 if(b.hasAttribute('data-retry')){const old=play;begin(old.mode,{cid:old.cid,chid:old.chid,items:old.questions});return;}
 if(b.hasAttribute('data-review-exam')){renderExamReview();return;}
});
app.addEventListener('input',e=>{if(e.target.matches('[data-fill]'))play.selected[Number(e.target.dataset.fill)]=e.target.value;});
app.addEventListener('change',async e=>{if(e.target.id==='theme'){data.settings.theme=e.target.value;document.body.dataset.theme=e.target.value==='dark'?'dark':'light';await writeAll(data);}if(e.target.id==='sound'){data.settings.sound=e.target.checked;await writeAll(data);}});
function renderExamReview(){const qs=play.questions,answers=play.responses;app.innerHTML=`${header('模拟考试逐题回顾')}<section class="panel"><h2>考试回顾 · ${play.examScore} 分</h2>${qs.map((q,i)=>{const g=gradeQuestion(q,answers[i]??[]);return `<article class="question-card"><span class="pill">${g.correct?'答对':'答错'}</span><h3>${i+1}. ${esc(q.stem)}</h3><p>你的答案：${esc(responseText(q,answers[i]))}</p><p>正确答案：${esc(responseText(q,q.answer))}</p><p>${esc(q.explanation||'暂无解析')}</p></article>`}).join('')}<button class="primary" data-go="/">返回首页</button></section>${nav('')}`;}
fileInput.addEventListener('change',async()=>{
  const files=[...(fileInput.files||[])];if(!files.length)return;
  try{
    if(fileInput.dataset.kind==='backup'){
      const parsed=JSON.parse(await files[0].text());
      if(parsed.schema!=='stxp-backup/v1'||!Array.isArray(parsed.banks)||!confirm('导入备份将覆盖本设备全部数据，继续吗？'))return;
      data={banks:parsed.banks,progress:parsed.progress||{},wrong:parsed.wrong||[],settings:{...structuredClone(DEFAULTS.settings),...(parsed.settings||{}),ai:{...structuredClone(DEFAULTS.settings.ai),...(parsed.settings?.ai||{}),apiKey:data.settings.ai?.apiKey||''}}};
      await writeAll(data);notify('备份已恢复；AI Key 保留当前浏览器的设置。');go('/');
    } else {
      for(const file of files){
        const parsed=JSON.parse(await file.text());
        if(/^chapter\d+$/i.test(parsed.chapter||''))parsed.chapter=String(parsed.chapter).replace(/^chapter/i,'第')+'章';
        await importBank(parsed);
      }
      if(files.length>1)notify(`已处理 ${files.length} 个题库文件。`);
    }
  }catch(err){notify(`导入失败：${err.message}`);}finally{fileInput.value='';}
});
window.addEventListener('hashchange',render);
window.addEventListener('beforeunload',e=>{if(play?.mode==='exam'&&!play.reviewingExam){e.preventDefault();e.returnValue='';}});
async function init(){try{data=await readAll();document.body.dataset.theme=data.settings.theme==='dark'?'dark':matchMedia('(prefers-color-scheme: dark)').matches&&data.settings.theme==='auto'?'dark':'light';render();if('serviceWorker'in navigator&&location.protocol!=='file:')navigator.serviceWorker.register('./sw.js').catch(()=>{});}catch(err){app.innerHTML=`<section class="panel empty"><h2>本地数据库暂时不可用</h2><p>${esc(err.message)}</p><button class="primary" onclick="location.reload()">重试</button></section>`;}}
init();
