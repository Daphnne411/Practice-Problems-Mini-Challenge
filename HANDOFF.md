# 交接文档：学习通刷题通关 PWA

> 更新时间：2026-12-16  
> 当前状态：**静态 PWA、油猴提取脚本、测试夹具与 README 已实现；逻辑测试和 Edge 合成夹具/核心流程检查通过；真实学习通页面及 iPad/Android 实机尚未验证。**  
> 项目目录：`C:\Users\H\Documents\deepseek-harness\default-workspace\stxp\`。  
> 本文档自包含，接手者不需要查看之前的对话。

---

## 0. 给接手 AI 的启动提示词（可直接复制）

```text
你接手一个需求已经确认的项目：做一个可在平板安装使用的「学习通已完成作业刷题通关 PWA」。

请先完整阅读项目目录下的 HANDOFF.md，然后按照第 9 节的实施顺序完成开发。

硬性要求：
1. 不要向用户索要学习通账号密码，不做自动登录、自动答题、自动提交、绕过验证码或反爬。
   题目只来自用户在电脑浏览器里已经登录并打开的「已完成作业」查看页面，由油猴脚本读取页面 DOM。
2. 网站是纯静态、无后端、无外部 CDN 的 PWA，使用相对路径，目标是直接部署到 GitHub Pages（可能在 /仓库名/ 子路径下）。
3. 数据（题库、进度、错题、设置）只保存在浏览器本地，默认使用 IndexedDB；支持整包 JSON 备份导出/导入，不做账号云同步。
4. iPad Safari 和 Android Chrome/Edge 都要能用；首次加载后应能离线刷题。
5. 先把题目显示为“空白作答状态”，用户点击“确定”后才能看到对错、正确答案和解析。
6. 用户已确认的需求见第 2 节，不要重复询问。遇到不确定的页面结构，按第 7 节实现后用测试夹具验证；
   如仍无法确认，向用户要一份“已完成作业查看页另存的 HTML 快照”，绝不索要账号密码。
7. 完成时交付：可部署的站点目录、油猴脚本、README、zip 打包文件，以及实际做过哪些测试的说明。
```

---

## 1. 项目背景与目标

用户想反复复习自己在学习通（超星）上已经做完的作业和章节测验中的题目，但学习通的复习页面一打开就能看到答案和解析，不利于自测。用户希望把它改造成一个“反复练习的通关游戏”。

### 核心体验（必须原样实现）

1. 打开网站 → 选择一门课程 → 选择一个章节/作业。
2. 进入后，第 1 题以“空白”状态出现：**只有题干和选项，没有正确答案、没有解析、没有提前高亮**。
3. 用户选择选项（单选/判断为单选；多选可选择多个；填空输入答案），点击“确定”。
4. 系统立即判断对错，锁定选项，显示正确答案和解析。
5. 点击“下一题”，继续；可以反复练习、按章节通关，并在错题本中重练错题。
6. 另外还支持随机练习和模拟考试（模拟考试未交卷前不显示答案）。

用户的核心诉求是**复习已完成的题**，不是获取新题答案，也不是作业代做。请把这一点贯彻到交互设计和数据获取方式里。

---

## 2. 已确认的需求决策

| 项目 | 用户已确认的选择 |
| --- | --- |
| 如何关联学习通 | **不登录学习通账号**。在电脑浏览器安装油猴脚本（Tampermonkey 等），在已登录的“已完成作业/章节测验查看页”读取 DOM，提取题目、选项、正确答案、解析为 JSON。 |
| 题库进入网站的方式 | 电脑上导出 JSON → 传到平板（微信/隔空投送/网盘均可）→ 在练习网站导入；同时提供“粘贴 JSON”兜底。 |
| 支持的题型 | 单选题、多选题、判断题、填空题/其他。建议把简答、论述等归为“主观题（自评）”。 |
| 章节玩法 | 章节闯关，题目全部答对才算过关；答错扣血、连击、得分。 |
| 其他玩法 | 错题本 + 重新挑战、随机抽题练习、模拟考试，全部都要。 |
| 部署与使用 | 用户最初选“本地网页”，后来明确要求在**平板**上随时随地使用；用户有 GitHub 账号，确定为**静态 PWA 部署到 GitHub Pages**，可安装到主屏幕，离线可用。 |
| 同步 | 不需要自动云同步。本地保存 + 可导出/导入备份。 |
| 平板设备 | iPad（Safari）和安卓平板（Chrome/Edge）两种都要适配。 |
| 提取题库的位置 | 电脑浏览器提取后传到平板导入，不要求在 iPad 上运行脚本。 |

### 教学通的限制与边界（必须遵守）

- 不实现学习通登录、验证码、反爬绕过、自动答题、自动提交。
- 脚本只读取页面 DOM，**不点击选项、不提交表单、不修改学习通页面数据**。
- 不把学习通账号密码、Cookie、Token 交给练习网站。
- 抓取的是用户自己有权限查看的已完成作业内容，仅用于个人复习。不要把用户的题库上传到任何公网服务。
- 本方案只处理“能看到题目、答案、解析的页面”。如果页面本身不给正确答案，不要编造答案。

---

## 3. 当前进度与环境

### 已完成

- 需求访谈与确认（见第 2 节）。
- 学习通作业页 DOM 结构调研，参考了开源项目 [chenhuilin2/chaoxing-work-export](https://github.com/chenhuilin2/chaoxing-work-export) 及其提取器、测试夹具和真实页面快照。主要参考文件：
  - [timu-extractor.ts](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/src/extractors/timu-extractor.ts)
  - [question-li-extractor.ts](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/src/extractors/question-li-extractor.ts)
  - [question-stem.ts](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/src/extractors/question-stem.ts)
  - [option-parser.ts](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/src/extractors/option-parser.ts)
  - [question-type.ts](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/src/extractors/question-type.ts)
  - [common-answer.ts](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/src/extractors/common-answer.ts)
  - [dom-setup.cjs](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/tests/dom-setup.cjs)
  - [graded-answer.test.cjs](https://github.com/chenhuilin2/chaoxing-work-export/blob/main/tests/graded-answer.test.cjs)
- 另一个项目 [LeuJasYoh/dsh-xuexi 的页面题目设计](https://github.com/LeuJasYoh/dsh-xuexi/blob/48044e3a4773e2d6c129224516f2589457d8e407/docs/design/page-questions.md) 也确认了学习通题目容器使用 `.TiMu`。
- 提取脚本的关键选择器、题型判断、答案/解析读取、缺失答案时的处理策略已整理在本文第 7 节。

### 当前实现与验证记录（2026-12-16）

- 已创建原生静态 PWA、IndexedDB 数据层、JSON 导入/整包备份、示例题库、四种练习模式、错题本、Service Worker 与安装图标。
- 已创建油猴脚本，读取当前已登录浏览器页面 DOM；脚本不处理账号登录，不点击/提交作业，不上传题库。真实“跨文化交际·英语·”课程页面尚未由用户实际验证。
- 已加入可选的 AI 英文题干/选项翻译入口：用户配置兼容 OpenAI Chat Completions 的 HTTPS 接口、模型和 Key 后按章节启动；仅发送题干和选项，译文保存本地并在提交后显示。Key 仅在浏览器本地保存，备份排除。
- 用户提供的文件夹包含 overview 14 题、chapter1–3 各 42 题，共 140 题；英文题目可用，导出课程名称为默认“学习通课程”。当前支持多文件批量导入，并可改课程显示名称。
- DeepSeek 为默认翻译服务：接口 `https://api.deepseek.com/chat/completions`，模型 `deepseek-chat`；API Key 仍为空，不得把聊天里发过的 Key 写入仓库或备份。该 Key 已在对话中公开，建议用户撤销并重建。
- Node 核心逻辑测试：8 项通过（规范化、稳定 ID、判分、自评、随机、章节状态、导入去重）。
- AI 翻译模块 Node 测试 3 项通过。
- Edge AI 模拟服务浏览器流程通过：AI 设置、请求只含题干/选项、答题前隐藏译文、提交后显示译文。
- Edge 浏览器冒烟：通过（示例题库导入、作答前不显示解析、提交后反馈、下一题、夹具统计）。
- Edge 流程：通过（示例课程章节闯关并通关、模拟考试交卷前隐藏答案、Service Worker 缓存后断网重开）；页面异常 0。
- manifest JSON、GitHub Pages 相对 scope 与四种 PNG 图标尺寸检查通过。
- 提取器使用本项目的合成 HTML 夹具检查四题结构和缺失答案计数；真实学习通页面未验证。
- 尚未验证：GitHub Pages 在线部署、Service Worker 断网重开、iPad Safari/Android Chrome 实机、真实学习通页面选择器。
- 用户要求发布到 `Daphnne411/Practice-Problems-Mini-Challenge`，已加入 Pages Actions workflow；当前机器没有 GitHub 凭据，匿名 API 返回 404，GitHub git 连接重置，尚未克隆/检查远端或推送。需用户先完成本机 GitHub/Git Credential Manager 登录，随后先 fetch 检查远端再合并上传，避免覆盖已有仓库内容。
- 可部署目录未初始化 Git 仓库，也未推送/部署任何服务。

