# dsh-session-mover

DSH 插件：**把会话从一个工作区搬到另一个工作区**，外加一个**项目切换器**（决定「当前项目」，不改侧栏过滤）。

> 版本 `0.1.0`｜只做过仓库内测试（`node --test`，44/44），**尚未在真机安装验证**。
> 设计与验收条款在 [plans/规划-v1.3.md](./plans/规划-v1.3.md)（r2，1370 行），内核接缝笔记在 [docs/internals.md](./docs/internals.md)，B 机测试步骤在 [docs/B机交接与测试.md](./docs/B机交接与测试.md)。

## 它做什么

- 会话行「⋯」菜单里加一项**移动到其他工作区**：选目标 → 预检 → 确认 → 当场搬完（写首帧 cwd、rename 会话目录、改两处 sessionIds、重索引 header、修投影缓存），搬完对账，不一致就标 `needs-manual` 而不是假装成功。
- 会话正在运行（本进程持有写句柄）时**只排队**，等宿主下次启动补做——不跟正在写的进程抢同一个日志文件。
- 每次真搬之前先**异地留档**到 `D:\DSH-SessionMover-Backups\<ts>_<sessionId>`（含 `MANIFEST.json` 与可执行的 `undo.ps1`），并在前后各做一次全量清单对账，白名单之外的任何增删改都会让这次搬家降级为「需要人工确认」。
- 侧栏底部一个**项目切换器**：记住「当前项目」和最近使用，切换时打开该项目最近有内容的会话。**它不替换侧栏、不过滤侧栏列表**（那是内核的活，见 §16.1 非目标）。

## 安装（B 机，等测试通过后）

**不要**用 `dsh plugin --profile desktop add`——CLI 对 `desktop` profile 一律拒绝：

```
error: profile "desktop" is managed exclusively by the Electron application
```

正确路径是应用内插件管理：侧栏「插件」→ 右上「添加插件」→ 安装第三方插件 → 填本地目录绝对路径（例如 `D:\AI-Program\dsh-session-mover`）→ 安装。装完刷新页面（Ctrl+R）看侧栏是否出现新入口；宿主 `apply()` 的改动需要 disable→enable 才换；**改 `bundles` 集合必须完整退出 Electron**。

## 数据目录

运行态（可丢）：

- `~/.dsh/session-mover/journal/<jobId>.json` — 每次搬家的执行记录与断点
- `~/.dsh/session-mover/pending/<sessionId>.json` — live 会话的排队登记
- `~/.dsh/session-mover/instances/<pid>.json` — 多实例心跳
- `~/.dsh/session-mover/projects.json` — 当前项目 + MRU（UI 偏好，不进备份）
- `~/.dsh/session-mover/logs/boot.json` — 版本哨兵的上次启动记录

救命数据（**不要删**）：

- `D:\DSH-SessionMover-Backups\` — 备份库、全量快照、`trash/`、`STOP` 急停文件
  与 `DSH_HOME` 必须**不同卷**，同卷会在预检阶段直接拒绝（`backup-on-data-volume`）。

## 急停

在备份根目录放一个空文件 `STOP`，插件的每一次写之前都会检查它；存在即零写入，`/health` 会报 `stopFilePresent`。

## 开发与自测（A 机就能跑，不碰真 `~/.dsh`）

```bash
node --test "test/*.test.mjs"        # 44 条单测，只用 test/ 下的临时目录
node --check index.js && node --check client.js
node tools/inspect.mjs --home <某个 DSH_HOME 副本>     # 只读体检
node tools/preflight.mjs --list --home <副本>          # 列出可搬的会话
node tools/preflight.mjs --session <sessionId> --target <workspaceId> --home <副本>
node tools/snapshot.mjs --home <副本>                  # 全量清单 + sha256
node tools/verify-restore.mjs --all                    # 校验备份能不能还原
node tools/restore.mjs --backup <id> --home <副本>     # 默认 dry-run，加 --yes 才写
```

`tools/` 里**故意没有 `move` 命令**：真正的搬家必须让运行中的 registry 去 detach/attach，而宿主路由只接受 owner 客户端，命令行硬打等于第二个写者——那正是 2026-11-10 丢 360 条事件的做法。

## 已实现 / 未实现

已实现：预检 16 项、五处落盘 + 一处内存重索引、提交点前滚、三方对账、四层回滚、异地备份 + 逐文件 sha256 回读、全量清单差异白名单、路径白名单、`STOP` 急停、版本哨兵、多实例心跳、live 排队、离线还原、项目切换器（T1 半程：切换/CRUD/`Ctrl+N` 落点/色点）。

未实现（明确非目标，见规划 §16）：批量搬、云同步、搬 subagent 子会话、搬归档会话、自动清理未登记会话、多代日志改写、自动清理回滚备份、自动修 lockfile、纯逻辑项目（无真实目录）、替换 `sidebar.workspaces`、「只显示当前项目」的假开关。
