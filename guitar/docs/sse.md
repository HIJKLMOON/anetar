# SSE 持续推送：实现说明

本文记录「前端点击按钮 → 后端持续返回数据」这一功能的实现方式、接口约定和踩坑记录。

- 后端：`guitar/apps/lighthouse`（Go + Gin）
- 前端：`ane/apps/VueLe`（Vue 3 + TypeScript + Vite）

## 1. 整体链路

```mermaid
sequenceDiagram
    participant U as 用户
    participant V as SseComunication.vue
    participant P as Vite 代理
    participant G as Gin 后端

    U->>V: 点击「开始接收」
    V->>P: POST /api/stream
    P->>G: POST /stream（rewrite 剥掉 /api）
    G-->>P: 200 + text/event-stream
    G-->>V: event: open
    loop 每 500ms，共 20 次
        G-->>V: event: message
    end
    G-->>V: event: done
    V->>U: 实时渲染列表（自动滚动）
    U->>V: 点击「停止」
    V->>G: AbortController.abort()
    G->>G: ctx.Done() 触发，handler 返回
```

要点：**SSE 是单向通道**（服务端 → 客户端），请求方向仍然是一次普通的 `POST`。因此前端用 `fetch` 发起请求后只负责读流，不再轮询。

## 2. 后端实现

文件：`guitar/apps/lighthouse/cmd/client/main.go`

```go
r.POST("/stream", streamHandler)
```

### 2.1 路由为什么是 `/stream` 而不是 `/api/stream`

`VueLe/vite.config.ts` 里配置了代理：

```ts
proxy: {
  "/api": {
    target: "http://localhost:8080",
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/api/, ""),
  },
}
```

前端请求 `/api/stream` 时，代理会**剥掉 `/api` 前缀**再转发，后端实际收到 `/stream`。如果后端也注册成 `/api/stream`，就会被代理拼成 `/stream` 导致 404。

> 原来的 `r.POST("/api/steam")` 有两个问题：`steam` 是 `stream` 的拼写错误，且多带了 `/api` 前缀。

### 2.2 响应头

```go
c.Writer.Header().Set("Content-Type", "text/event-stream")
c.Writer.Header().Set("Cache-Control", "no-cache")
c.Writer.Header().Set("Connection", "keep-alive")
c.Writer.Header().Set("X-Accel-Buffering", "no") // 关掉 nginx 等反向代理的缓冲
c.Writer.WriteHeader(http.StatusOK)
flusher.Flush()
```

- header 必须在 `WriteHeader` **之前**设置，之后再改无效。
- `WriteHeader` 之后立刻 `Flush()` 一次，客户端 `fetch` 才能马上拿到 `response.body`；否则浏览器会等到拿到第一个数据块才 resolve。
- `X-Accel-Buffering: no` 是给 nginx 的提示，否则线上可能出现「数据攒到最后一次性吐出来」。

### 2.3 推送循环与断开感知

```go
ctx := c.Request.Context()
ticker := time.NewTicker(500 * time.Millisecond)
defer ticker.Stop()

for i := 1; i <= total; i++ {
    select {
    case <-ctx.Done():          // 客户端断开或前端 abort()
        log.Println("sse: client disconnected")
        return
    case now := <-ticker.C:
        if !writeEvent("message", payload) {
            return
        }
    }
}
```

`c.Request.Context()` 在连接关闭时会被取消，用户点「停止」（`AbortController.abort()`）同样会触发。**必须监听它并退出循环**，否则每次断开都会泄漏一个 goroutine。

`writeEvent` 每次写完都调用 `flusher.Flush()`，并利用 `Fprintf` 的返回值在写失败时提前结束。

> 也可以使用 Gin 的 `c.SSEvent()` / `c.Stream()`，但 `c.Stream` 依赖 `CloseNotify`（已废弃），手写 `http.Flusher` 更可控、不随 Gin 版本变化。

### 2.4 SSE 帧格式

每条事件是「若干字段行 + 一个空行」：

```
event: message
data: {"seq":1,"content":"持续输出的数据 #1","time":"2026-11-09T17:00:54.804707065+08:00"}

```

规范细节：

| 字段 | 说明 |
|---|---|
| `event:` | 事件名，缺省为 `message` |
| `data:` | 数据；多行 `data:` 会用 `\n` 拼接 |
| `id:` | 事件 ID，用于断线重连时的 `Last-Event-ID` |
| `retry:` | 重连间隔（毫秒），对 `fetch` 流无意义 |
| `: 注释` | 以冒号开头，常用作心跳 |

## 3. 接口约定

**请求**

```http
POST /api/stream
Content-Type: application/json
Authorization: Bearer <token>        # 前端从 localStorage 读取，有则带上

{"prompt": "持续输出的数据"}          # 可选，缺省时后端使用默认文案
```

**响应**：`200 OK`，`Content-Type: text/event-stream`

| event | 时机 | data |
|---|---|---|
| `open` | 连接建立 | `{"message":"connected","prompt":"..."}` |
| `message` | 每 500ms 一条，共 20 条 | `{"seq":n,"content":"<prompt> #n","time":"<RFC3339Nano>"}` |
| `done` | 20 条推送完毕 | `{"message":"stream finished","total":20}` |