### 当前会话环境（供接手者参考，以自己实际环境为准）

- 工作目录：`C:\Users\H\Documents\deepseek-harness\default-workspace`
  - 目录内还有很多与项目无关的文件/文件夹，**不要删除或改动它们**。本项目只使用 `stxp\` 子目录。
- `git` 可用；`gh` 不在 PATH；Node 不在 PATH。
- 捆绑 Node：`C:\Users\H\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe`
- 捆绑 Python（含 Pillow）：`C:\Users\H\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe`
- Edge 浏览器：`C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`
- 为了生成 PWA 图标，可以用 Python + Pillow 绘制 PNG；测试纯逻辑可以用捆绑 Node 的 `node --test`。

> 本轮实际执行环境使用 Codex 捆绑 Node、Python Pillow 与本机 Edge；具体路径以当前机器为准。

---

## 4. 推荐技术方案与文件结构

### 技术栈建议

- 原生 HTML + CSS + ES Modules，**零构建、零运行时依赖、零外部 CDN**。打开即用，GitHub Pages 直接托管。
- 资源全部使用**相对路径**，保证部署在 `https://<用户名>.github.io/<仓库名>/` 子路径下仍然正常。
- 使用 Hash 路由（如 `#/course/xxx`、`#/play/...`），避免 GitHub Pages 刷新 404。
- 纯逻辑（判分、ID、洗牌、计分、导入校验）放在独立模块，方便用 Node 测试。
- 可以在仓库根加一个仅用于测试的 `package.json`（`"type": "module"`、`"scripts": {"test": "node --test tests/"}`），但站点本身不依赖任何 npm 包。

### 建议文件结构

```text
stxp/
├─ index.html
├─ styles.css
├─ app.js                 # 路由、页面渲染、事件
├─ core.js                # 纯逻辑：规范化、题目 ID、判分、抽题、计分、导入校验
├─ store.js               # IndexedDB 封装 + 内存缓存
├─ demo-data.js           # 内置示例题库（可移除）
├─ manifest.webmanifest
├─ sw.js                  # Service Worker
├─ icons/
│  ├─ icon-192.png
│  ├─ icon-512.png
│  ├─ maskable-512.png
│  ├─ apple-touch-icon.png
│  └─ favicon.svg（可选）
├─ extractor/
│  └─ chaoxing-extractor.user.js
├─ tests/
│  ├─ core.test.mjs
│  └─ fixtures/           # 模拟学习通 DOM 的 HTML 夹具
├─ README.md
├─ .nojekyll
└─ HANDOFF.md（本文件）
```

> 实现者可自行微调模块划分，但不要引入构建步骤或后端。

---

## 5. 数据格式约定

### 5.1 提取脚本导出格式（单个作业）

```json
{
  "schema": "stxp-bank/v1",
  "exportedAt": "2026-12-15T15:00:00.000Z",
  "source": {
    "name": "学习通",
    "title": "页面标题",
    "url": "https://mooc1.chaoxing.com/..."
  },
  "course": "课程名称（由提取脚本推断，用户可在导出前修改）",
  "chapter": "作业/章节名称（同上）",
  "questions": [
    {
      "id": "可选的提取端 ID；网站导入时会重新计算",
      "number": 1,
      "type": "single",
      "rawType": "单选题",
      "stem": "纯文本题干（已去掉题号、题型标记）",
      "stemHtml": "可选：清洗后的题干 HTML（保留图片/上下标等）",
      "options": [
        { "key": "A", "text": "毛泽东", "html": "可选" }
      ],
      "answer": ["A"],
      "answerText": "正确答案原文，可选",
      "answerInferred": false,
      "answerMissing": false,
      "explanation": "纯文本解析（没有则为空字符串）",
      "explanationHtml": "可选：清洗后的解析 HTML",
      "images": []
    }
  ],
  "warnings": ["导入时给用户看的提示"]
}
```

字段规则：

- `schema`：提取导出固定用 `stxp-bank/v1`。
- `type` 建议固定为：`single`（单选）、`multiple`（多选）、`judge`（判断）、`fill`（填空）、`essay`（简答/主观/其他自评题）。
- 选择题和判断题的 `options` 一定存在；判断题统一成两个选项：`A = 正确/对/√`，`B = 错误/错/×`。若页面没有显式选项，导出时补齐。
- `answer`：
  - `single` / `multiple` / `judge`：大写选项 key 的数组，如 `["A"]`、`["A","C"]`。
  - `fill`：按空顺序的数组。每项可以是字符串，或字符串数组表示“该空可接受的多个答案”。例如 `["北京", ["上海", "沪"]]`。
  - `essay`：`[]`；参考答案放 `referenceAnswer`。
- `answerMissing: true` 表示没有提取到标准答案，**不能拿“我的答案”当标准答案**。
- `answerInferred: true` 表示答案是从“答对”图标推断出来的（即用户当时答对了，用“我的答案”回填）；站点应把此情况当成弱证据，展示提醒。
- `stem` / `explanation` 至少要有纯文本；`stemHtml` / `explanationHtml` 可选，用于保留图片、上下标、段落。网站必须对导入的 HTML 做白名单清洗，禁止 `script`、`style`、事件属性、`javascript:` 链接。
- 图片：`images` 可存绝对 URL 或 `data:image/...`。含图题目可在脚本中提供“图片转 Base64（离线可看，体积大）”选项。若只是远程 URL，离线时可能看不到，必须在导入提示/README 中说明。
- 如果用户页面使用字体加密（检测到 `style#cxSecretStyle` 或 `.font-cxsecret`），在 `warnings` 里明确提示“检测到字体加密，文字可能乱码”。不要假装已经解码。

