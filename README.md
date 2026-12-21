# 树束 🌲 Tree of Threads

基于 Cloudflare Workers 的 AI 聊天系统。灵感来自 Tree of Thoughts — 将对话组织为不断生长、分叉、折叠的认知树。核心特性：**markdown 分支聊天**，用户可以沿着不同方向深入探索。适合 ADHD 宝宝。

一开始想叫 DAG，scatter/gather，fork 什么的。后来觉得 ToT 缩写好记就换这个了。中文名字想了半天，树束。

## 快速开始

```bash
npm install
npm run db:migrate    # 本地 D1 建表 / 升级（src/db/migrations）
npm run dev
```

访问 `http://localhost:8787`。

### 配置 AI 供应商

1. 登录后打开 `/providers.html`（侧边栏齿轮图标）
2. 输入 API endpoint（如 `https://api.openai.com/v1/chat/completions`）
3. 系统自动探测可用模型
4. 选择模型保存

每个用户有自己的 provider / 模型 / API key，互不可见。

### 本地 mock 模型（无需真实 key）

```bash
npm run mock          # http://127.0.0.1:8811/v1
```

然后在 `/providers.html` 填 `http://127.0.0.1:8811/v1/chat/completions`。model id 可以触发不同边界：
`mock-fast` / `mock-slow` / `mock-long` / `mock-error` / `mock-midfail` / `mock-hang` / `mock-usage`。
详见 [mock/README.md](mock/README.md)。

### 数据库

本地开发使用 wrangler 内置的 D1，迁移文件在 `src/db/migrations/`：

```bash
npm run db:migrate           # 本地
npm run db:migrate:remote    # 生产（wrangler 会先确认）
```

### Passkey 登录

系统使用 Passkey (WebAuthn) 认证，无密码。在 `/login` 页面输入邮箱注册即可。

> 已知风险（暂未修复）：注册接口不验证邮箱所有权，知道某人 email 的人可能抢先注册或追加凭据。修复方向见 [ADR-024](docs/ADR/024.auth.multi-user-ownership.md)。

### 开发登录旁路（仅测试）

设置 `ALLOW_DEV_LOGIN=1`（见 `.dev.vars.example`）后可用：

```bash
curl -c cookies.txt -X POST localhost:8787/api/auth/dev-login \
  -H 'Content-Type: application/json' -d '{"data":{"email":"dev@test.local"}}'
```

生产环境绝对不要设置这个变量。

## 测试

```bash
npm test                 # typecheck + 纯函数单测 + 集成测试
npm run test:unit        # vitest，不起 worker
npm run test:integration # mock LLM + wrangler dev + 真实 API（isolated state）
npm run test:e2e         # Playwright + 系统 Edge 跑真实前端
```

集成测试覆盖并发发送（2 / 20 条）、多用户与 provider 隔离、断线重连、停止、重试、上游失败、节点/会话删除、导出。
浏览器 E2E 覆盖流式渲染、点击标题开分支、同层/子分支切换、路径树导航、快捷键、深色模式、全文搜索、刷新恢复、导出、重命名、设置页、删除。

## 界面

- **三栏**：左侧会话与搜索，中间 focus 路径流，右侧当前会话的路径树（≥1280px）。窄屏时路径树进入左栏「会话 / 路径」tab，再窄则左栏变抽屉。
- **路径树**：缩进 + 状态圆点 + focus 高亮，可折叠、可用方向键导航；虚线节点是还没走的 `##` 标题。
- **分支导航**：每条回答底部有子分支 chips、同层 `X/N` 上下切换、未探索标题；点 `##` 标题即可开新分支。
- **搜索**：侧栏搜索框同时过滤会话标题和消息内容，消息结果带匹配片段，点击直接跳到树上对应节点。
- **Composer**：模型选择、停止/发送合在输入框内；支持 Enter 发送、Shift+Enter 换行、IME。
- **主题**：浅色/深色/跟随系统（右上角 `⋯` 或设置页），选择保存在浏览器。
- **设置**：`/settings` 统一管理供应商与模型、外观、账户；`/providers.html` 仍可直接访问。
- **快捷键**：`Alt+←/→/↑/↓` 父节点 / 最新子节点 / 同层切换；路径树内用方向键与 Enter。

## 架构

```
Browser ──SSE──> Worker (Hono) ──> ChatSessionDO (per conv) ──> AI API
                    │                      │
                    └────── D1 ◄───────────┘
```

- **Worker**：鉴权、conversation 创建、SSE 转发。不写 chat 节点。
- **ChatSessionDO**：每会话一个。唯一的聊天写入入口：分配 2-byte idx、解析 parent/prefix、构建上下文、插入/更新节点、流式生成、按节点广播。
- **SSE**：流式传输与断线恢复，不用 WebSocket。订阅粒度是单个节点，同一会话的多个分支可以同时流式。
- **状态**：`streaming → complete | error | interrupted`。部分内容永远不会因为报错被清空；重试会覆盖答案而不是追加。
- **上下文**：从根到 focus 的路径，一次批量查询取出；超出字符预算（默认 60k，`CONTEXT_MAX_CHARS`）时丢弃最旧的节点并注入提示。

### 主要接口

