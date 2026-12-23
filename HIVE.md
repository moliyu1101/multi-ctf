# Muteki Hive v2.0 · 弹性自动编排与多端 MCP 协同解题平台

> 基于 [FishCodeTech/muteki](https://github.com/FishCodeTech/muteki) v0.5.5 改造，部署于公网 VPS（无需 VPN / Tailscale）。
> 核心能力：**手动优先 MCP（Claude Code / Codex / dsh Desktop）+ 弹性自动编排 DAG + 掉线看门狗主动回收与无缝接力 + 两段式候选 Flag 验证 + 二进制附件分发 + LFI 安全加固**。

---

## 1. v2.0 核心能力总览

| 能力 | 说明 |
|---|---|
| **弹性自动编排** | 发布题目时按类别（`web`/`pwn`/`rev`/`crypto`/`misc`/`forensics`）与题面关键词自动拆解初始任务 DAG；提交突破事实带 `enables` 自动派生高优跟进任务；支持 `hive_orchestrate`（配置 `MUTEKI_HIVE_PLANNER_*` 时走 OpenAI 兼容 LLM 动态规划，否则自动回退领域启发式规则）。 |
| **掉线容错与接力调度** | 后台看门狗每 15s 巡检一次（默认失联阈值 300s，可设 `MUTEKI_HIVE_OFFLINE_SECS`）。一旦子蜂掉线或租约到期，**立刻回收租约并记录上一任进度/交接信息**；其他在线或新加入的子蜂调用 `hive_next_task` 时按评分优先接力该任务（掉线回收 `+45` > 能力匹配 > 高优 > 引擎多样性 > FIFO）；掉线子蜂重连后自动复活，无需重走 join。 |
| **两段式 Flag 验证** | 默认 `auto_solve_on_flag=false`：提交 flag 仅记为候选并高亮广播，不锁死黑板。经比赛平台确认后调 `hive_flag_verdict(accepted=true)` 置 solved，或 `accepted=false` 调上游 `SharedGraph::reopen_after_false_positive` 记为死路并广播全队继续解题。 |
| **多窗口会话隔离** | 按 `Mcp-Session-Id` 绑定 worker，同一 token 开多个 dsh / Claude 窗口做不同题互不串题；切换题目自动释放旧租约并标 `switched`；并发名额按在线人数统计。 |
| **动态靶机 & 二进制附件** | `hive_update_challenge` 实时更新靶机地址 / 追加官方 Hint 并广播全队；REST `/api/hive/v1/challenges/{key}/attachments` 支持 ≤50MB 二进制上传下载，`hive_list_attachments` 返回 `sha256` 与 `curl` 下载命令。 |
| **被动增量同步 (`whats_new`)** | 每次调用高频工具都会自动捎带最多 5 条 teammates 的最新突破、假 flag 驳回、靶机变更或掉线回收通知。 |
| **安全加固** | 移除普通成员通过 `hive_upload_artifact(path=...)` 读取服务器本地文件的 LFI 风险；黑板内容以 `<untrusted_blackboard_data>` 包裹防 Prompt Injection。 |
| **战术指挥台 `/hive`** | 零构建单文件深色控制台：总览筛选、候选 Flag 一键确认/驳回、调度遥测条、子蜂矩阵、DAG 租约与强制回收、拖拽传附件、弹窗发题/改靶机/新建任务、四端接入指南一键复制。 |

---

## 2. VPS 部署（HTTPS + 防火墙 + 守护 + 热备）

### 2.1 下载与启动

仓库自带 `.github/workflows/hive-release.yml`，推送 `main` 后自动产出：
`https://github.com/moliyu1101/multi-ctf/releases/download/hive-latest/muteki-hive-linux-amd64.tar.gz`

```bash
mkdir -p /opt/muteki-hive && cd /opt/muteki-hive
curl -fL -o pkg.tar.gz https://github.com/moliyu1101/multi-ctf/releases/download/hive-latest/muteki-hive-linux-amd64.tar.gz
tar -xzf pkg.tar.gz --strip-components=1

# 写入环境变量（chmod 600）
cat > /opt/muteki-hive/.env <<'EOF'
MUTEKI_WEB_PASSWORD=换成强密码
MUTEKI_HIVE_OFFLINE_SECS=300
# 可选：启用 LLM 动态编排器
# MUTEKI_HIVE_PLANNER_URL=https://api.deepseek.com/v1
# MUTEKI_HIVE_PLANNER_MODEL=deepseek-chat
# MUTEKI_HIVE_PLANNER_KEY=sk-...
EOF
chmod 600 /opt/muteki-hive/.env

# 使用 systemd 守护
cp deploy/muteki-hive.service /etc/systemd/system/muteki-hive.service
systemctl daemon-reload && systemctl enable --now muteki-hive
```

### 2.2 Caddy HTTPS 反代与防火墙

> **重要**：若后端监听 `--ui-host 127.0.0.1`，反代必须加 `header_up Host 127.0.0.1:3101`，否则会触发 `web.rs` 的 `403 auth.host_invalid`。推荐使用 `--ui-host 0.0.0.0` + `ufw deny 3101/tcp`。

模板见 [`deploy/Caddyfile.example`](deploy/Caddyfile.example)（已禁用 SSE 缓冲并在 `/events` 与附件下载路径跳过日志，避免 `?token=` 落盘）。无域名时可用 `hive.<VPS-IP>.sslip.io` 让 Caddy 自动签发 Let's Encrypt 证书。

```bash
sudo ufw allow 22/tcp && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw deny 3101/tcp
sudo ufw enable
```

### 2.3 SQLite 热备

使用 [`deploy/backup-sqlite.sh`](deploy/backup-sqlite.sh)，写入 cron 每 30 分钟备份一次（保留最新 24 份）：

```bash
*/30 * * * * /opt/muteki-hive/deploy/backup-sqlite.sh >> /var/log/hive-backup.log 2>&1
```

### 2.4 签发队友 Token

```bash
/opt/muteki-hive/bin/muteki-server hive-token --state-dir /opt/muteki-hive/state issue \
  --owner tian --label "tian-dsh" --expires-days 5
```

---

## 3. 三端接入配置

### dsh（DeepSeek Harness Desktop）

打开 **设置 → MCP 工作台 → 粘贴 JSON**：

```json
{
  "mcpServers": {
    "hive": {
      "type": "streamable-http",
      "url": "https://<你的域名>/mcp",
      "headers": { "Authorization": "Bearer mh_xxx" }
    }
  }
}
```

### Claude Code

```bash
claude mcp add --transport http hive "https://<你的域名>/mcp" \
  --header "Authorization: Bearer mh_xxx"
```

### Codex（`~/.codex/config.toml`）

```toml
[mcp_servers.hive]
url = "https://<你的域名>/mcp"
http_headers = { Authorization = "Bearer mh_xxx" }
```

### stdio 兜底（任意客户端）

`tools/hive-mcp/hive_mcp.py` 现已内置对 502/503/504/网络超时的安全重试（只读与握手方法）和 `Mcp-Session-Id` 透传：

```bash
HIVE_URL="https://<你的域名>" HIVE_TOKEN="mh_xxx" python3 tools/hive-mcp/hive_mcp.py --test
```

---

## 4. MCP 工具列表（22 个）

| 类别 | 工具 | 说明 |
|---|---|---|
| 题目管理 | `hive_publish_challenge` | 发布题目（默认 `auto_orchestrate=true`, `auto_solve_on_flag=false`） |
| 题目管理 | `hive_list_challenges` | 题目列表（支持 `all/active/pending_flag/solved/finished`） |
| 题目管理 | `hive_update_challenge` | 动态改靶机地址、追加 Hint、开关题并广播 |
| 附件 | `hive_list_attachments` | 二进制附件清单（`sha256`、`curl_hint`） |
| 加入与上下文 | `hive_join` | 加入题目（支持 `skills`、`auto_claim`，按 `Mcp-Session-Id` 隔离） |
| 加入与上下文 | `hive_context` | `<untrusted_blackboard_data>` 包裹的有界黑板上下文 |
| 加入与上下文 | `hive_query` | 分页/搜索/按 ID 查询 |
| 加入与上下文 | `hive_leave` | 离开并释放租约、写入 handoff |
| 加入与上下文 | `hive_whoami` | 查看身份与会话绑定 |
| 编排与调度 | `hive_next_task` | 弹性调度领取最高分任务（含掉线接力 `relay_handoff`） |
| 编排与调度 | `hive_complete_intent` | 完成任务并解锁下游 DAG，返回下一个推荐任务 |
| 编排与调度 | `hive_orchestrate` | 触发 LLM 或启发式编排补队列 |
| 编排与调度 | `hive_list_intents` | 全部任务、DAG 依赖、租约与回收状态 |
| 编排与调度 | `hive_claim_intent` | 手动认领/新建/续租方向 |
| 编排与调度 | `hive_release_intent` | 主动释放租约 |
| 证据链 | `hive_submit_fact` | 提交结论（`enables` 自动派生高优跟进任务） |
| 证据链 | `hive_mark_deadend` | 记录已排除方向 |
| 证据链 | `hive_upload_artifact` | 内联文本证据上传（已禁用普通成员 `path` 防 LFI） |
| 证据链 | `hive_read_artifact` | 分片读取文本工件 |
| 心跳 | `hive_progress` | 同步进度 + 保活心跳 + 返回 `whats_new` |
| Flag | `hive_submit_flag` | 提交候选 Flag（默认不锁题） |
| Flag | `hive_flag_verdict` | 确认解出（`accepted=true`）或标假重开（`accepted=false`） |

---

## 5. 测试验证

```bash
# 单元测试（Windows 若无 sccache，加 --config "build.rustc-wrapper=''"）
cargo test -p muteki-server hive --config "build.rustc-wrapper=''"

# 端到端冒烟测试
HIVE_URL=http://127.0.0.1:3101 HIVE_TOKEN=<admin-token> python tools/hive-mcp/smoke_test.py
```
