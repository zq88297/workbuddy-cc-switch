# workbuddy-cc-switch

用腾讯官方 [CodeBuddy Agent SDK](https://www.npmjs.com/package/@tencent-ai/agent-sdk) 登录
WorkBuddy / CodeBuddy 账号并读取模型目录，推理请求走 workbuddy-direct 直连通道，
把账号可用的模型提供给 CC Switch 的 Codex 供应商使用。

## 架构

```text
Codex
  -> CC Switch (供应商切换 / 聚合 / 本地路由)
  -> workbuddy-connect 本地适配服务 (http://127.0.0.1:18766/v1)
     -> 官方 @tencent-ai/agent-sdk：浏览器登录、动态模型目录
     -> workbuddy-direct 直连：copilot.tencent.com/v2/chat/completions
  -> 你登录的账号和积分
```

登录和模型目录由官方 SDK 负责；`/v1/responses` 的推理改走
[abbcreat-cyber/workbuddy-direct](https://github.com/abbcreat-cyber/workbuddy-direct)
（MIT）相同的直连协议：`developer` 归一化为 `system`、首个 system 前置中性头
（`You are a helpful assistant.`）、Responses 的 input/tools 直接映射成
Chat Completions 的 messages/tools，流式输出再转成 Responses SSE。这样不会为
每次请求启动 SDK/CLI 进程，也不会付它的几千 token 系统提示与工具定义开销。

## 前置条件

- Node.js 22 或更新版本
- CC Switch 4.0.56（当前本机版本），并保持 CC Switch 运行
- 一个可用的 WorkBuddy / CodeBuddy 账号

依赖已经安装在本目录的 `node_modules` 中。需要重装时，在本目录运行
`npm install --cache .npm-cache`。安装后的 `postinstall` 会执行
`scripts/patch-sdk-timeout.mjs`：SDK 0.3.315 的 `unstable_v2_authenticate`
没有把超时参数传到 CLI，导致浏览器登录只有约 60 秒窗口；该补丁把 CLI 的登录
控制请求超时提高到 1 小时（本地依赖文件内的单处数值替换）。

登录状态和 SDK 配置保存在本目录的 `.workbuddy-connect` 中（凭据文件是
`.workbuddy-connect\auth\coding-copilot.info`）。这个目录已加入 `.gitignore`，
不要提交或分享。

## 使用步骤

在 `outputs\workbuddy-cc-switch` 目录打开终端。

1. 登录账号（浏览器由你手动完成，凭据由官方 SDK 管理）:

   ```powershell
   node .\bin\workbuddy-connect.mjs login
   ```

   国内账号使用默认的 `--environment internal`，国际账号可加
   `--environment external`。命令会打印登录链接并尝试打开浏览器；默认等待
   30 分钟（可用 `--timeout` 调整）。

2. 查看模型、积分倍率和推理档位:

   ```powershell
   node .\bin\workbuddy-connect.mjs models
   ```

   返回的是官方 SDK 的 `getAvailableModelsRaw()` 结果，包含每个模型的
   `credits` 倍率（如 `x0.00 credits`、`x0.34 credits`）。调用消耗的是当前登录
   账号的积分。

3. 启动本地适配服务（保持窗口运行）:

   ```powershell
   node .\bin\workbuddy-connect.mjs serve
   ```

   默认监听 `http://127.0.0.1:18766`，提供：

   - `GET /health`
   - `GET /v1/models`
   - `POST /v1/responses` (Codex 使用的 Responses API)

   如果服务没有运行，CC Switch 会返回 `502 Bad Gateway`，错误中常见的
   `15721` 是 CC Switch 自己的本地代理端口，不是本服务的上游地址。可以在本目录
   安装当前 Windows 用户的登录自启动快捷方式，让服务在登录后隐藏启动：

   ```powershell
   npm run autostart:install
   ```

   移除自启动：

   ```powershell
   npm run autostart:remove
   ```

   自启动入口是 `scripts\install-autostart.ps1` 和 `scripts\start-hidden.vbs`。
   它会启动一个隐藏的 Node.js 进程；如果服务已经在运行，新进程会因端口被占用
   而退出，不会影响现有实例。

4. 另开一个终端，生成 CC Switch 导入链接并打开确认框:

   ```powershell
   node .\bin\workbuddy-connect.mjs cc-switch-link --open
   ```

   CC Switch 会弹出供应商导入确认框，核对后点「导入」。链接使用的参数是
   `app=codex`、`apiFormat=openai_responses`、`endpoint=http://127.0.0.1:18766/v1`。
   如果浏览器或系统没有自动唤起 CC Switch，复制命令输出的 `ccswitch://...`
   链接到浏览器地址栏或在浏览器中打开。

   有些 Windows 安装没有注册 `ccswitch://` 协议，导致 `--open` 不会弹出确认框。
   此时可以直接在 CC Switch 的 Codex 页面手动新增一个自定义供应商，填入：

   | 字段 | 值 |
   | --- | --- |
   | 名称 | `WorkBuddy` |
   | API 地址 / 端点 | `http://127.0.0.1:18766/v1` |
   | API Key | `workbuddy-local`（任意非空占位值） |
   | API 格式 | `openai_responses` / OpenAI Responses |
   | 默认模型 | `deepseek-v4.1-flash`（也可填其他已存在的模型 id） |

5. 在 CC Switch 的 Codex 页面找到刚导入的「WorkBuddy」供应商:

   - 在供应商卡片或编辑页点击「获取模型列表」，CC Switch 会请求本地服务的
     `/v1/models`，把 21 个模型加入候选。
   - 勾选要用的模型并保存为供应商的模型列表。
   - 想在一个 Codex 模型选择器里和其他供应商一起切换，可使用 CC Switch 的
     「聚合」页签：把 WorkBuddy 加入聚合名单，然后在 Codex 里选模型。
   - 只想整体切换时，用 CC Switch 的 Codex 供应商切换（或路由）即可。
   - 按 CC Switch 的提示彻底重启 Codex（模型列表变化后需要重启）。

## 验证结果

- `node .\bin\workbuddy-connect.mjs models` 在本机成功返回 21 个官方模型。
- `GET /health` 和 `GET /v1/models` 已验证。
- 登录后，`doctor` 显示已登录账号和 21 个模型；直连 `hy4flash-free`
  的 `/v1/responses` 返回 `PONG`，usage `input_tokens=26`、`output_tokens=30`、
  `credit=0`。
- 用真实 Codex CLI（隔离的 `CODEX_HOME`，指向 `http://127.0.0.1:18766/v1`）
  跑通直连端到端：文本回复 `PONG` 正常；让模型执行 `exec_command` 工具运行
  `Write-Output TOOL_OK_123` 后，工具退出码为 0、输出 `TOOL_OK_123`，模型
  最终回复 `TOOL_OK_123`。
- 直接调用 `/v1/responses` 的工具闭环也已验证：模型返回 `function_call`，
  携带 `function_call_output` 的下一轮请求返回 `TOOL_OK_123`。
- 已修复 Codex 压缩会话后可能出现的工具历史错序：当响应同时包含助手文本和工具调用时，
  `ResponsesWriter` 会先完成文本项再输出工具调用；直连转换会合并同一轮助手文本，
  并丢弃无法配对的工具调用/结果残留，避免 WorkBuddy 返回 `11148 tool calls and
  tool results do not match`。
- `npm test` 有 14 个测试：请求转换、工具 schema 转换、直连消息转换、工具历史修复、Responses 事件写出和
  CC Switch 导入链接格式。
- CC Switch 深链接参数的字段名与过滤规则已对照 v4.0.56 源码核对；本机未注册
  `ccswitch://` 协议时请用上面的手动新增供应商方式。

## 当前边界与注意事项

- SDK 目前是 Preview 版本，仅用于登录和模型目录；推理走 workbuddy-direct
  直连的后端接口，属于非公开接口，可能因上游调整失效，账号风险高于官方 SDK，
  请自行评估。本服务不保存账号密码，不解析或复制桌面端加密凭据。
- 直连请求会把 Codex 的 function / namespace / custom 工具映射为 Chat
  Completions tools（namespace 扁平为 `namespace__name`，返回时映射回
  `function_call` 的 name/namespace）。`web_search`、`local_shell` 等 hosted
  tool 不会暴露给模型；思维摘要尚未回传。
- 图片输入会按 `input_image` → `image_url` 透传（尚未单独实测）；文本已实测。
- 推理不启动 SDK/CLI 进程。直连默认 `WB_MIN_INTERVAL_MS=1200` 的请求间隔与
  失败重试，可用环境变量调整。每次工具调用仍会触发一轮新的 `/v1/responses`。
- 直连请求仍受 WorkBuddy 网关的“第三方代理开口”规则限制：适配服务把
  `developer` 归一化为 `system`，并在首个 system 前加中性头
  （`You are a helpful assistant.`），已通过验证。
- workbuddy-direct 没有 token 自动续期逻辑；凭据来自 SDK 登录文件
  `.workbuddy-connect\auth\coding-copilot.info`，过期前重新运行 `login`。
- CC Switch 聚合模式、模型选择器和 Codex 桌面端模型门控以 CC Switch 当前版本
  的行为为准；如果 Codex 桌面端看不到自定义模型，可在 CC Switch 里开启
  「非接管切换时保留官方登录」等已有设置，或使用 Codex CLI。
- 服务只监听 `127.0.0.1`。导入链接中的 `apiKey=workbuddy-local` 是本地占位
  令牌，仅用于满足 CC Switch 的导入字段，不要把服务暴露到局域网或公网。

## 目录

```text
bin/workbuddy-connect.mjs   CLI 入口
src/sdk.mjs                 官方 SDK 的 login / models / account 封装
src/tools.mjs               Codex 工具 JSON Schema -> Zod -> SDK MCP 工具
src/direct.mjs              workbuddy-direct 直连通道与 Responses 消息映射
src/responses.mjs           Responses SSE Writer（另保留 SDK 查询桥接实验）
src/server.mjs              本地 HTTP 服务
src/ccswitch.mjs            CC Switch 深链接和模型目录格式
scripts/patch-sdk-timeout.mjs  SDK 登录控制请求超时的本地修复
scripts/install-autostart.ps1 安装/移除当前用户登录自启动入口
scripts/start-hidden.vbs    隐藏启动本地适配服务
tests/                      node:test 单元测试
```