| 接口 | 说明 |
| --- | --- |
| `POST /api/chat/send/stream` | 发送消息（不带 `conv_id` 则新建会话），SSE |
| `POST /api/chat/send` | 同上，非流式，返回 JSON（脚本/测试用） |
| `GET /api/chat/node/stream` | 订阅节点：重放已完成内容或接入进行中的流 |
| `GET /api/chat/node/status` | 节点状态 / 内容 / 用量 |
| `POST /api/chat/node/retry` | 用原 user 消息重新生成 |
| `POST /api/chat/node/abort` | 停止生成（保留已生成内容） |
| `POST /api/chat/node/delete` | 删除节点及其子树 |
| `GET /api/chat/list` | 当前用户的会话列表 |
| `GET /api/chat/search` | 全文搜索当前用户的 user/assistant 内容，返回匹配片段 |
| `GET /api/chat/tree` | 会话 + 全部节点（含 hex idx / prefix） |
| `GET /api/chat/export` | 导出当前 focus 路径为 Markdown（`format=json` 导出全树） |
| `POST /api/chat/conversation/rename` / `delete` | 会话管理 |
| `/api/provider/*` | 当前用户的 provider / 模型配置 |

未登录访问 `/api/chat/*`、`/api/provider/*` 返回 `401 {data:null, em:"unauthorized"}`（ADR-008 的有意例外）。

## 目录结构

- `src` 后端（Hono + D1 + Durable Object）
- `public` 前端（vanilla JS，本地 vendor 的 marked + DOMPurify）
- `src/db/migrations` D1 迁移（schema 的权威来源，`schema.sql` 供新装参考）
- `mock` 零依赖 OpenAI 兼容 mock LLM
- `test` 单测 / 集成 / 浏览器 E2E

## 设计决策

所有架构决策记录在 `docs/ADR/` 目录下。核心决策：

| ADR | 主题 |
|-----|------|
| [009](docs/ADR/009.chat.tree-structure.md) | 聊天数据结构：树 |
| [010](docs/ADR/010.chat.focus-pointer.md) | Focus 指针管理上下文 |
| [014](docs/ADR/014.chat.markdown-branching.md) | Markdown 标题 = 分支入口 |
| [015](docs/ADR/015.chat.node-schema.md) | 节点数据模型（合并行、2-byte ID、parents 前缀） |
| [016](docs/ADR/016.chat.context-path.md) | 上下文：只看根到 focus 路径 |
| [018](docs/ADR/018.auth.passkey.md) | 认证：Passkey |
| [019](docs/ADR/019.auth.session.md) | Session：users JSON 多设备 |
| [020](docs/ADR/020.auth.cookie-format.md) | Cookie：binary pack + base64 |
| [022](docs/ADR/022.arch.durable-objects-ai-proxy.md) | Durable Objects 作为 AI 代理 |
| [024](docs/ADR/024.auth.multi-user-ownership.md) | 多用户、conversations 表、API 鉴权 |
| [025](docs/ADR/025.chat.do-owns-writes.md) | 写入与 idx 分配收敛到 DO |
| [026](docs/ADR/026.chat.sse-node-subscription.md) | SSE 按节点订阅、中断/重试语义 |
| [027](docs/ADR/027.chat.context-budget.md) | 上下文预算与截断 |
| [028](docs/ADR/028.dev.mock-llm-and-integration-tests.md) | mock LLM 与测试策略 |
| [029](docs/ADR/029.ui.shell-and-navigation.md) | 界面：三栏壳、路径树、分支导航、主题 |
| [030](docs/ADR/030.chat.full-text-search.md) | 全文搜索：LIKE + 匹配片段，暂不引入 FTS5 |

## 技术栈

- **运行时**：Cloudflare Workers ([ADR-002](docs/ADR/002.runtime.cloudflare-workers.md))
- **后端**：Hono ([ADR-003](docs/ADR/003.backend.hono.md))
- **前端**：Vanilla JS + vendored marked.js / DOMPurify ([ADR-004](docs/ADR/004.frontend.vanilla-js.md))
- **数据库**：D1 + Durable Objects（SQLite-backed）
- **认证**：WebAuthn (@simplewebauthn/server)
- **API 风格**：`/api/{domain}/{verb}`，响应 `{ data, em }` ([ADR-008](docs/ADR/008.api.style.md))

## 已知限制 / 下一步

- **Passkey 注册劫持未修**：注册不验证邮箱所有权，见 ADR-024。没有自动化测试，靠人工验证。
- **Passkey challenge 存在 isolate 内存**：`register/options` 与 `register/verify` 落到不同 Worker isolate 时会偶发 `challenge expired`，也尚未持久化（同样属于 passkey 流程，本轮未动）。
- **分支摘要未做**（ADR-011）：长分支现在靠字符预算丢弃最旧节点（ADR-027），更优雅的做法是让模型压缩旧分支。
- **上下文按字符估算**，不是真实 token；不同 tokenizer 会有偏差。
- **API key 明文存在 D1**；没有速率限制和调用配额。
- **DO 被驱逐后无法续写**：已生成的部分会保留，状态变 `interrupted`，由用户重试（不自动重启，避免重复扣费）。
- 会话只有 owner 可读；没有分享/公开只读链接。

## License

See [LICENSE](LICENSE).
