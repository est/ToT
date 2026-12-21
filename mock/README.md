# Mock LLM Server

零依赖的本地 OpenAI 兼容 mock 服务，用于集成测试。纯 ESM，Node 22，不需要 `npm install`。

文件：`mock/llm-server.mjs`

## 启动

```bash
node mock/llm-server.mjs --port 8811
```

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--port <n>` | `8811` | 监听端口 |
| `--host <addr>` | `127.0.0.1` | 绑定地址（`0.0.0.0` 可让容器/局域网访问） |
| `--chunk-delay <ms>` | `15` | SSE chunk 之间的间隔（`mock-slow` 固定 400ms） |
| `--fail-first` | 关 | 第一个 chat 请求返回 HTTP 500，之后恢复正常 |
| `--require-key <key>` | 关 | 校验 `Authorization: Bearer <key>`，不匹配返回 401 |
| `--help` | | 打印用法 |

启动日志（stderr）：

```
[mock-llm] listening on http://127.0.0.1:8811 chunk-delay=15ms fail-first=false require-key=no
```

## 接入应用

应用拼接 URL 的方式是 `${base_url}${endpoint}/chat/completions`，所以 `base_url=http://127.0.0.1:8811`、`endpoint=/v1` 时实际请求 `http://127.0.0.1:8811/v1/chat/completions`。

### 方式一：页面

打开 `/providers.html`，URL 填：

```
http://127.0.0.1:8811/v1/chat/completions
```

探测（`GET /v1/models`）会列出全部 mock 模型，勾选需要的即可。第一个模型会成为默认模型。

### 方式二：API

```bash
curl -s -X POST http://127.0.0.1:8787/api/provider/create \
  -H 'Content-Type: application/json' \
  -d '{
    "data": {
      "provider_name": "mock",
      "base_url": "http://127.0.0.1:8811",
      "endpoint": "/v1",
      "api_format": "openai",
      "models": [
        { "model_id": "mock-fast" },
        { "model_id": "mock-usage" }
      ]
    }
  }'
```

如果服务端用 `--require-key` 启动，再加上 `"api_key": "<key>"`。注意 API 的 `endpoint` 要填 `/v1`（应用自己会补 `/chat/completions`），不要填 `/v1/chat/completions`，否则会请求成 `.../chat/completions/chat/completions`。

`/api/provider/*` 受 `requireUser` 保护，curl 直接调用会返回 `401 {"em":"unauthorized"}`。需要带上登录后的 session cookie：

```bash
curl -s -X POST http://127.0.0.1:8787/api/provider/create \
  -H 'Content-Type: application/json' \
  -b 'session=<从浏览器复制的 session cookie>' \
  -d '{ ... }'
```

最省事的方式还是用 `/providers.html` 页面添加。

服务端提供：

- `GET /v1/models`、`GET /models` — OpenAI list 格式，包含全部 7 个模型 id
- `POST /v1/chat/completions`、`POST /chat/completions` — `stream: true|false`

## 模型行为

| model | 行为 | 覆盖的场景 |
| --- | --- | --- |
| `mock-fast` | 确定性 markdown，约 8 个小 chunk，默认 15ms 间隔 | 正常流式渲染、SSE 解析、Markdown 分块 |
| `mock-slow` | 与 `mock-fast` 内容相同，每个 chunk 间隔 400ms | 客户端增量渲染、加载态、取消按钮 |
| `mock-long` | 约 40KB（40451 字符）重复 markdown，按 4000 字符分块 | 长上下文 / token 预算 / 滚动性能 |
| `mock-error` | 收到请求后立即返回 HTTP 500 JSON | 上游错误处理 |
| `mock-midfail` | 先发 2 个 chunk，然后直接 destroy socket（无 finish、无 `[DONE]`） | 流中断、重试、半截消息持久化 |
| `mock-hang` | 发响应头和 1 个 chunk 后既不结束也不再发送 | 超时、AbortController、僵尸流清理 |
| `mock-usage` | 正常内容；流式时在 `[DONE]` 前最后一个 chunk 带 `usage` | usage 解析、`stream_options.include_usage` |

补充说明：