### 5.2 站内数据模型（建议）

IndexedDB：数据库名 `stxp`，object store 可以是 `kv`，存以下几个 key（或拆成多个 store）：

```js
banks = [
  {
    id: "c_xxxx",
    name: "课程名",
    createdAt: 0,
    updatedAt: 0,
    chapters: [
      {
        id: "ch_xxxx",
        name: "第一章作业",
        questions: [ /* 规范化后的题目 */ ]
      }
    ]
  }
]

progress = {
  [courseId]: {
    chapters: {
      [chapterId]: {
        cleared: true,
        bestStars: 3,
        bestScore: 1200,
        bestCombo: 5,
        attempts: 2,
        lastPlayedAt: 0,
        mastery: { [questionId]: true }
      }
    }
  }
}

wrong = [
  {
    key: "courseId|chapterId|questionId",
    courseId: "c_xxxx",
    chapterId: "ch_xxxx",
    questionId: "q_xxxx",
    count: 2,
    lastAt: 0,
    lastAnswer: ["A"]
  }
]

settings = {
  theme: "auto",   // auto | light | dark
  sound: true,
  lastImportedCourse: "课程名"
}
```

- **推荐使用 IndexedDB**，因为题库可能包含 Base64 图片；`localStorage` 只有约 5MB，容易不够。若实现者用 localStorage，必须处理配额错误并给用户明确提示。
- 首次导入后可尽力调用 `navigator.storage?.persist?.()` 申请持久存储；但无论结果如何，都必须在设置页提醒“本地数据可能被浏览器清理，请定期导出备份”。
- 代码块中的字段名可以按实现需要调整，但语义不要丢。

### 5.3 题目 ID 与去重

- 导入时由站点计算题目 ID，不要把 `answer` 和 `explanation` 纳入哈希，否则老师改了答案/解析就会丢失学习进度。
- 建议哈希输入：`type` + 规范化题干 + 规范化选项（key + 文本）。可用 FNV-1a / cyrb53 等同步哈希，生成 `q_<hash>`。
- 同一章节内若哈希重复，按出现顺序追加 `-2`、`-3`。导入时去重，保留第一次出现的题目。
- 题干、选项、答案的规范化至少要统一空白、全半角、句末标点差异，避免重复导入产生两个 ID。

### 5.4 导入、覆盖与进度保留

- 导入 JSON 时先校验 schema、题量上限和字段类型；忽略未知字段；警告汇总展示。必须兼容文件导入和粘贴文本两种入口。
- 按 `course` 名称找课程（trim 后相等），不存在则新建；按 `chapter` 名称找章节，不存在则新增。**同名课程/章节视为同一对象**。
- 章节已存在时，弹确认框：“覆盖同名章节？”。覆盖规则：
  - 题目 ID 集合与之前完全相同：保留该章节全部进度（掌握、星数、最佳成绩、错题）。
  - 题目 ID 集合发生变化：保留相同 ID 的 `mastery` 和 `wrong` 记录；移除已不存在题目的错题；`cleared / bestStars / bestScore / bestCombo` 重置（关卡内容变了），`attempts` 保留。确认框里要说明这一点。
- 导入后返回首页或进入新导入课程的章节列表，显示“导入成功：X 题”。
- 删除课程/章节或移除题目时，清理对应 progress 和 wrong 记录。
- 备份导出格式：`{ "schema": "stxp-backup/v1", "exportedAt": "...", "banks": [...], "progress": {...}, "wrong": [...], "settings": {...} }`。导入备份前必须确认“将覆盖当前所有数据”，并且成功导入后重新渲染页面。
- 内置示例题库：首次空状态提供“加载示例题库”按钮（至少包含单选、多选、判断、填空各 1 题并带解析），用于让用户立刻试用。示例课程要明显标注“示例”，可一键删除/重置。

---

## 6. 学习通提取脚本详细设计

### 6.1 形式与元数据

- 文件：`extractor/chaoxing-extractor.user.js`，用户安装 Tampermonkey / Violentmonkey 后安装。
- 在电脑浏览器打开**已经可以看到题目、正确答案、解析的“已完成/已批阅”作业详情页**后使用。
- 建议元数据：

```js
// ==UserScript==
// @name         学习通作业题库提取（刷题通关）
// @namespace    stxp
// @version      1.0.0
// @description  从学习通已完成作业/章节测验页面提取题目、选项、答案、解析，导出 JSON
// @match        *://*.chaoxing.com/*
// @run-at       document-idle
// @grant        GM_addStyle
// @grant        GM_setClipboard
// ==/UserScript==
```

- 不要加 `@noframes`。学习通作业页面可能嵌套在同源/跨域 `chaoxing.com` iframe 里；默认会在每个匹配的 frame 注入，脚本应只在**实际包含题目容器**的 frame 里显示按钮/面板，避免重复 UI。
- 脚本不能修改页面内容、不能点击选项或提交。

### 6.2 识别题目容器

已有开源项目里出现过三种题目容器，按优先级处理：

1. `.TiMu`（新版为 `.TiMu.newTiMu`，可能位于 `#ZyBottom .aiArea` 中）
2. `.questionLi`（常用于试卷批阅页、章节测验“已完成”视图）
3. `.mark_item`（外层题型分组容器，里面通常包含多个 `.questionLi`；不要把分组标题当成题目）

实现建议：

- 收集所有候选 `.TiMu, .questionLi, .mark_item, .singleQuesId`。
- **只保留最内层的题目容器**：如果候选 A 包含候选 B，丢弃 A，保留 B（避免 `.mark_item` 把整组题当成一道题，或嵌套导致重复提取）。
- 再按文档顺序去重。找不到任何容器时，不要报错崩溃；提示用户“请打开已完成作业的查看/批阅页面”。
- 题型分组标题：`.newTestType`、`.type_tit`（通常在题目前面），可用于辅助判断题型；`.aiArea` 是答题页分组区域。

### 6.3 题干

推荐按以下顺序定位（源自 `question-stem.ts`）：

1. 已知题干选择器：
   `[data-role="stem"]`、`.question-stem`、`.questionStem`、`.question-content`、`.qtContent`、`.mark_name`、`.fontLabel`、`.subject-title`、`.subject`
2. 题型标记（`.newZy_TItle`、`[class*="TestType"]`、`[class*="ztType"]`）的父元素
3. 标题容器 `.Zy_TItle` / `.question-title`，再剔除题号、选项列表、答案区

细节：

- 去掉题号：`1.`、`1、`、`1．`，以及 `<i class="fl">1</i>` 这种只有数字的题号元素。
- 去掉题型前缀：`【单选题】`、`(单选题, 0.2 分)` 等，或放在单独的 `.newZy_TItle`、`.colorShallow` 元素中。
- 2026 版答题页结构（来自开源项目夹具）：
  ```html
  <div class="singleQuesId" id="question405842140" data="405842140">
    <div class="TiMu newTiMu">
      <div class="Zy_TItle clearfix">
        <i class="fl">1</i>
        <div class="fontLabel">
          <span class="newZy_TItle">【单选题】</span>题干……
        </div>
      </div>
      ...
    </div>
  </div>
  ```
