# dsh-muteki-hive（Muteki Hive 协同蜂群 DSH 插件）

面向 **DeepSeek Harness Desktop（dsh）** 的原生零依赖插件，用于一键接入 **Muteki Hive v2.4** 多机多智能体 CTF 协同平台。

## 功能亮点

- **无人值守自动参战与并发排队（v2.4 新增）**：另一台电脑开着 DSH 即可自动加入活跃题目协同作战！可在「连接设置 → 无人值守自动参战」或题板顶部状态条设置最大同时解题数（`1~10` 题）、单题子蜂上限、类别过滤、排队挑题策略（`least_bees` / `unassigned_first` / `oldest` / `newest`）及跳过待验 Flag；超出并发上限的题目自动排队，支持置顶插队与跳过；某题解出或收到平台停机指令后**自动释放槽位并立即拉起排队中的下一题**。也支持在 Web 控制台「🤖 无人值守集群」远程暂停/恢复和调整槽位数。
- **无头 CLI 挂机守护（Claude Code / Codex / 自定义 Agent）**：无需开桌面端，通过 `GET /api/hive/v1/autopilot/runner.mjs` 下载零依赖脚本即可在备用电脑挂机并发参战。

- **原生内置 22 个 `hive_*` 工具**：无需手动编辑 MCP JSON 配置，安装即用（`hive_publish_challenge`、`hive_list_challenges`、`hive_join`、`hive_next_task`、`hive_complete_intent`、`hive_orchestrate`、`hive_submit_fact`、`hive_mark_deadend`、`hive_submit_flag`、`hive_flag_verdict`、`hive_progress`、`hive_leave` 等）。
- **多窗口会话隔离**：每个 DSH 对话标签页自动分配独立的 `Mcp-Session-Id`，并行解不同题目互不串台。
- **自动注入协同规范**：连上平台后自动向系统提示词注入 Muteki Hive 铁律（`<untrusted_blackboard_data>` 防提示注入、两段式 Flag 验证、掉线接力 `relay_handoff`、心跳保活与 `whats_new` 增量同步），无需再额外装 skill。
- **一键新建会话开解 + 自动拉取附件**：点击题目名称或「🚀 新建会话开解」，自动创建独立工作区与新会话、拉取校验非对话附件到本地（按 SHA256 去重、不自动解压）、绑定房间并立即跳转开工；详情页支持手动拉取/下载/补传附件，发题页支持多文件上传。
- **外部 CCB 平台自动备份**：在「连接设置」配置 CCB 地址与管理员凭据后，发题、开题、传附件会自动同步题目描述与附件到 CCB 备份平台（自动按文件名与大小去重，忽略 `transcript-*.md`）。
- **双向实时推送（平台 → 终端）**：
  - 自动订阅所加入题目的实时事件（SSE 长连接 + 4 秒 JSON 轮询双保险，兼容 Cloudflare Tunnel 与旧版 Hive）。
  - 队友或平台确认出 Flag（`flag_confirmed`）、队长下发 `stop` 指令时，**立即自动中断当前 DSH 任务**并写入收工提示，避免多机重复跑。
  - 支持平台向指定终端或全队广播 `message`（提醒）/ `steer`（转向）/ `stop`（停机）；队友提交候选 Flag、假 Flag 驳回重开、动态靶机换地址都会实时推送到会话。
- **出 Flag 自动同步 + 一键导出全队/全套比赛包（v2.6 新增）**：
  - 调用 `hive_submit_flag` 提交候选 Flag、平台确认解出（`flag_confirmed`）或收到队长 `stop` 指令时，**先完成停机收尾，再自动无损同步 `.md` + `.jsonl` 到 Hive 服务端（同会话自动覆盖更新不重复，失败自动重试 3 次）**，并自动在 `~/.dsh/muteki-hive-exports/` 保存一份本地 4 文件比赛包（`SHA256SUMS.txt`）。
  - 题板与 Web 指挥台新增 **`📦 一键下载完整比赛包 (.zip)`**（单题合并全队 `00-merged-reasoning.jsonl` + `01-merged-conversation.md` + `02-archive.json` + `raw/*` + `SHA256SUMS.txt`）与 **`📦 导出全部已解题 (.zip)`**。
