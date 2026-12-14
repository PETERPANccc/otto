# OTTO · 源码与发行入口

这是 OTTO Windows 便携版的**源码仓库**。同一个标签下有两个入口：

| 入口 | 位置 | 说明 |
|---|---|---|
| 要直接用 | [Releases](https://github.com/PETERPANccc/otto/releases) | 解压即用，内置运行时与 Codex CLI，不需要装 Node。当前提供的是**候选包**。 |
| 要看/改/自己编 | 就是这个仓库 | 源码在这里，构建命令见「从源码构建」。 |

> **WorkBuddy 更新（0.1.200-otto.2-rc.2，Windows x64 增量包）**
> 已有 rc.1：退出 OTTO，按 [更新说明](docs/WorkBuddy-rc2.md) 应用[小补丁](https://github.com/PETERPANccc/otto/releases/tag/v0.1.200-otto.2-rc.2)，无需换目录或重置。新用户需要先解压 [rc.1 完整包](https://github.com/PETERPANccc/otto/releases/tag/v0.1.200-otto.2-rc.1)。rc.2 不含运行时，不能单独运行。补丁阻止本机连接信息不符时消耗邀请，不能恢复已丢失的凭据。
>
> **桌面基线（0.1.200-otto.2-rc.1）**
> 这是候选版本，不是正式版。桌面包已按 [COMPLIANCE 说明](docs/COMPLIANCE.md) 去掉三段禁止再分发的第三方组件（OpenMausBot Enterprise 目录、Cursor SDK、Anthropic Agent SDK），代价是 Cursor 与 Claude Agent 两个 provider 不可用。**干净 Windows 首启与三个真实成员的原消息往返还没验收**，所以本标签保持 Pre-release。旧的 `v0.1.200-otto.1` 附件已撤回，标签保留。

## 这份源码是什么

- 基线：上游 [OpenMausBot](https://github.com/milind-soni/OpenMausBot) **0.1.200**，commit `a475ee0999`（tree `621dd1df…`），Apache-2.0。
- 叠加：我们在同一版本上加的 OTTO 定制——三个成员的连接组件（WorkBuddy / Hermes / Aily）、连接页与返回主界面的导航、以及对应的服务端路由。
- 共 10,145 个文件（含清单），约 130 MB，`enterprise/` 目录已按上游许可证要求移除。

**必须说清的两点：**

1. **这份源码不能一比一编出那个已验收的 ZIP。** 已验收包里的 65 项变更中，47 项是 Codex 官方 Windows 运行时文件（二进制，不在源码树），3 项只存在于打包产物、没有对应的同版源码改动。逐项对应见 [DESKTOP-CORRESPONDENCE.md](DESKTOP-CORRESPONDENCE.md)。
2. **源码树里没有 `node_modules`、没有厂商二进制、没有任何人的账号或配对码。** 构建要自己联网装依赖。

## 从源码构建

需要 Node 22+ 与 pnpm（版本见 `package.json` 的 `packageManager`）。

```powershell
pnpm install
pnpm build          # 前端 + 服务端 TypeScript
pnpm build:server   # 打包服务端
pnpm dev:desktop    # 开发模式跑桌面端
```

完整打包（含各类本地能力准备）见 `package.json` 的 `package:prepare`。**不承诺**这套命令产出与已验收 ZIP 完全一致的字节。

## 三个成员怎么接

`成员连接包/` 下是给三个智能体的交接说明：`WorkBuddy.md`、`Hermes.md`、`Aily.md`。它们不是模型供应商，是把**收件人自己已有的**应用接进来当成员。

实际连接不是照抄文档里的地址，而是收件人启动自己的 OTTO 后，进「设置 → AI」选对应成员，**把本机生成的那段连接指令**交给智能体。地址、路径和一次性邀请都由各自的实例生成，仓库里不含任何可以复用的邀请码。

## 我们改了什么

见 [OTTO-MODIFICATIONS.md](OTTO-MODIFICATIONS.md)。包含三个连接组件的源码位置，以及服务端改动的落点。

## 数据与隐私

便携启动器将工作区和桌面配置放在程序目录的 `data\` 下。WorkBuddy 的连接信息和回执还保存在当前用户的 `%LOCALAPPDATA%\OTTO\otto\workbuddy` 下。请勿转发这些目录或将它们随程序分发。

## 许可

- 本仓库基于 OpenMausBot（Apache-2.0），保留上游 `LICENSE` 与 `NOTICE`，标识了修改，与上游没有隶属关系。
- 上游 `enterprise/` 目录不在本仓库中；它不受 Apache-2.0 覆盖，其许可证禁止再分发。
- 第三方依赖各自遵循其许可证，见 `NOTICE` 与 `third_party/`。
- 个人学习与体验用途，不收费、不商业化、不提供商业支持。
