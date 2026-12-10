# OTTO 相对上游 OpenMausBot 0.1.200 的修改

基线：`milind-soni/OpenMausBot` 0.1.200，commit `a475ee0999`，tree `621dd1df…`。
本文件只写这次定制实际落在哪里，不重复上游历史。

## 1 三个成员连接组件

| 组件 | 源码位置 | 作用 |
|---|---|---|
| WorkBuddy | `packaging-source/resources/scripts/workbench-listener/workbuddy-handoff.mjs`，配合 `scripts/workbench-listener/{client,inbox,reply,workbuddy-turn,submit-workbuddy,activate-window}.mjs` | 生成给 WorkBuddy 的交接指令；本机 polling 领取任务、按原 `taskId` 回帖 |
| Hermes | `packaging-source/resources/scripts/workbench-listener/hermes-kit.mjs`、`otto.mjs` | 生成 Hermes 交接指令；Windows / 同机 WSL 两套命令，主动查收、原消息回帖 |
| Aily | `packaging-source/resources/aily-test/{packaged-fixed-200,quick-tunnel}.mjs` | 显式同意后开临时 HTTPS 收件箱；一次性配对、`requestId` 幂等领取与回帖 |

界面部分：`packaging-source/resources/ui/otto-connect.html`、`packaging-source/resources/ui/assets/otto-member-cards-v1.js`（三张成员卡、连接页页签、返回主界面按钮）、`packaging-source/resources/app/electron/otto-connect-window.mjs`（独立连接窗口与主窗恢复）。

## 2 服务端改动

- `server/workbench-*.ts`、`server/routes/workbench-*.ts`：成员登记、收件箱、领取/回复、房间与消息归属。
- `server/otto-*.ts`、`server/routes/otto-*.ts`：Aily 固定收件箱状态与启停、Hermes 推送、通知。
- `shared/workbench-connections.ts`：连接与交接的共享类型。
- `src/components/OTTOWelcome.tsx`、`src/components/OTTOCustomize.tsx`：首次启动欢迎页与定制入口。

## 3 只存在于打包产物、源码树里没有对应改动的部分

这三处是对**已打包的** JS 做的最小改动，公开源码树没有回灌成 TypeScript：

| 打包文件 | 改动 |
|---|---|
| `resources/app/electron/main.mjs` | 增加「取现有主窗 / 必要时创建并打开主窗」两个回调（1 段） |
| `resources/server/chunk-GFR3MSKV.js` | Windows 下 Codex CLI 的解析回退列表增加包内 vendored bin（1 段） |
| `resources/server/index.js` | Hermes 改用交接助手、Aily 固定信箱状态路由、导入 WorkBuddy 助手并改写交接返回（共 4 段） |

逐项哈希与出处见 `packaging-differences.tsv`。

## 4 Codex CLI

包内 Codex 0.167.0 来自官方 npm tarball（`@openai/codex`），**不是**我们的源码改动。公开源码树不含这 47 个运行时文件，构建时需要自行获取。

## 5 未包含

- `enterprise/`：上游许可证禁止再分发，已移除。
- `@cursor/sdk`、`@cursor/sdk-win32-x64`、`@anthropic-ai/claude-agent-sdk`：专有 / 独立条款，公开树不含其实现；代码里对它们的引用不因此失效，但相应 provider 需要使用者自行安装并遵守其条款。
- 媒体资源、构建图标、维护者本地工具、私有验收脚本。