- 真实“试卷批阅”页面结构（2026-10 快照）：
  ```html
  <div class="questionLi" id="question884897087">
    <h3 class="mark_name colorDeep">
      1. <span class="colorShallow">(单选题, 0.2 分)</span>
      <span class="qtContent">题干……</span>
    </h3>
    <ul class="mark_letter colorDeep qtDetail">
      <li role="option">A. 选项一</li>
      ...
    </ul>
    ...
  </div>
  ```
- 提取题干时尽量生成纯文本 `stem`；如需保留图片/公式格式，再生成经过清洗的 `stemHtml`。至少要有 `stem`，否则该题丢弃并记 warning。

### 6.4 选项

优先在题目容器内找选项，候选选择器（按顺序）：

- `.Zy_ulTop.qtDetail > li`
- `.Zy_ulTop > li`
- `.answerBg`
- `.option-list > li`
- `.mark_letter > li`
- `.mark_letter.qtDetail > li`
- `.options > li`
- 兜底：`.Zy_ulTop li`、`.qtDetail li`、`li[onclick*="addChoice"]`、`li[role="radio"]`、`li[role="checkbox"]`、`li[role="option"]`

细节：

- 选项 key 来源：`.num_option[data]`、`.option-letter`、`.option-index`，或选项文本开头的 `A.`、`A、`、`A．`；都没有时按顺序生成 A、B、C...
- 选项文本去掉 key 前缀后作为 `text`。注意保留选项正文里的句点，不要把正文开头的数字之类的误删。
- 新版页面选项可能是 `<li class="font-cxsecret before-after" role="radio" onclick="addChoice(this)">`，文字在 `a.after`。`role` 与 `onclick` 是保底线索。
- 如果题目容器内一个选项都找不到，可尝试到最近的 `.singleQuesId`、`.mark_item` 或父元素里找；但只有当该层明确只包含一题时才这样做，避免串题。
- 有的版本选项被放在 `li[qid="405842140"]` / `li[data-qid="..."]`。可先用题目容器或父容器上的 `qid`/`data`/`id`（取 4 位以上数字）定位再取选项。

### 6.5 正确答案、我的答案、解析

以下选择器来自开源项目，已覆盖 `.TiMu`、`.questionLi`、`.mark_item` 等视图。

**正确答案**（按顺序取第一个内容非空的匹配）：

- `.mark_answer .mark_key .colorGreen .stuAnswerContent`
- `.mark_answer .mark_key .colorGreen`
- `.newAnswerBx .correctAnswerBx .answerCon`
- `.newAnswerBx .correctAnswer .answerCon`
- `.correctAnswerBx .answerCon`
- `.correctAnswerBx .correctAnswer`
- `.correctAnswerContent`
- `.correct-answer`
- `.rightAnswer`
- `[data-role="correct-answer"]`
- 填空题优先：`.mark_answer .mark_fill.colorGreen dd`（每个 `dd` 一个空）

**我的答案**（仅在需要推断时使用）：

- `.mark_answer .mark_key .colorDeep .stuAnswerContent`
- `.mark_answer .mark_key .colorDeep`
- `.newAnswerBx .myAnswerBx .answerCon`
- `.newAnswerBx .myAllAnswerBx .myAnswerBx`（多次作答）
- `.myAnswerBx .answerCon`
- `.myAnswer .answerCon`
- `.my-answer`
- `[data-role="user-answer"]`
- 填空：`.mark_answer .mark_fill .colorDeep dd`

**解析**（按顺序取第一个内容非空的匹配）：

- `.newAnswerBx .answerKeyBx .answerCon`
- `.answerKeyBx .answerCon`
- `.newAnswerBx .analysisBx .answerCon`
- `.analysisBx .answerCon`
- `.mark_answer .mark_analysis`
- `.mark_answer .analysis`
- `.analysisDiv .qtAnalysis`（作业页把解析放在 `.mark_answer` 之外的 `.analysisDiv`）
- `.analysisDiv .analysis`
- `.qtAnalysis`
- `.answerAnalysis`
- `.analysisContent`
- `.answer-analysis`
- `[data-role="analysis"]`

**关键实现细节：**

- 标签与内容常常是**同级的两个元素**，例如：
  ```html
  <div class="correctAnswer">正确答案：</div>
  <div class="correctAnswer marTop6">五四运动是……</div>
  ```
  所以不要只取 `querySelector` 第一个匹配，要在同一选择器下遍历所有匹配，取**第一个内容非空的**；并且去掉 `正确答案：`、`标准答案：`、`参考答案：`、`我的答案:`、`答案解析：`、`解析：` 等前缀。
- 填空题的多个 `dd` 要按顺序收集。若某个 `dd` 为空，尝试其他候选。
- 解析为空时要允许导出空字符串，不要因为 `分析` 为空丢弃题目。

### 6.6 答对/答错图标与“缺标准答案”处理（很重要）

部分“已批阅/已完成”页面不显示“正确答案：”文本，只显示：
- `.marking_dui` / `.marking_dui_true` / `.icon_dui` / 带 `aria-label="答案正确"` 等“答对”图标
- `.marking_cuo` / `.marking_bandui` 等错误/部分正确图标

规则（来自开源项目测试，必须遵守）：

- 只有 **页面本身给出了正确答案文本** 时，才直接以页面为准。
- 页面没给正确答案文本、但明确显示该题“全对”，才可以用“我的答案”回填为正确答案，并设置 `answerInferred: true`。
- 出现错误（`.marking_cuo`）、部分正确（`.marking_bandui`）或没有批改图标时，**绝不能**把“我的答案”当作标准答案；应设置 `answerMissing: true`。
- 批改图标识别时避免误判布局类名（例如 `marginRight40` 里的 `right` 不是答对图标）。可通过明确的类名、`aria-label`、`data-result` 等判断，排除名称中含 `cuo / wrong / bandui / error / fail` 的元素。
- 有些页面对于“用户做错的题”不显示正确答案，这会导致部分题 `answerMissing`。在导出面板和 JSON 的 `warnings` 中明确报告“第 N 题未提取到标准答案”；网站端遇到 `answerMissing` 时不要自动判分，可作为“仅查看/自评”题处理，并保留解析。

### 6.7 题型识别与答案归一化

**题型识别优先顺序：**

1. 题目容器属性 `typeName`、`typename`、`data-question-type`、`data-type-name`、`data-type`，分组标题 `.newTestType` / `.type_tit`，题型标记 `.newZy_TItle`、`.type_tit`、`.colorShallow`，以及题干里的 `【单选题】` 等文字。
2. 正则关键词：
   - 多选：`多选`、`多项选择`、`不定项选择`、`multiple choice`
   - 单选：`单选`、`单项选择`、`选择题`、`single choice`
   - 判断：`判断`、`是非`、`true or false`
   - 填空：`填空`、`完形填空`、`fill blank`
   - 其他/主观：`简答`、`问答`、`论述`、`计算`、`名词解释`、`材料分析`、`主观题`