- 未知的 `model`（例如 `gpt-4o`）回退到 `mock-fast`。
- `mock-midfail` / `mock-hang` 无论 `stream` 传什么，都按流式语义处理。
- `usage` 挂在 `finish_reason: "stop"` 的那个最终 chunk 上（内容是 `delta: {}`），紧随其后是 `data: [DONE]`。传 `stream_options: {"include_usage": true}` 时其他模型也会带 usage。非流式响应始终带 usage。
- `mockAnswer(userText)` 是纯函数导出，输出由最后一条 user 消息的 FNV-1a 哈希决定，同一输入永远得到相同文本。文本包含且仅包含两个 `## ` 标题（`## Alpha`、`## Beta`），每节都有一段引用最后一条 user 消息的段落和一个 fenced code block。
- 响应 `id` 形如 `chatcmpl-mock-<hash>-<seq>`；hash 由 model + 最后一条 user 消息决定，seq 每次请求自增。

## curl 示例

### 流式

```bash
curl -N -X POST http://127.0.0.1:8811/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-fast","messages":[{"role":"user","content":"Hello there"}],"stream":true}'
```

输出为 8 个 `delta.content` chunk、1 个 `finish_reason:"stop"` chunk，然后：

```
data: [DONE]
```

### 非流式

```bash
curl -s -X POST http://127.0.0.1:8811/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-fast","messages":[{"role":"user","content":"Hello there"}],"stream":false}'
```

### 模型列表

```bash
curl -s http://127.0.0.1:8811/v1/models
```

### 错误 / 中途断流 / 挂起

```bash
# 500
curl -s -w '\nstatus=%{http_code}\n' -X POST http://127.0.0.1:8811/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-error","messages":[{"role":"user","content":"x"}],"stream":true}'

# 连接被切断：curl exit 18，且输出里没有 [DONE]
curl -N -s -X POST http://127.0.0.1:8811/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-midfail","messages":[{"role":"user","content":"x"}],"stream":true}'
echo "curl exit=$?"   # 18 = partial file / 连接中断

# 挂起：1 秒后客户端超时（curl exit 28）
curl --max-time 1 -N -s -X POST http://127.0.0.1:8811/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-hang","messages":[{"role":"user","content":"x"}],"stream":true}'
```

### 鉴权与 fail-first

```bash
node mock/llm-server.mjs --port 8812 --require-key sekret &
# 401
curl -s -w '\nstatus=%{http_code}\n' http://127.0.0.1:8812/v1/models
# 200
curl -s -o /dev/null -w 'status=%{http_code}\n' \
  -H 'Authorization: Bearer sekret' http://127.0.0.1:8812/v1/models

node mock/llm-server.mjs --port 8813 --fail-first &
# 第一次 500，第二次 200
curl -s -o /dev/null -w 'first=%{http_code}\n' -X POST http://127.0.0.1:8813/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-fast","messages":[{"role":"user","content":"a"}],"stream":false}'
curl -s -o /dev/null -w 'second=%{http_code}\n' -X POST http://127.0.0.1:8813/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"mock-fast","messages":[{"role":"user","content":"a"}],"stream":false}'
```

### 断言流式内容

```bash
node --input-type=module -e '
import fs from "node:fs";
import { mockAnswer } from "./mock/llm-server.mjs";
const lines = fs.readFileSync("sse.txt", "utf8").split("\n").filter((l) => l.startsWith("data: "));
const done = lines.pop();
const content = lines.map((l) => JSON.parse(l.slice(6)))
  .map((c) => c.choices[0]?.delta?.content || "").join("");
console.log(done, content === mockAnswer("Hello there"));
'
```

其中 `sse.txt` 是上面 `curl -N` 的输出。

## 日志

每个请求在结束时向 stderr 打一行（中途断开的请求在连接关闭时打）：

```
[mock-llm] POST /v1/chat/completions model=mock-fast msgs=2 chars=19 stream=true status=200 aborted=false last_user="Hello there" dur=150ms
```

`aborted=true` 表示客户端在响应完成前断开。此时服务端停止写 chunk，不会崩溃（EPIPE/ECONNRESET 已吞掉）。

## 关闭

`SIGINT` / `SIGTERM` 会触发优雅关闭：停止接受新连接、销毁挂着的连接（包括 `mock-hang`），然后退出 0。

```bash
kill -TERM <pid>
```
