# Supabase 配置说明（一次性，约 5 分钟）

应用只需要 Supabase 的 **Project URL** 和 **anon / publishable key** 两个公开值。它们会写进 `config.js` 并随静态站点公开，这是设计如此；真正的访问边界是数据库里的 RLS 规则（`migrations/0001_init.sql`）。

**不要**把 `service_role` key、数据库密码、DeepSeek API Key 填进任何提交到仓库的文件。

## 步骤

1. 打开 <https://supabase.com> 注册并登录（可用 GitHub 或邮箱）。
2. **New project**：名字随意（如 `stxp`），数据库密码点“Generate a password”保存到自己密码管理器即可（应用用不到它），Region 选离你近的（如 `Southeast Asia (Singapore)` 或 `Northeast Asia (Tokyo)`）。等待 1–2 分钟创建完成。
3. 左侧 **SQL Editor** → **New query** → 把本仓库 `supabase/migrations/0001_init.sql` 的全文粘贴进去 → **Run**。看到 `Success` 即可（脚本可重复执行）。
4. 左侧 **Authentication → Emails（或 Sign In / Providers → Email）**：
   - 确认 Email 登录已启用；建议关闭 “Confirm email” 之外的无关开关保持默认即可。
   - 打开 **Email Templates**，把 **Magic Link** 和 **Confirm signup** 两个模板的正文改为包含 6 位验证码，例如：

     ```html
     <h2>刷题通关登录验证码</h2>
     <p>你的验证码是：<strong>{{ .Token }}</strong>（10 分钟内有效）</p>
     <p>如果不是你本人操作，忽略这封邮件即可。</p>
     ```

     说明：应用用的是邮箱验证码登录，Supabase 默认模板只有链接没有数字，所以需要加 `{{ .Token }}`。
   - 左侧 **Authentication → URL Configuration**：把 **Site URL** 设为你的站点地址 `https://daphnne411.github.io/Practice-Problems-Mini-Challenge/`，并在 **Redirect URLs** 里加入同一地址和 `http://localhost:8000/`（本地测试用）。应用本身只用验证码，不依赖跳转链接，但配置后更稳妥。
5. 左侧 **Project Settings → API**（或 **Data API**）复制：
   - **Project URL**，形如 `https://xxxxxxxx.supabase.co`
   - **anon / publishable** key（`sb_publishable_...` 或 `eyJ...` 开头的公开 key）
   
   把这两个值填入仓库根目录的 `config.js`：

   ```js
   export default {
     supabaseUrl: 'https://xxxxxxxx.supabase.co',
     supabaseAnonKey: 'sb_publishable_...'
   };
   ```

6. 推送到 GitHub `main` 后，GitHub Actions 会自动重新发布。打开站点 → 设置 → 刷题账号 → 输入邮箱 → 收验证码 → 登录。

## 免费额度与限制（以 Supabase 官网当前说明为准）

- 免费层含约 500 MB 数据库、50,000 月活用户，个人刷题用量远低于上限。
- 免费项目连续约 7 天无任何请求会进入暂停（休眠）状态：数据保留，需到控制台点 Restore 恢复。
- 内置邮件服务限流较严（约每小时 2 封，且只能发给项目成员邮箱）。自用一台电脑 + 一台平板够用；频繁退出重登时可能需等待，或在 Authentication → SMTP 配置自己的发信服务。

## 本地验证

未填写 `config.js`（保持空字符串）时，应用运行在纯本地模式，不显示登录入口，其余功能不受影响。配置后可用 `tools/mock-supabase.mjs` 在本地模拟服务做双设备测试，无需连接真实项目。
