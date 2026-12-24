# Changelog

## Unreleased — 运行中补充消息

- 设备在运行环境清单的 `capabilities.steering` 中声明是否支持中途补充。Codex 返回 `true`，dsh 和 ZCode 返回 `false`。应用仍需等当前运行的 `steering.available` 回调才能发送。旧版设备可能省略能力字段。

## Unreleased — 空闲会话保留

- 设备后台默认保留可复用的原生会话，空闲 10 分钟后不再统一关闭。仍可通过设备配置 `resources.idleTimeoutMs` 显式启用超时。
- 设备并发上限只限制同时执行的任务。切换成员不再按并发数回收空闲会话，关闭并发限制后也不会按旧上限回收。同一会话仍然串行执行，一次性任务结束后释放运行环境。

## Unreleased — 大文件中转

- Server 和应用 SDK 在 WebSocket 握手时协商无损压缩。双方支持时，对至少 64 KiB 的消息独立编码，减少图片和其他二进制文件转为 Base64 后的额外流量。小消息和设备连接沿用原路径。
- 新旧版本混用时仍可按原协议通信。启用压缩需同时更新 Server 和应用 SDK，设备端无需为此升级。保留原有消息大小、并发与超时保护，公网出口带宽仍由部署环境决定。

## Unreleased — Windows 完整测试

- 通用测试采用 Windows 命名管道、NTFS 权限和目录联接，使用原生 CMD 版本探针；后台和 SQLite 完全关闭后再清理夹具。Windows CI 改为运行完整检查和源码冒烟，继续验证不支持的 Unix socket、服务器存储和登录自启边界。

## Unreleased — 安全依赖修复

- `cross-spawn` 升至 7.1.1，修复 Windows 命令与参数注入；`ws` 升至 8.23.0，修复自动 Pong 响应造成的内存耗尽。统一直接依赖并覆盖 ACP 等组件的间接依赖，锁文件不再包含受影响版本。

## Unreleased — Codex ACP 2.16.1（2026-12-21）

