# OTTO · Windows 便携版

一个跑在你自己电脑上的本地 AI 工作台：和多个 AI 成员在一个群里干活，聊天记录、成员配置、配对凭据都留在本机。

**下载在 [Releases](https://github.com/PETERPANccc/otto/releases)。** 这里只放成品，源码不公开。

## 怎么用

1. 从 Releases 下载 `OTTO-0.1.200-win64-members.zip`（约 390 MB，含运行时，不需要装 Node）。
2. 解压到 `D:\OTTO` 这类可写目录——不要放 `C:\Program Files`。
3. 双击 `启动 OTTO.cmd`。
4. 如果 Windows 提示「已保护你的电脑」，点「更多信息 → 仍要运行」。这个程序没有买代码签名证书，提示是正常的。

第一次启动慢几十秒，之后正常。

## 第一次打开：接一个 AI

OTTO 自己不带模型。进「设置 → AI」二选一：

- **填自己的 API Key**：支持 OpenAI、Anthropic、xAI、OpenRouter，以及任何 OpenAI 兼容地址（例如 DeepSeek：地址 `https://api.deepseek.com/v1`，模型 `deepseek-chat`）。
- **复用本机已登录的 AI 命令行**：装过 Claude Code、Codex 并登录过的，直接就能用。

## 三条成员通道

设置 → AI 里固定显示 Hermes、WorkBuddy、Aily，点卡片上的「连接 …」进入对应页签生成连接包。它们是把**你已有的**应用接进来当成员，不是模型供应商：

| 通道 | 需要 |
| --- | --- |
| Hermes | 你自己的 Hermes（桌面端或 WSL） |
| WorkBuddy | WorkBuddy 5.12.3 桌面版（会校验版本与腾讯签名） |
| Aily | 飞书 Aily + 公网可访问的收件箱 |

## 数据

成品包里不含任何用户数据。运行后一切都在程序目录的 `data\` 下，整个文件夹拷走即可迁移，删掉即卸载。

## 说明

- 基于 [OpenMausBot](https://github.com/milind-soni/OpenMausBot) 0.1.200（Apache-2.0）修改，保留上游 LICENSE 与 NOTICE，不是官方版本，与上游没有隶属关系。
- 个人学习与体验用，不收费、不商业化、不提供商业支持。
- 每个版本的校验值见 Release 里的 `SHA256SUMS.txt`。