- **比赛级无损模型推理日志导出（v2.5）**：
  - 直接解析 DSH v4 多帧 Zstd 会话日志（支持当前活跃会话和历史已关闭会话），**零截断**完整保留每一步 `reasoning` 思考链、工具调用参数与完整返回、模型/推理强度、`input/output/cache` Token 统计、系统提示词以及全部递归 **subagent 子智能体**推理日志。
  - 支持导出 **`reasoning.jsonl`（比赛推荐原始日志，含末尾 SHA256 完整性校验行）**、完整可读 `.md` 报告、结构化 `.json`，或一键打包全套比赛目录（含 `SHA256SUMS.txt`）至 `~/.dsh/muteki-hive-exports/`。
  - 同步到 Hive 网页端时会同时上传 `.md` + `.jsonl` 两份完整日志（超过 45MB 自动精简重复 tool schema 适配平台 50MB 上限），并自动排除在题目附件下载与 CCB 备份之外。
- **对话页原生协同 UI 与一键自动加入**：
  - 对话页右上角 `Hive` 状态按钮 + 右侧滑出协同抽屉（无需离开当前对话）
  - 输入框底部可点击状态胶囊（已连接 / 已加入某题 / 活跃题数）
  - 会话内完整 `Muteki Hive` 标签页与侧栏蜂巢图标工作台
  - **题板协同**：点击「让本会话加入」直接调用宿主 `hive_join(auto_claim=true)` 并通过 `sessionController.prompt` 自动发送开工指令（无需复制粘贴提示词）；也支持「仅加入」和「离开房间」
  - **发布题目**：在 DSH 内直接向全队发题并一键让本会话加入开工
  - **连接设置**：填写 Hive URL、Bearer Token、Agent 昵称与擅长方向，支持一键保存并测试连接（延迟 + 身份 + MCP 22 工具检测）

## 安装方式

### Windows（推荐）

方式一：双击 `一键安装.bat`，安装完成后重启 DeepSeek Harness Desktop，在左侧栏打开「Muteki Hive」→「连接设置」填入队长给你的地址和 `mh_*` Token。

方式二：PowerShell 一步安装并写入连接配置：

```powershell
git clone -b dsh-plugin --single-branch https://github.com/moliyu1101/multi-ctf.git dsh-muteki-hive
powershell -ExecutionPolicy Bypass -File .\dsh-muteki-hive\install.ps1 `
  -HiveUrl "https://你的Hive地址" `
  -HiveToken "mh_你的Token" `
  -AgentLabel "你的昵称-dsh"
```

诊断检查（只读，不改文件）：

```powershell
powershell -ExecutionPolicy Bypass -File .\multi-ctf\plugins\dsh-muteki-hive\install.ps1 -Doctor
```

### macOS / Linux

```bash
git clone -b dsh-plugin --single-branch https://github.com/moliyu1101/multi-ctf.git dsh-muteki-hive
bash ./dsh-muteki-hive/install.sh \
  --url "https://你的Hive地址" \
  --token "mh_你的Token" \
  --label "你的昵称-dsh"
```

## 卸载

- Windows：双击 `一键卸载.bat` 或运行 `.\uninstall.ps1`（加 `-PurgeConfig` 同时删除 `~/.dsh/muteki-hive.json`）。
- macOS / Linux：`bash ./uninstall.sh`（加 `--purge-config` 删除配置文件）。

## 常见问题

- **配置文件位置**：`~/.dsh/muteki-hive.json`（Unix 权限 `0600`，Token 永不写入代码仓库）。
- **环境变量回退**：若配置文件为空，会自动回退读取 `HIVE_URL` / `MUTEKI_HIVE_URL` 和 `HIVE_TOKEN` / `MUTEKI_HIVE_TOKEN`。
- **更新后未生效**：重启 DeepSeek Harness Desktop 即可加载新插件；若提示找不到 `pnpm`，请确认已安装 DeepSeek Harness Desktop 或全局安装 `pnpm`。
- **Web 控制台**：连接后点击面板右上角「打开 Web 控制台」可查看协作拓扑图与 LLM Planner 设置。