3. HTML 结构兜底：`input[type=checkbox]` → multiple；`input[type=radio]` → single；`textarea`/`contenteditable` → essay；只有两个“对/错/正确/错误/√/×/true/false”选项 → judge。
4. 注意：开源项目里有 `qtype` 数字映射（0 单选、1 多选、2 填空、3 判断、4 简答），但不同版本页面可能不一致，**文本标签和 DOM 语义优先**；如果只有数字属性，必须用真实页面验证。

**答案解析：**

- 单选题、多选题：先把答案文本去掉标签与空白，尝试匹配连续的选项字母（`A`、`AC`、`A、C`、`A,C` 等）；如果答案文本是选项内容，尝试按内容匹配到选项 key。匹配失败则视为 `answerMissing`，不要猜。
- 判断题：`对 / 正确 / √ / T / true` → `A`；`错 / 错误 / × / F / false` → `B`。如果页面选项是其他文字，根据选项内容判断。
- 多选题答案字母必须排序去重；顺序不影响判分。
- 填空题：按空收集；规范化时去掉空白、序号前缀、标点差异。MVP 可以每空一个标准答案；如需多答案变体，在 `answer` 里存数组。
- 解析与题干同理，要去掉标签和“解析：”前缀，文本为空就存空字符串。

### 6.8 课程名、章节名与页面上下文

- 优先从 URL 参数和页面标题/面包屑/标题元素中猜测 `course`、`chapter`；常见参数名有 `courseId`、`classId`、`workId`、`knowledgeid` 等，但**不要只依赖它们**。
- 在导出面板里提供**可编辑的课程名、章节名输入框**，并预填猜测值；给用户确认后再导出。记住上次输入的课程名（本地存储），减少重复填写。
- 页面标题经常只是“作业详情”，无法可靠得到课程名；如果猜不到，默认填“学习通课程”，让用户改。不要卡住用户。

### 6.9 导出面板 UI

- 页面右下角出现一个不抢眼的浮动按钮，例如“导出题库”。
- 点击后显示面板：
  - 统计：找到多少题，各题型数量；`answerMissing` 数量；图片/字体加密提示。
  - 课程名、章节名输入框（可编辑）。
  - 选项：“图片转 Base64（离线可用，会增大文件）”。默认关闭，除非用户需要离线图片。
  - 前几道题的预览（题干 + 选项，不暴露给其他人；这是用户自己的页面）。
  - 按钮：`复制 JSON`、`下载 JSON`、`关闭`。
- 下载用 Blob + `<a download>` 即可，不依赖额外权限；复制用 `GM_setClipboard` 或 `navigator.clipboard.writeText` 兜底。
- 文件名例如 `学习通-课程名-章节名.json`，过滤掉文件名非法字符。
- 当识别不到题目时：给出明确提示，而不是静默；可以附带一个“诊断”信息（候选容器数量、URL、是否在 iframe、是否有字体加密），方便排查。不要自动修改页面。
- 导出后提示用户：“请把这个 JSON 传到平板，在刷题通关 PWA 中导入”。不要把数据自动上传到任何服务器。

### 6.10 字体加密、iframe、图片

- **字体加密**：检测到 `style#cxSecretStyle` 或 `.font-cxsecret` 时提示文字可能乱码。若后续确需支持，可参考开源项目的字体解码实现，但注意该项目使用 GPL 许可，若复制代码需要遵守许可；更推荐独立实现或采用其他方式。MVP 可以先只提示。
- **iframe**：脚本注入每个匹配的 frame；只在有题目容器的 frame 显示 UI。若题目在跨域 iframe 中，只要 iframe URL 属于 `*.chaoxing.com` 也会被注入。实现时注意不要在所有空 frame 都显示按钮。
- **图片**：同一页面的图片可能是学习通 CDN 或相对路径；解析为绝对 URL。跨域 fetch 转 Base64 可能失败，失败时保留 URL 并记 warning。图片题在平板上若无网络/登录，远程图片可能加载不出来，所以提供内嵌选项。
- **公式**：若页面用 MathJax/图片显示公式，纯文本可能丢失；尽量保留 `img` 和基本 HTML 标签。不要把数学公式的文本结构弄坏。

### 6.11 提取脚本测试夹具

用开源项目测试夹具中的结构做本地 HTML 测试页，至少覆盖：

1. 2026 版答题页：`.singleQuesId > .TiMu.newTiMu > .Zy_TItle`、`ul.Zy_ulTop` 选项；
2. 试卷批阅页：`.mark_item` + `.type_tit` + `.questionLi` + `h3.mark_name` + `span.qtContent` + `ul.mark_letter.qtDetail`；
3. 正确答案在 `.mark_answer .mark_key .colorGreen .stuAnswerContent` 的页面；
4. “只有我的答案 + `.marking_dui` 答对图标”的页面 → 正确推断且 `answerInferred: true`；
5. “只有我的答案 + `.marking_cuo` 答错图标”的页面 → 不得回填，`answerMissing: true`；
6. 答案与标签同级的 `.correctAnswerBx > .correctAnswer` 结构；
7. 解析位于 `.analysisDiv .qtAnalysis` 且标签在旁边的结构；
8. 右键保存一份真实页面的 HTML（如果有）做回归测试。

**真实页面验证是最大风险点**：上面的选择器来自开源项目和其真实快照，但学习通可能改版。接手后先按这些实现，然后如果用户反馈提取不到/字段不全，向用户要一份**已完成作业页的“网页，仅 HTML”快照**或截图（不涉及密码），据此修正选择器。不要在未验证真实页面的情况下声称脚本已完全可用。

---

## 7. 练习网站功能与规则

### 7.1 页面结构

- **首页**：品牌标题、课程卡片列表（显示课程名、章节数、总题量、已掌握/已通关进度），按钮“导入题库”、“加载示例题库”；底部/顶部导航：首页、错题本、随机练习、模拟考试、设置/帮助。
- **课程页**：课程统计；章节列表（章节名、题目数量、是否通关、星级、最佳分数、错题数）；每个章节的按钮：`开始闯关`、`随机练习`（可选）、`模拟考试`（可选）；支持选择某个章节的题型筛选（可选增强，不改变默认全题型闯关）。
- **答题页**：
  - 顶部：返回、模式名、进度（第 n / 共 m 题）、连击、得分；章节模式显示血条（HP 爱心）；考试模式显示倒计时。
  - 题卡：题型徽章 + 题号 + 题干；选项按钮；填空输入框；主观题/缺答案题显示自评提示。
  - 底部：`确定`；提交后出现对错横幅、正确答案、解析、`下一题`；考试模式有 `上一题`、`下一题`、答题卡、`交卷`。
  - 退出时确认，避免误触丢失章节/考试进度。
- **结果页**：通关/失败；星级、得分、连击、正确数；章节模式显示错题数/剩余血量；按钮：`下一章`（如果有）、`再练一次`、`错题本`、`返回课程`。
- **错题本页**：按课程/章节分组；显示题干摘要、错误次数、最近错误时间；按钮 `重练错题`、`移出`、`清空`；支持选择范围。
- **随机练习设置**：范围（全部课程/某课程/某章节）、题量、题型筛选；开始。
- **模拟考试设置**：范围、题量、时长（如 10/15/20 分钟或无限制）；只统计可自动判分的题目（single/multiple/judge/fill，且 `answerMissing !== true`）。
- **设置/帮助**：主题（自动/浅色/深色）、音效开关、备份导出/导入、题库管理（删除章节/删除课程/全部重置）、使用说明（含油猴脚本下载链接/安装说明）、版本信息。
- 首次进入空状态：展示 3 步使用说明：安装脚本 → 提取 JSON → 导入题库；并提供示例题库按钮。