- 从 2.3.0 升级至 [2.16.1](https://github.com/agentclientprotocol/codex-acp/releases/tag/v2.16.1)。复用上游文本补全、Skills 目录注册和 MCP 状态分页，保留精确消息完成、指定 turn 查询和补充消息等 Dock 所需能力。补丁从 14 处缩至 12 处。
- 按新协议将优先服务档位映射为 `fast`，兼容两种模型速度目录。设备使用用户选择的原生执行环境，分发包已排除适配器的备用 Codex CLI。
- macOS 仓库外分发包实测通过两轮同会话恢复、MCP 审批回执、断线重连和重复请求核对。单独实测运行中补充消息生效、迟到补充被拒绝，按原 turn 回读的消息 ID、阶段、正文与实时事件一致。

## Unreleased — ACPX 与 Windows 临时文件（2026-12-21）

- ACPX 升至 0.27.1，MCP Server 升至 2.4.0。保留受管连接扩展、审批及表单写入回执和严格环境白名单。fs-safe 0.29.0 已包含 [Windows 长路径修复](https://github.com/openclaw/fs-safe/pull/1091)，移除本地补丁。
- macOS 本地分发包通过仓库外离线安装和真实 Codex 两轮验收，覆盖一次 MCP 工具审批及写入回执、同会话恢复、重复请求和断线重连。验收会话显式选用只读模式，保留设备默认权限。Windows 长路径仍待实机复核。

## Unreleased macOS device source — 后台保持唤醒（2026-11-17）

- macOS 设备后台默认防止自动睡眠，覆盖空闲待命、任务执行和网络重连；仍允许锁屏与屏幕关闭。保活随后台服务停止释放，退出桌面界面不影响后台；不修改全局电源设置或登记定时唤醒。
- 设置增加“后台保持唤醒”，CLI 增加 `keep-awake [config.json] [--enable|--disable]`。本机偏好由受保护的后台控制通道保存，重启后保留；独立报告已选择启用与系统保活实际生效，失败时显示原因并重试。
- 保活由设备 daemon 持有，不依赖某个 Harness、调用方连接或应用日程。此轮仅含 macOS 源码和本地候选，Windows 显式显示未支持，尚未公开发布。
- 修正本地后台启动时控制描述文件先于服务就绪可见的短暂窗口，避免启动核对偶发返回 503。

## Unreleased SDK source

以下 SDK 源码能力尚未通过新的独立 SDK Release 分发；当前 SDK 下载仍为 `sdk-v0.1.2`：

- `onReceipt / progress / signal` 观察入口，以及按原 receipt 显式 `collect / release`。中断观察不取消任务，缺少终态证据不自动收存或释放。
- Windows 11 x64 原生 CLI/Daemon 仍为待实机验收的源码路径，不含桌面、自启或发行归档。

## v0.1.3 — 界舟 GPUI 桌面客户端（2026-11-07）

- 新客户端使用固定 GPUI Kit 0.9.0，保留概览、Harness 详情与设置侧栏，统一按钮、列表、状态与亮暗外观。macOS 最低要求提高到 15，设备架构为 arm64；旧 Swift v0.1.2 下载保留。
- 概览按独立执行编号区分并发，展示近 24 小时开始及尚未结束的执行、最多 50 条快照，以及各 Harness 已上报的 Token 用量。未知结果不会被当作完成，未上报用量不会被当作零。
- 原生会话配置与模型目录只读展示，默认值包含已选环境的本机覆盖。dsh 模型名称和供应方与不透明执行标识分离；接口未提供权限模式时明确显示原生管理，不猜测权限。
- 邀请链接与管理员配对文件进入同一核对流程；本机 config.json 返回明确类型错误。移除可选的旧连接查找/导入入口，保留未完成接入的原身份核对与必要恢复。
- 停止连接与移除服务器分别确认；维护通过受保护的本地拥有者，检查空闲与未确认结果后执行。登录自启偏好和当前服务操作分开，退出界面不会停止独立后台。
- 连接诊断先呈现结论与可执行的下一步，明细按需展开；独立健康探测未提供不否认已有连接。日志直接在 Finder 定位。
- 原任务未知时的恢复检查点与旧操作锁分别管理；核验主机重启证据，不删除旧身份、历史或未知结果，不自动重派或沿用旧审批。
- 文档按产品价值与读者任务重排：设备用户、应用开发者与服务管理员分别进入；旧版操作和源码验证移入参考，不再混在首次接入步骤中。
- App 构建与来源元数据切换到 GPUI，最低系统、版本与下载名一致，保留 Node/Rust 依赖许可与摘要读回。独立 SDK 发行保持 sdk-v0.1.2，workspace 包不发布 npm。

## v0.1.2 — App 与独立 SDK

- 公开 macOS arm64 App 提供 Codex 支持和 dsh 实验适配；SDK `sdk-v0.1.2` 分别提供连接 SDK、Server 与独立设备 Daemon/CLI。
- dsh 复用本机安装、home、登录与配置，首个适配版本为原生 `@deepseek-ai/dsh 0.1.2-rc.1`；支持原生模型、effort、会话续接、审批 options、MCP 和叠加命名 skills root。
- App 首页展示 Harness 数量、安装列表与独立服务连接，按条目查看安装、固定回显、各自历史及诊断；维护区收纳日志、自启和显式后台版本切换。邀请接入不以模型回显为门槛。
- Codex 固定回显使用原生确认的只读模式；dsh 实验回显沿用原生权限配置，不提供只读保证。dsh 无精确最终答案识别与只读结果查回，缺少完成证据保持 unknown。
- 本机 dsh 验收入口为 `pnpm accept:dsh`；合成 SDK / Server / DeviceHost fixture 不替代独立 Daemon 进程、设备或发行包验收。App 仅有 ad-hoc 签名，尚未完成 Developer ID 签名与 Apple 公证。

## v0.1.1 — App 图标更新

- macOS 客户端采用 hutian-ai 现有 Logo；打包时直接缩放并封装为应用图标资源。
- 正式客户端继续由 GitHub Actions 从固定发布提交构建，附带校验和及源码、构建来源元数据。
- 本次只更新 App 图标，公开支持范围仍为 macOS arm64 + Codex。

## 已有能力与历史变更

以下保留项目已有能力与此前收口过程，作为历史说明，不代表本次新增或另行发布。

- 独立 server、设备 Daemon 和 TypeScript client SDK，设备与应用主动连接控制方。
- 设备配对、应用访问授权、凭据轮换、分层诊断和独立安装入口。
- 公开执行方法、能力及原生审批/工具回调类型。
- 持久执行身份、会话隔离、有界并行、结果查询与连接恢复不重派。
- Codex 原生环境复用，经固定 ACPX / Codex ACP 执行、续接和只读查回。
- 独立运行目录、离线 SDK、带来源和摘要的候选归档及 Linux server 镜像构建。
- 早期公开版本的设备支持范围为 macOS arm64 + Codex；当前发行和实验适配状态以支持范围页为准。

### 历史调整

- 曾补充从 GitHub 源码启动、独立设备连接已有 server、诊断和真实两轮验收的步骤；当前客户端入口见 README。
- CI 增加不使用原生账号的源码冒烟、密钥扫描和本地运行数据隐私检查。
- 产品与维护文档统一迁至 `apps/docs-site`，移除重复文档和开发过程快照。
- 曾收敛为 Codex 最小版本，移除其他 Provider、闲置 ACP 执行/探测逻辑、设备容器实验和交互演示控制台。
- 当时设备配置仅接受正式字段和 Codex 条目，删除旧配置的宽松兼容；当前源码已加入具名 dsh 条目。应用继续通过 SDK 执行任务，CLI 用于安装、诊断和验收。

## Unreleased — ZCode runtime (2026-11-18)

- Add a named ZCode adapter using pinned zcode-acp-server 0.88.0 and the selected native installation/account. Reuse the ACP session lifecycle with dsh; preserve native approvals, bounded evidence and no-replay semantics.
- Include ZCode discovery, local self-test metadata and panel selection. New sessions start in build mode; bridge quota auto-resume and remote serving are disabled.
- Project the trailing assistant message only after successful end_turn for application final-answer delivery. Interrupted or tool-ending turns do not promote progress to a final answer.
- macOS source acceptance covers GLM Coding Plan, native execution, MCP, resume, attachments and cancellation. Community protocol compatibility, Windows acceptance, caller Skills and steering remain outside this verified scope. No distribution release.