实际报文（截断）：

```
event: open
data: {"message":"connected","prompt":"hi"}

event: message
data: {"content":"hi #1","seq":1,"time":"2026-11-09T17:00:54.804707065+08:00"}

...

event: done
data: {"message":"stream finished","total":20}

```

## 4. 前端实现

### 4.1 为什么不用 `EventSource`

`EventSource` 只支持 `GET`，无法携带请求体和自定义 header（如 `Authorization`）。本项目需要 `POST + JSON body + token`，所以只能用 `fetch` + `ReadableStream` 手工解析。

### 4.2 读取器：`src/shared/network/sse.ts`

导出：

- `SseEvent` — `{ event, data, id? }`
- `PostSseOptions` — `{ url, body?, signal?, headers?, onEvent }`
- `postSse(options)` — 发起请求并逐条回调，`signal` 中断或服务端结束时返回

解析流程：

1. `reader.read()` 拿到 `Uint8Array`，用 `TextDecoder` 以 `{ stream: true }` 解码后追加到 `buffer`。
   `stream: true` 很关键：一个汉字的 UTF-8 字节可能被切在两个 chunk 里，不加这个选项会解出乱码。
2. 按 `\r?\n\r?\n` 切分 `buffer`，**最后一段留回 buffer**（可能是半条事件）：

   ```ts
   const blocks = buffer.split(EVENT_BOUNDARY);
   buffer = blocks.pop() ?? "";
   ```

3. 每个完整块解析字段行，`:` 开头的注释行（心跳）跳过，无 `data` 的块直接丢弃。
4. 流结束后 `decoder.decode()` 冲掉残留字节，再处理 buffer 里剩下的最后一条。

### 4.3 组件：`src/features/book/components/SseComunication.vue`

| 交互 | 行为 |
|---|---|
| 「开始接收」 | 清空列表 → `new AbortController()` → `postSse()` |
| 「停止」 | `controller.abort()`，`fetch` 抛 `AbortError`，被识别为非错误 |
| 收到 `message` | 解析 JSON，追加 `序号. 内容` 并自动滚到底部 |
| 收到 `done` | 追加结束标记，结束 loading 状态 |
| 组件卸载 | `onBeforeUnmount(stop)`，避免离开页面后连接悬挂 |

`streaming` 同时驱动按钮的 `disabled` 和文案（「接收中…」），重复点击会被 `if (streaming.value) return` 拦下。

## 5. 本地联调

```bash
# 1. 启动后端（Gin，监听 :8080）
cd guitar/apps/lighthouse
go run ./cmd/client

# 2. 启动前端（Vite，监听 :33301，已配置 /api 代理）
cd ane/apps/VueLe
pnpm dev
```

组件目前未挂到路由。要直接在浏览器验证，可在 `src/router/index.ts` 的 layout children 里加一条：

```ts
{
  path: "sse",
  name: "sse",
  component: () => import("@/features/book/components/SseComunication.vue"),
  meta: { title: "sse" },
}
```

然后用命令行单独验证后端：

```bash
curl -N -X POST -H "Content-Type: application/json" \
  -d '{"prompt":"hi"}' http://127.0.0.1:8080/stream
```

`-N` 关闭 curl 自身的输出缓冲，否则看不到逐条推送的效果。

## 6. 坑位清单

| 现象 | 原因 / 处理 |
|---|---|
| 前端 `response.body` 一直等到结束才有数据 | 后端没在 `WriteHeader` 后 `Flush()`，或中间有代理缓冲（加 `X-Accel-Buffering: no`） |
| `404 page not found` | 前端 `/api/stream` 经代理变成 `/stream`，后端却注册了 `/api/stream`；或 8080 上跑的还是旧进程 |
| `Response body is empty` / `getReader` 报错 | 响应不是流式的，或缺少 `response.body` 判断 |
| 中文乱码 | 少了 `TextDecoder(..., { stream: true })` |
| 内存持续上涨 | `buffer += parts.pop()` 写错成累加，应为 `buffer = parts.pop() ?? ""` |
| 服务端 goroutine 泄漏 | 没监听 `c.Request.Context().Done()` |
| 组件卸载后仍报错 | 没在 `onBeforeUnmount` 里 abort |
| `AbortError` 被当成失败 | 主动 `abort()` 会抛 `AbortError`，需在 `catch` 里忽略 |

## 7. 验证记录

- `go vet ./cmd/client`、`go build ./cmd/client` 通过
- 用 `httptest` 直接调用 `streamHandler`：`status=200`、`content-type=text/event-stream`、`cache-control=no-cache`，共 22 帧（`open` + 20 × `message` + `done`）
- 前端 `pnpm exec vue-tsc -b` 无报错

## 8. 后续可做

- 把 mock 的 `ticker` 换成真实的上游流（如 LLM 的流式响应），保持帧格式不变
- 客户端在 EOF 后按需重连，配合 `id:` + 请求头 `Last-Event-ID` 做断点续传
- 每 15s 发一次 `:\n\n` 心跳注释，防止中间设备按空闲超时掐断连接
- 若前端改为直连后端（不走 Vite 代理），需在后端加 CORS 并处理 `OPTIONS` 预检