### 7.2 Hash 路由建议

```text
#/                        首页
#/course/:courseId        课程页
#/play/:mode?...          chapter / random / wrong / exam 的统一答题页
#/wrong                   错题本
#/random                  随机练习设置
#/exam                    模拟考试设置
#/settings                设置/备份
#/help                    帮助
```

- 所有内部路由通过函数切换；答题中（尤其考试）离开前弹确认框。
- 考试模式额外注册 `beforeunload`，防止误关标签页。
- 使用相对路径；不要写死 `/` 开头的资源路径，确保 GitHub Pages 子路径可用。

### 7.3 答案判分

- `single`：选中的 key 集合等于 `answer` 集合（通常 1 个）。
- `multiple`：选中 key 集合与答案集合完全相等；**默认不给部分分**。顺序无关，必须去重。
- `judge`：按单选处理，选项标准化为 A/B。
- `fill`：
  - 逐空比较。未输入视为错误（可提示还有空没填）。
  - 比较前规范化：去掉首尾空白、合并内部空白、统一全半角（NFKC）、英文大小写不敏感、去掉首尾句号/逗号；不要过度删除内部标点，避免把错答案判对。
  - 同一空支持多个可接受答案时，命中任一即可。
- `essay` / 主观题 / `answerMissing`：不自动判分。提交/查看后显示参考答案与解析，让用户选择“掌握了 / 还没掌握”自评，并按自评结果计入正确/错误。
- **显示顺序**：用户点击确定前，页面 DOM 中不能出现正确答案、解析、答案文本或正确选项高亮。提交后：正确选项标绿，用户选错的选项标红，并展示正确答案（文字形式）和解析；没有解析时显示“暂无解析”，不要空白或报错。
- 页面上的正确答案展示要使用站内选项 key/text 计算或 `answerText`，不要依赖提取端答案区的原始 HTML（可能包含标签）。

### 7.4 章节闯关规则（必须明确）

- 章节的所有题目按原顺序进入队列（可按题型筛选是可选项）。
- 初始：HP = 3，combo = 0，score = 0，当前关卡内 `clearedIds` 为空。
- 每次答对：
  - combo += 1；
  - score += 100 + 20 × min(combo, 5)；
  - 标记该题在本关已答对（`clearedIds` 加入）。
- 每次答错（或自评“还没掌握”）：
  - HP -= 1；combo = 0；
  - 把该题加入错题本（错误次数 +1）；
  - 如果 HP > 0，把该题**追加到本关队列末尾**，让用户之后再做一次；
  - 如果 HP <= 0，本关立即失败。
- 当队列中的题目全部在本次关卡中至少答对一次时，本关通过；星级 = 剩余 HP（3/2/1 星）。
- 队列结束后还有未答对的题，就要靠“追加到末尾”的机制继续；直到通关或 HP 为 0。若 HP 为 0 时正好没有未答题，也按失败处理（分数/星级不提升）。
- 通过时保存：`cleared=true`、`bestStars=max(旧, 新)`、`bestScore=max(旧, 新)`、`bestCombo=max(旧, 新)`、`attempts+1`、`lastPlayedAt`；失败时 `attempts+1`，不提升星级/最佳分数。
- 答对的题在本次通关后写入 `mastery`。错题本条目在本次闯关答对后**不要自动删除**（只有“错题重练”模式答对才移除），以免一次蒙对就丢失复习记录。
- 章节通过后显示“下一章”按钮（如果存在）。

### 7.5 随机练习

- 立即反馈；不扣血；可设置范围（课程/章节）、题量（不超过可用题数）、题型（可选）；列表随机洗牌（Fisher–Yates）。
- 答对：连击、得分、`mastery` 记录；答错：错题本 +1；不追加队列。
- 全部做完显示正确率、得分、错题数；按钮再练一次/查看错题本/返回。
- `essay` 和 `answerMissing` 题默认可以纳入“自评”，但不要把自评题算成自动正确；在开始前显示提示。模拟考试则排除它们。

### 7.6 错题本与错题重练

- 错题来源：章节闯关、随机练习、模拟考试中答错或自评未掌握；去重（同一题一个条目），重复答错只增加 `count` 与更新时间。
- 错题本列表按最近错误时间倒序；显示题干预览、所属课程/章节、错误次数。
- “重练错题”：范围可选全部错题/某课程/某章节；立即反馈；**答对即从错题本移除**，答错则次数 +1 并保留；完成后显示总结。
- 支持单题移出、清空（需确认）。
- 删除题库/章节时清理相应错题。

### 7.7 模拟考试

- 从可自动判分的题目中抽题（`single`、`multiple`、`judge`、`fill`，且 `answerMissing !== true`）；范围可选全部/课程/章节；题量可选或全部；时长可选。
- 考试中**绝不显示正确答案、解析、对错反馈**；可以切换上一题/下一题并修改答案；提供答题卡（显示已答/未答/当前题），交卷前确认未答题数量。
- 倒计时结束自动交卷；交卷后计算得分（可自动判分题中答对数 / 总题数 × 100），显示结果和逐题回顾（题干、你的答案、正确答案、解析、对错）。
- 考试中的错题写入错题本（+1）；答对的题写入 `mastery`。考试结束后可以“再考一次”。
- 允许中途退出，但必须确认且不保存本次考试；考试中刷新/关闭页面要有 `beforeunload` 提示（如果做了考试恢复功能更好，但不是必需）。
- 题库中可自动判分题不足时，在设置页提示并禁止开始或自动调整题量。

### 7.8 进度与统计

- 掌握：某题至少有一次答对（包括随机/考试/错题重练）。
- 章节进度：`mastery` 数量 / 章节题目总数；已通关的章节显示星数。
- 首页统计：课程数、总题数、已掌握数、已通关章节数、错题数（数字要来自真实数据）。
- 章节列表显示“已掌握 x/y”。通关状态单独显示，避免和掌握率混淆。

### 7.9 备份与数据管理

- 导出备份：下载 JSON（包含 banks、progress、wrong、settings），文件名带日期。
- 导入备份：文件选择和粘贴均可；确认覆盖后替换全部内存数据和 IndexedDB；成功后重新渲染首页。
- 导入校验失败时给出可读的错误信息（哪个字段、哪道题），不要部分写入。
- 设置页提供“清空全部数据”（二次确认）、“删除课程/章节”入口。
- 可选：导出当前课程题库；非必需。

### 7.10 PWA 与离线

- `manifest.webmanifest`：
  - `name`: 刷题通关；`short_name`: 刷题通关；`display`: standalone；`start_url`: `./`；`scope`: `./`；
  - `background_color`: 浅暖色（如 `#f6f4ef`）；`theme_color`: 深青绿（如 `#0f766e`）；
  - icons：192×192、512×512，另提供 `purpose: "maskable"` 的 512 图标；
  - 图标可用 Python + Pillow 生成：圆角深青绿底 + 米白色打开的笔记本 + 琥珀色对勾/星光，风格简洁成熟，不要用外部图片或 emoji 当图标。
