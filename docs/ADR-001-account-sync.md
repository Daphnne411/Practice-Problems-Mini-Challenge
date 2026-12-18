# ADR-001：账号与跨设备同步

- 状态：已采纳（2026-12-17）
- 范围：刷题账号登录、云端表结构、权限边界、本地离线队列、冲突合并、账号切换隔离
- 不在范围：学习通登录/提取逻辑、AI 翻译请求格式（均保持原样）

## 1. 背景

此前版本是纯本地 PWA：题库、译文、进度、错题、设置只存在单台设备的 IndexedDB（`stxp` 库的 `kv` 表）。用户需要在电脑导入题库并联网翻译，在平板登录同一账号后直接看到题库、译文、进度和错题；首次拉取后支持离线作答，联网后自动补传。网站账号与学习通账号完全无关。

## 2. 决策

### 2.1 认证：Supabase Auth 邮箱 6 位验证码（OTP）

- 不保存密码，不引入密码找回流程。
- 客户端直接调用 Auth REST：
  - 发送：`POST {url}/auth/v1/otp`，body `{ email, create_user: true }`
  - 校验：`POST {url}/auth/v1/verify`，body `{ type: "email", email, token }`
  - 刷新：`POST {url}/auth/v1/token?grant_type=refresh_token`，body `{ refresh_token }`（Supabase 默认轮换 refresh token，每次刷新后必须落盘新的 `refresh_token`）
  - 退出：`POST {url}/auth/v1/logout`（Bearer access token）
- 选用验证码而非魔法链接的原因：iPad 主屏幕 PWA 中点击邮件链接会跳出独立应用上下文，验证码可以直接在应用内输入。
- 前提：Supabase 控制台需把 “Magic Link” 与 “Confirm signup” 邮件模板改为包含 `{{ .Token }}`（设置步骤见 `supabase/README.md`）。免费内置邮件服务每小时约 2 封、且只发给项目成员邮箱；个人自用、设备都用本人邮箱时够用，频繁重登可能需要等待。
- 会话（`access_token` / `refresh_token` / `expires_at` / `user{id,email}`）保存在 `localStorage["stxp.auth.v1"]`，不进入 `data` 快照、备份或同步 payload。

### 2.2 客户端接入：原生 HTTPS REST，不引入 SDK 与构建步骤

- 项目保持零运行时依赖、零构建、GitHub Pages 直接托管 ES Modules。
- 不使用公共 CDN 加载 `@supabase/supabase-js`；也不为单一依赖引入打包链。
- 所需接口只有 4 个 Auth 端点和 PostgREST 的 `GET / POST(upsert) / DELETE`，封装在 `cloud.js`（约 200 行），`fetch` 可注入以便 Node 测试。
- 风险与对策：刷新令牌轮换、401 单飞刷新后重试一次、刷新失败进入“登录已过期”状态并保留 outbox。

### 2.3 公开配置

- `config.js`（可提交，值本质公开）：`export default { supabaseUrl, supabaseAnonKey }`。
- `config.example.js` 为模板；配置为空字符串时应用运行在**纯本地模式**，不显示登录入口，所有功能照常。
- 安全边界是 RLS 而不是隐藏 anon key；`service_role` key 永不出现在浏览器、仓库、文档或测试中。

### 2.4 稳定实体 ID（跨设备可合并的前提）

| 实体 | ID 规则 | 说明 |
| --- | --- | --- |
| 课程 | `c_` + hash(normalizeText(课程名)) | 两台设备各自导入同名课程会得到同一 ID，合并时去重；改名不改变 ID |
| 章节 | `ch_` + hash(normalizeText(章节名)) | 与课程 ID 组成复合键，不同课程下的同名章节互不冲突 |
| 题目 | `q_` + hash(题型 + 规范化题干 + 规范化选项)（沿用现有 `questionId`） | 答案/解析/译文不参与哈希，修改它们不丢进度 |
| 进度 | `(course_id, chapter_id)` | |
| 错题 | `course_id|chapter_id|question_id` | |
| 设备 | 本机随机 `deviceId`（`crypto.randomUUID()`） | 用于进度/错题计数器归属，不参与账号隔离 |

