# Third-Party Notices

This project uses or adapts the following MIT-licensed work:

- `abbcreat-cyber/workbuddy-direct` — https://github.com/abbcreat-cyber/workbuddy-direct
  (MIT). `src/direct.mjs` adapts its direct chat-completions wire protocol,
  Responses message mapping, and streaming/tool-merge flow, with added neutral
  system-head and namespace/custom-tool handling.
- `dingminhua/dsh-connect-workbuddy` — https://github.com/dingminhua/dsh-connect-workbuddy
  (MIT). `src/responses.mjs` and `src/tools.mjs` adapt Responses writer/tool
  schema ideas from the earlier integration work.
- `@tencent-ai/agent-sdk` — Tencent CodeBuddy Agent SDK (MIT), used only for
  browser login and official model discovery.