- `index.html`：
  - `<meta name="theme-color">`、`viewport-fit=cover`；
  - iOS：`apple-mobile-web-app-capable=yes`、`apple-mobile-web-app-title`、`apple-mobile-web-app-status-bar-style`、`<link rel="apple-touch-icon">`；
  - 用 `env(safe-area-inset-*)` 适配刘海/底部横条。
- `sw.js`：
  - 预缓存站点外壳与图标（相对路径数组）；版本常量如 `CACHE_VERSION = 'v1'`。
  - 安装时 `skipWaiting()`，激活时清理旧 cache 并 `clients.claim()`。
  - 导航请求优先网络并回退缓存的 `./index.html`；其余同源 GET 可缓存优先/过期更新。
  - 注册：`navigator.serviceWorker.register('./sw.js')`。
  - 注意：GitHub Pages 是 HTTPS，可用于 Service Worker；本地 `file://` 不行，所以必须通过 Pages 或本地 HTTP 服务测试。
- PWA 安装说明：
  - iPad Safari：分享 → 添加到主屏幕。
  - Android Chrome/Edge：菜单 → 安装应用/添加到主屏幕。
- 离线声明：首次加载之后断网仍能打开并使用已导入的题库和进度；远程图片（非 Base64）离线可能缺失，需在帮助里说明。
- 更新：部署新版本时提醒用户刷新页面；文档中告诉维护者修改资源后递增 `CACHE_VERSION`。可考虑在设置页显示当前版本号并支持“检查更新”（非必需）。

### 7.11 视觉与交互方向

- 画面要“游戏化但不幼稚”，适合大学生在平板上长时间刷题：暖米色背景 + 深青绿主色 + 琥珀色/珊瑚色点缀；卡片圆角、柔和阴影；桌面/平板/手机三档响应式。
- 使用系统字体栈（PingFang SC / Microsoft YaHei / Noto Sans SC / system-ui），不加载外部字体。
- 大触控目标（至少 44px），选项卡片整块可点；按钮状态清晰；焦点可见；键盘操作可用。
- 反馈：
  - 正确：选项变绿、轻微弹跳、显示解析；连击徽章有变化。
  - 错误：选错项变红、正确项变绿、轻微抖动、扣血动画。
  - 通关：星级出现 + 轻量彩纸效果（CSS 即可，避免外部库）；尊重 `prefers-reduced-motion`。
- 音效：可用 Web Audio API 生成简单提示音（正确/错误/通关），设置里可关闭；默认开启但音量轻。不要依赖外部音频文件。
- 空状态、加载状态、错误提示都要有；不要用 `alert` 做主要交互，最好用页面内弹窗/对话框。所有破坏性操作要确认。
- 用 `aria-live` 播报判对错，按钮有明确文本；答题反馈不只靠颜色区分（要有对错图标/文字）。
- 页面标题和 meta 用中文；应用名统一为“刷题通关”。

---

## 8. 建议的界面流程验收脚本

实现完成后，以下流程必须能走通：

1. 首次打开网站（无数据）→ 看到导入按钮和示例题库按钮。
2. 加载示例题库 → 首页出现示例课程 → 进入课程 → 看到章节列表和进度。
3. 进入章节闯关 → 第一题以空白状态出现，DOM 中没有答案/解析/正确高亮。
4. 选择选项 → 点击“确定” → 立即显示对错；正确答案展示；然后再显示解析。
5. 故意答错 → 扣 1 HP、连击清零、加入错题本、该题被排到队尾。
6. 连续答错至 HP=0 → 失败结果页 → 再练一次。
7. 全部答对 → 通关，得到星级和最佳分数；章节显示已通关；再次进入可以重新玩。
8. 进入错题本 → 看到刚才错题 → 重练 → 答对后该题从错题本移除。
9. 随机练习设置范围/题量 → 答题有即时反馈 → 结束有统计。
10. 模拟考试：设置时长/题量 → 考试中不能看到答案 → 有答题卡/倒计时 → 交卷后逐题回顾 → 错题进入错题本 → 自动交卷工作正常。
11. 设置中导出备份 → 刷新/清除数据 → 导入备份 → 题库、进度、错题都回来。
12. 重复导入同名章节 → 有确认；题集不变时进度保留；题集变化时按规则保留可保留的记录。
13. 通过 HTTPS 部署到 GitHub Pages 后：iPad Safari 添加到主屏幕、安卓 Chrome 安装；断网后重新打开仍可用。
14. 运行提取脚本：在已完成作业页导出 JSON → 传到平板 → 导入网站，能正常练习。

---

## 9. 实施顺序（建议按此推进）

1. **建骨架与测试基础**
   - 在 `stxp/` 创建目录结构、`README.md` 草稿、`.nojekyll`；
   - 写 `core.js` 的规范化、哈希、判分、洗牌、计分规则，配 `tests/core.test.mjs`；
   - 先跑通 Node 测试（用捆绑 Node 的绝对路径）。
2. **先做提取脚本 + 夹具**
   - 写 `chaoxing-extractor.user.js`，按第 6 节实现提取、UI、JSON 导出；
   - 用第 6.11 节的 DOM 夹具验证：容器识别、选项、答案、解析、缺失答案规则；
   - 这是风险最高、最需要用户真实页面验证的部分，尽早做。
3. **数据层与导入**
   - `store.js`（IndexedDB）、导入校验/合并、备份导出导入、示例题库；
   - 首页/课程页/导航与 Hash 路由；
   - 用示例题库跑通导入到展示。
4. **章节闯关 + 错题本**
   - 答题渲染、隐藏解析、提交判分、HP/连击/得分、队列重排、结果页；
   - 错题本列表、重练、移除；
   - 进度保存与首页统计。
5. **随机练习 + 模拟考试**
   - 设置页、抽题、考试答题卡/计时/交卷/回顾；
   - 离开确认、自动交卷。
6. **PWA 与打磨**
   - manifest、图标、Service Worker、离线测试；
   - 响应式（iPad/安卓/桌面）、暗色主题、音效、帮助页、备份 UI、无障碍；
   - 错误提示、配额错误、空状态。
7. **文档、打包与交付**
   - README：项目介绍、本地预览方法、GitHub Pages 部署步骤、油猴脚本安装、平板安装、导入题库、备份、更新缓存版本、常见问题；
   - 打 zip 包；最终跑一遍第 10 节验收清单；
   - 写最终汇报（见第 12 节）。

> 建议每完成一阶段就运行测试并更新待办；不要等全部写完才测。

---

## 10. 测试与验收清单

### 纯逻辑测试（Node 内置 test runner 即可）

- [ ] 文本规范化（空白、全半角、大小写、句末标点）。
- [ ] ID 稳定性：相同题目重复计算 ID 相同；答案/解析变化不影响 ID；重复题目去重规则。
- [ ] 判分：
  - 单选正确/错误/空选；
  - 多选完全一致、顺序不同、少选、多选（均判错）；
  - 判断题 A/B 与 对/错 归一化；
  - 填空题每空比较、多空、空输入、大小写/空白/全半角差异；
  - 主观题/缺答案题走自评，不自动判分。
