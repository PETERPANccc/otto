# 公开分发前置检查：候选包不能直接上架的原因

2026-12-11 对 `out/OTTO-0.1.200-win64-full-CANDIDATE.zip`（`b606c213…`）做的只读合规核查。结论：**该 ZIP 不能公开发布，也不能作为附件交给收件人**，需先按下面第 3 节重做整包。

## 1 已确认的阻断项（均在 ZIP 内实测）

| 组件 | 位置 | 许可事实 |
|---|---|---|
| OpenMausBot Enterprise | `resources/server/enterprise/`（`LICENSE` 1,562 B + `server/index.js` 652,146 B） | 该目录 LICENSE 第 3 条：**No redistribution**；第 4 条：删掉该目录，其余部分按 Apache-2.0 构建运行。免费、功能未启用、仅放 Release 附件都不豁免。 |
| Cursor SDK | `resources/duckdb/node_modules/@cursor/sdk`、`@cursor/sdk-win32-x64`（共 528 个条目） | `LICENSE.md`：“© Anysphere Inc. All rights reserved. Use is subject to Cursor's Terms of Service”，无再分发授权。 |
| Anthropic Claude Agent SDK | `resources/duckdb/node_modules/@anthropic-ai/claude-agent-sdk`（27 个条目） | `LICENSE.md`：“© Anthropic PBC. All rights reserved.”，受独立条款约束，需按官方条件逐项核实。 |
| Microsoft VC 运行时 | `resources/codex-win64/.../voice/bin/vcruntime140.dll` | 随包 NOTICE 自述其运行时条款不授予再分发权，需发行方具备单独分发资格或替换。 |
| GStreamer / GLib | Codex voice 目录 | LGPL-2.1，需履行对应源码提供与动态链接声明。 |

同一条款问题也存在于**已公开**的 `OTTO-0.1.200-win64-members.zip`（410,753,190 B，SHA-256 `099e225d…`）：实测含同样的 4 个 enterprise 条目、528 个 Cursor SDK 条目、27 个 Anthropic 条目。

## 2 已完成的止损动作

- `v0.1.200-otto.1` 的两个资产（`OTTO-0.1.200-win64-members.zip`、`SHA256SUMS.txt`）已删除，Release 改为 draft，标签保留。恢复或替换需重新决定。
- 完整候选 ZIP 只保留在本地 `out/`，未上传任何平台。

## 3 合规重做顺序

1. 用 OSS 版重建：删除 `resources/server/enterprise/`（上游明确许可此做法），并从依赖中移除 Cursor SDK 与 Anthropic Agent SDK，确认对应 provider 在缺少它们时降级而不是崩溃。
2. 处理 Codex voice 的 VC 运行时与 LGPL 动态库：确认分发资格，或移除语音目录，并补齐对应源码提供方式与声明。
3. 剔除包里本不该公开的东西：285 个 Electron `*.test.mjs`、16 个 locales `*.test.ts` 等测试与源码文件，只在运行时必需时才保留。
4. 重新计算整包 SHA-256、重跑全部组件验收（导航、Codex 发现、WorkBuddy 回帖、Hermes、Aily、首启），并把新哈希同步到 `INVESTIGATION.md` 与验收命令。
5. 上述完成后再过第 4 节两道真机门，才可上架。

## 4 未变的两道验收门

- 干净 Windows 首启：三卡可见、无 Codex 登录、能返回真实 OTTO 主界面。
- 三个真实成员各自领取一次定向任务，并在**同一条原消息**下回帖。

## 5 未确认项（不得当作清白证明）

- 未发现发送方真实凭据；这是“按已知模式未命中”，不是“零风险”保证。
- `MausWorkbench.exe`、`cloudflared.exe`、`chrome-headless-shell.exe`、`codex.exe` 内的密钥形态字符串属供应商二进制，未验证有效性或归属。
- 开源许可只要求保留归属与声明修改，不要求公开全部 OTTO 源码；但专有例外不受 Apache-2.0 覆盖。
