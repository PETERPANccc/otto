# OTTO Windows · WorkBuddy 更新 rc.2

这是给 **0.1.200 Windows x64 完整包 rc.1** 的增量更新，不能单独运行。已有数据不用迁移。不适用于旧成员版、源码树或其他版本。不确定版本时先核对原 ZIP：`OTTO-0.1.200-win64-full-rc1.zip`，SHA-256 `ab9af7f133398cc8494bd9bc8bddf15071ce469ea0d3081ce74184594009cdda`。

## 在原目录更新

1. 等当前任务完成，暂停本工作区的查收计划，完全退出 OTTO。把补丁解压到单独的临时目录。找到原来放有 `启动 OTTO.cmd` 和 `MausWorkbench.exe` 的文件夹。
2. 先将原目录中下列三个文件单独备份到别处，保留相对路径。若文件不存在或自己改过，先停止，不要整目录替换。
3. 将补丁中 `update` **里面的** `resources` 和 `成员连接包` 两个文件夹复制到上述原目录，使用 Windows 资源管理器合并文件夹、替换同名文件。只有下列三个文件；如果提示其他覆盖，请取消。不要把 `update` 本身拖进去，不要改动 `data`，不要运行重置脚本。

```text
resources\scripts\workbench-listener\otto.mjs
resources\scripts\workbench-listener\workbuddy-handoff.mjs
成员连接包\WorkBuddy.md
```

4. 双击原目录的 `启动 OTTO.cmd`，进入「设置 → AI → WorkBuddy」。已配对选「获取现有查收与回帖说明」，未配对才生成一次邀请。新说明应含 **rc.2 自检**。把说明只交给同机同一 Windows 用户的 WorkBuddy。旧邀请在重启后不可用。
5. 先手动查收。`idle:true` 表示通道可用但没有待领取任务。请在 OTTO 私聊 WorkBuddy 发一条验收消息，再让它「查收 OTTO」，核对原消息只有一条对应回复。成功后再恢复原计划。详细流程见 `成员连接包\WorkBuddy.md`。

## 修复范围和回退

- `OTTO_LOCAL_MISMATCH`：配对前检查当前用户的本机地址、工作区与邀请，信息缺失或不符就停止。检查失败时不会发起配对。请确认 OTTO 保持开启，使用同一 Windows 用户和本次启动的说明。
- `OTTO_MEMBER_UNAVAILABLE`：地址存在但本机成员凭据读不到。保持原任务和配对，不要复制令牌、清空数据或反复生成邀请。此更新无法自动恢复已丢失的凭据。
- 新邀请仍然会替换旧邀请。已配对不代表已查收，也不代表已启用计划。无现场证据时不能推断每种连接失败的原因。
- 回退：在任务结束、查收暂停、OTTO 完全退出时，将备份的三个原文件复制回原位置。补丁不安装服务、不改变数据格式。

修改说明：基于 OpenMausBot 0.1.200 的 OTTO rc.1，更新 WorkBuddy 本机检查、交接提示和接入说明。许可和归属见补丁根目录的 LICENSE 与 NOTICE。未包含桌面运行时、账号或配对凭据。