- [ ] 章节状态机：HP、连击、得分、错题排队、通关、失败、星级、最佳成绩、attempts。
- [ ] 随机抽样范围、题量限制、不重复。
- [ ] 导入校验：错误 schema、缺字段、非法类型、重复题、合并同名课程、章节覆盖保留规则、坏数据不落库。
- [ ] 备份导入后的状态替换。

### 浏览器端手工/自动化验收

- [ ] 四种玩法都能进入、完成、退出。
- [ ] 答题前答案和解析确实不存在于可见内容（且不在 DOM 里可被轻易读到——至少在渲染上不出现）。
- [ ] 提交后：单选/多选/判断/填空的对错高亮、正确答案、解析都正确显示。
- [ ] 多选不误判、填空多空输入可用 iPad 软键盘。
- [ ] 章节失败/通关/下一章/再练一次。
- [ ] 错题本增删改与重练。
- [ ] 考试计时、答题卡、自动交卷、逐题回顾。
- [ ] 导出/导入备份，刷新后数据仍在。
- [ ] 同名章节重复导入的覆盖确认与进度保留。
- [ ] 手机/平板竖屏/横屏和桌面宽度下无横向滚动；按钮可点；导航正常。
- [ ] 关闭音效/减少动态效果设置生效（如果实现）。
- [ ] `file://` 不作为最终使用方式；通过本地 HTTP 服务和 GitHub Pages 测试。

### PWA 验收

- [ ] manifest 字段合法，图标文件和尺寸正确。
- [ ] 在 GitHub Pages 子路径下加载所有相对资源正常（查看 Network 无 404）。
- [ ] Service Worker 注册成功；断网后已加载页面可再次打开。
- [ ] iPad Safari 添加到主屏幕后全屏启动；安卓 Chrome/Edge 安装后可启动。
- [ ] 缓存更新：修改资源并递增版本后，重新加载能看到新版本（清缓存/SW 更新逻辑验证）。

### 提取脚本验收

- [ ] 在本地夹具页上命中所有测试结构，不重复提取、不把分组标题当题、不串选项。
- [ ] 题干去题号与题型标记；选项 key/文本正确；答案推断规则正确。
- [ ] `answerMissing` 绝不使用错误图标下的“我的答案”。
- [ ] 解析为空时保留题目并导出空解析。
- [ ] 导出 JSON 符合第 5.1 节格式，网站可成功导入。
- [ ] 真实学习通页面：**需要用户提供一份已完成作业页快照或实际试用验证**；如果尚未验证，最终汇报必须明确写出“选择器仅在合成夹具上验证，真实页面待用户确认”，不要隐瞒。

### 最终交付验收

- [ ] 站点文件、脚本、README、zip 齐全。
- [ ] 没有后端、没有外部 CDN、没有运行时报错、没有用户账号密码。
- [ ] 用户按 README 能从 GitHub Pages 安装并使用。
- [ ] 第 8 节的 14 步流程能完整走通。

---

## 11. 风险、限制与待确认事项

1. **真实学习通 DOM 可能与开源项目夹具不同**（最大风险）。处理：先用选择器+夹具实现，再向用户索取一份已完成作业查看页的 HTML 快照（“网页，仅 HTML”另存），修选择器；不要索取账号密码。也可让用户在真实页面执行脚本后反馈诊断信息。
2. **iframe 内 UI**：脚本在 frame 内注入，按钮可能出现在作业区域的右下角；要测试跨域 iframe 是否被正确匹配。不要强制改造成依赖父页面。
3. **字体加密**：部分页面用 `font-cxsecret` 自定义字体，纯文本会乱码。MVP 检测并警告；如需支持，另做解码（注意参考项目的 GPL 许可）。
4. **缺标准答案**：已完成/已批阅页面上的错题有时只显示“我的答案: A”和错误图标，不显示正确答案。不得把错误答案当正确答案。网站端把这类题作为“仅自评/缺答案”处理并提示。
5. **填空题判分**：学习通填空题可能有多个等价答案或多个空；MVP 先做严格规范化判分 + 多空支持。答案变体靠数组表达；需要更多语义时再扩展。导入时提醒用户检查。
6. **图片/公式离线**：远程图片在学习通 CDN 上，可能依赖登录或网络。提供 Base64 内嵌选项（体积变大），但默认关闭并明确提示。
7. **GitHub Pages 国内访问速度**：可能慢或偶发不可用。README 可提示可迁移到 Cloudflare Pages/Netlify 等静态托管（代码相对路径无需改动）。
8. **iOS 本地数据被清理**：Safari 可能在长期不访问后清理存储。设置页必须提供备份提醒和导出按钮；不实现云同步是用户明确选择。
9. **大题库/大图片**：IndexedDB 容量比 localStorage 大但仍需处理写入失败；导入前校验题量与文件大小，失败时给用户可读提示。
10. **GPL 许可**：参考项目是 GPL 许可，不要把它的代码整段复制到自己的项目里；仅参考公开的页面结构事实/选择器思路，独立实现。若复制代码，需遵守其许可证。
11. **GitHub 部署权限**：不要向用户索要密码或 Token。可生成 zip 和 Git 命令/Pages 设置步骤交给用户；若运行环境本身已有用户配置好的 GitHub 登录（如 git credential / gh），且用户明确要求部署，才可协助推送。
12. **Node 不在 PATH**：当前环境需使用第 3 节提供的绝对路径运行 Node；不要因此放弃测试。
13. **路线：不要做错**：用户要的是“已完成后隐藏答案再练”，不是“给新作业找答案”。不要做自动登录、自动答题、破解验证码。

---

## 12. 最终交付物与汇报格式

### 交付物

1. `stxp/` 完整可部署目录（含 `extractor/chaoxing-extractor.user.js`、`README.md`、图标、测试）。
2. `stxp-github-pages.zip`（或同名压缩包，便于上传/分发）。
3. README 必须包含：
   - 功能简介和截图/使用流程（可选）；
   - 本地预览方法（例如 `python -m http.server` 或 `npx serve`，不要依赖 `file://`）；
   - GitHub Pages 部署步骤（新建仓库 → 上传内容 → Settings → Pages → Deploy from a branch → main / root → 得到 URL）；
   - 油猴脚本安装步骤（Tampermonkey/Violentmonkey → 新建脚本/导入文件 → 打开已完成作业页 → 导出 JSON → 传到平板 → 导入网站）；
   - iPad 添加到主屏幕、安卓安装应用的步骤；
   - 备份导出/导入说明；
   - 更新站点时修改 `CACHE_VERSION` 的注意事项；
   - 已知限制（真实页面选择器需验证、缺答案、字体加密、远程图片、本地存储清理等）。
4. 测试记录：运行了哪些命令、通过了哪些用例；真实学习通页面是否验证过。

### 最终给用户的汇报（建议格式）

- 已完成的功能清单（按玩法列出）。
- 如何部署到 GitHub Pages（给可直接照做的步骤/命令）。
- 如何在电脑安装提取脚本、提取题库、传到平板并导入。
- 实际测试结果；明确说明哪些是合成夹具测试、哪些是真实页面测试。
- 已知限制和下一步建议（例如需要用户提供真实页面快照来校准选择器）。

> 接手者请保持务实：宁可明确报告“真实页面选择器尚未验证”，也不要假装完成。用户最在意的是核心体验：**题目空白作答 → 确定 → 判对错 → 再显示解析**，以及在平板上随时、离线反复刷题。