旧版本随机 UUID 课程/章节 ID 不做迁移（用户确认旧本地数据无需保留）；旧 `kv` 表原样保留不读取。

### 2.5 云端表结构（Postgres，全部含 `user_id`）

| 表 | 主键 | 内容 |
| --- | --- | --- |
| `courses` | `(user_id, id)` | `name, is_demo, created_at, updated_at, deleted_at` |
| `chapters` | `(user_id, course_id, id)` | `name, created_at, updated_at, deleted_at`；FK → `courses` |
| `questions` | `(user_id, course_id, chapter_id, id)` | `data jsonb`（题干/选项/答案/解析等，不含译文）、`translation jsonb`、`updated_at, deleted_at`；FK → `chapters` |
| `progress` | `(user_id, course_id, chapter_id)` | `data jsonb`（见 2.6）、`updated_at`；FK → `chapters` |
| `wrong_items` | `(user_id, key)` | `course_id, chapter_id, question_id, data jsonb`（见 2.6）、`updated_at` |
| `preferences` | `(user_id)` | `data jsonb`（仅 `theme, sound`）、`updated_at` |

- 所有时间戳 `bigint`（毫秒，客户端时钟）用于冲突裁决；`server_updated_at timestamptz` 由触发器写入，仅作审计。
- **写入走数据库函数而非直接表 upsert**：`POST /rest/v1/rpc/stxp_upsert_<table>`（body `{p_rows:[...]}`）。函数为 `SECURITY INVOKER`、`user_id` 一律取 `auth.uid()`：LWW 表用 `ON CONFLICT ... DO UPDATE ... WHERE excluded.updated_at >= 旧值` 条件更新；`progress`、`wrong_items` 与题目译文在库内调用 `stxp_merge_*` 做并集合并。这样两台设备离线并发推送同一行也不会丢数据（测试里用同一语义的假服务端验证）。读取直接 `GET /rest/v1/<table>` 由 RLS 过滤。删除云端数据调用 `stxp_delete_my_data()`。
- 删除一律用墓碑（`deleted_at > 0` 或 `wrong_items.data.deletedAt`），不物理删除行，避免另一台离线设备把已删记录“复活”。
- `updated_at` 表示内容/存活状态变化；`translation.updatedAt` 单独裁决译文。
- 永不上云：`ai.apiKey`、AI 接口地址/模型（属设备本地秘密配置）、会话令牌、学习通凭据/Cookie/Token、原始页面 DOM。

### 2.6 冲突策略（确定性、可交换、幂等）

| 数据 | 策略 |
| --- | --- |
| 课程/章节名称、示例标记、删除 | 行级 LWW：`updated_at` 大者胜；相等时取本地（`>=`）。删除行同时把 `deleted_at` 设为 `updated_at`。 |
| 题目内容（答案/解析） | 行级 LWW（题目 ID 由题干/选项哈希，内容几乎不变）。 |
| 译文 | 取 `translation.updatedAt` 更大者；与题目行是否删除无关。 |
| 章节进度 | 并集合并：`mastery` 键并集；`cleared` 取或；`bestStars/bestScore/bestCombo` 取最大；`lastPlayedAt` 取最大；`attempts` 改为按设备计数 `attemptsByDevice{deviceId:n}`，每设备取最大后再求和，避免重复同步导致计数翻倍。 |
| 错题 | 每个设备维护 `counts{deviceId:{n, at, answer}}`，合并时每设备取 `at` 更新的一条（相同取 n 大者）；`deletedAt` 取最大。条目存活当且仅当存在 `at > deletedAt` 的计数；总次数 = 存活计数之和；`lastAt/lastAnswer` 取存活计数中 `at` 最大者。错题重练答对写入 `deletedAt = now`，之后任一设备再次答错（`at` 更大）会自然复活。 |
| 偏好设置 | 整对象 LWW（`updated_at` 大者胜）。 |
| 已删除章节的进度/错题 | 合并时按墓碑过滤，不再展示；云端残留行忽略。 |

