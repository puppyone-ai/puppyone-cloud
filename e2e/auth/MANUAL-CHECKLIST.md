# Google / GitHub 第三方登录发版前手动检查清单

第三方 OAuth（Google / GitHub）需要真实外部身份提供商与回调域名，不适合放入自动化 CI。每次发布到 `main`（或变更 `/login`、`/auth/callback`、Supabase OAuth 配置、Desktop 登录回调逻辑）前，由发版负责人或测试人员在 **staging（`qubits`）** 上按本清单逐项验证。

> 取消、报错、Open-Redirect 防护、PKCE 透传等分支已由前端单测覆盖：
> - `frontend/tests/auth/auth-contracts.test.ts`
> - `frontend/tests/auth/login-page.test.tsx`
> - `frontend/tests/auth/oauth-error-branches.test.tsx`

## 前置检查

- [ ] 目标环境 `NEXT_PUBLIC_AUTH_EMAIL_ONLY` 未设为 `true`，且 `/api/v1/auth/methods` 返回包含 `google` 与 `github`。
- [ ] Supabase Auth 的 Redirect URLs 白名单包含目标域名的 `/auth/callback`。
- [ ] 准备 1 个已注册的测试账号与 1 个未注册过的测试邮箱（或使用无痕浏览器窗口避免污染主会话）。

## 1. Web 端 Google 登录

- [ ] **正常登录（老账号）**：打开 `/login`，点击 **Continue with Google**，在 Google 授权页完成登录 → 自动经 `/auth/callback` 回到 `/home`，右上角/侧边栏显示正确头像与邮箱。
- [ ] **正常注册（新账号）**：用未注册过的 Google 账号完成授权 → 触发初始化流程（显示设置中提示），正常进入空间并创建默认个人空间。
- [ ] **取消授权**：点击 **Continue with Google**，在 Google 页面点击取消/返回 → 回到 `/login`，页面显示 `"Sign-in was cancelled. You can try again."`，不出现死循环重定向，可立即重试。
- [ ] **携带邀请跳转**：未登录时访问 `/invite/<valid-token>` → 跳到 `/login?redirect=%2Finvite%2F...` → 点击 **Continue with Google** 完成登录 → 自动回到 `/invite/<valid-token>` 并加入对应空间。

## 2. Web 端 GitHub 登录

- [ ] **正常登录（老账号）**：打开 `/login`，点击 **Continue with GitHub**，完成授权 → 自动回到 `/home`，会话正常；刷新页面仍保持登录态。
- [ ] **正常注册（新账号）**：用未注册过的 GitHub 账号完成授权 → 正常完成首次初始化并进入空间。
- [ ] **取消授权**：在 GitHub 授权页点击 **Cancel** → 回到 `/login`，页面显示 `"Sign-in was cancelled. You can try again."`，URL 清理干净，可重试。
- [ ] **私有邮箱场景**：如果测试用 GitHub 账号设置了 Keep email addresses private，确认 Supabase 仍可获取主邮箱或返回明确提示（不出现白屏或 500）。

## 3. Desktop 端通过浏览器完成 Google / GitHub 登录

- [ ] **Desktop → Google**：在 PuppyOne Desktop 点击 Sign in → 系统浏览器打开 `/login?client=desktop&...` → 点击 **Continue with Google** 完成授权 → 浏览器经 `/auth/callback` 跳转到 Desktop 本地回环地址，结果页显示登录成功且 Desktop 切换到已登录态。
- [ ] **Desktop → GitHub**：同上，通过 GitHub 完成授权并确认 Desktop 正常登录。
- [ ] **Desktop 取消授权**：在浏览器第三方授权页取消 → 浏览器结果页明确提示已取消，Desktop 回到未登录态且可重新发起登录。
- [ ] **会话隔离**：在浏览器已登录 Web 账号 A 的前提下，用 Desktop 发起 Google/GitHub 登录账号 B → Desktop 登录成功后，Web 仍保持账号 A 登录态，未被覆盖。

## 4. 退出与清理

- [ ] 在 Web 退出登录，确认刷新 `/home` 跳回 `/login`，且 Desktop 的第三方登录会话不受影响。
- [ ] 在 Desktop 退出登录，确认 Web 的第三方登录会话不受影响。