### 2.7 同步流程与离线队列

- 本地写入优先：所有改动先写 IndexedDB 快照并把受影响实体**整行快照**写入 `outbox`（按实体键合并，只保留最新一条，带递增 `seq`）。outbox 条目本身就是完整 upsert payload（含墓碑），天然幂等。
- 同步（单飞）：刷新令牌 → 分批 upsert outbox（每批 100 行，顺序：courses → chapters → questions → progress → wrong_items → preferences）→ 清除 `seq <= 已推送最大 seq` 的 outbox 条目 → 分页全量拉取六张表（`limit/offset`，每页 1000）→ 本地按 2.6 合并 → 写快照与 `lastSyncedAt`。若同步期间又有新写入（更大 seq），保留并安排下一轮。
- 触发：本地变更后防抖 2 秒、`online` 事件、页面恢复可见、手动“立即同步”、定时 60 秒；失败按 2s/5s/15s/30s/60s 退避，网络恢复后重试。
- 401：单飞刷新后重试一次；仍失败则进入“登录已过期”，outbox 与本地数据完整保留，界面提示重新登录同一账号即可续传。
- 全量拉取而非增量游标：个人题库规模小（百至数千题），全量拉取实现简单且不会因游标漏数据。

### 2.8 首次登录与账号隔离

- 本地数据带 `ownerId`（未登录为 `local`，登录后为 `user.id`）。
- 登录后检查云端是否有数据、本地是否有数据：
  - 云端空、本地有：询问“把本机题库上传到账号”或“暂不上传”。选择上传则把本地全部实体入队并同步。
  - 云端有、本地空：直接拉取。
  - 两边都有：询问“合并本机与账号（推荐）”或“以账号为准（清空本机）”。后者先本地覆盖再同步；任何选择都明确告知。
  - 本地缓存属于另一个账号（会话过期后换号）：提示风险；确认后清除本机缓存与 outbox 再拉取新账号数据。
- 退出登录：立即清空内存视图、本地账号快照、outbox 与同步元数据；保留 `deviceId` 与本机 AI 秘密配置（不随账号走）。云端数据不受影响。界面确认框写明这一点。
- 账号 A 的数据在退出后不会残留给账号 B。

### 2.9 备份/恢复与账号

- 备份格式 `stxp-backup/v2`：`{ schema, exportedAt, banks, progress, wrong, settings:{theme,sound,ai:{endpoint,model}}, schemaVersion: 2 }`，**永不包含 `apiKey`**。导入兼容 v1（同样剔除 `apiKey`）。
- 已登录时恢复备份：确认后替换本机数据，并把备份全部实体入队、对本地原有而备份没有的实体写墓碑，使账号云端与备份一致（界面明确告知“云端中备份未包含的内容会被移除”）。
- 设置页提供“删除云端数据”（需输入确认，逐表 DELETE 本账号行）与“清空本机数据”；退出登录说明见 2.8。

## 3. 被否决的方案

- **打包 `@supabase/supabase-js`**：需要引入 npm 依赖、打包步骤与 CI 改动，收益仅是省约 200 行 REST 封装。
- **公共 CDN 运行时加载 SDK**：离线不可用、供应链与可用性风险。
- **整库快照覆盖式同步**：陈旧设备会覆盖新数据，不满足并发要求。
- **事件日志逐条上传**：数据量无界、清理复杂；当前只需每题/每章汇总状态。
- **物理删除**：离线设备会复活已删记录。

## 4. 待真实验证

- 真实 Supabase 项目的 Auth 邮件模板、OTP 发送频率、刷新令牌轮换、RLS 双账号隔离。
- 本地 mock 服务（`tools/mock-supabase.mjs`）只能模拟 REST 语义与 RLS 过滤，不等同于 Postgres；迁移 SQL 需在用户创建项目后于 SQL Editor 实际执行确认。
