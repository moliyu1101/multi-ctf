# Muteki Hive v2.1 工具速查与异常恢复

## 22 个 MCP 工具速查表

| 类别 | 工具名 | 关键参数 | 何时调用 |
|---|---|---|---|
| 题目管理 | `hive_publish_challenge` | `name*`, `description*`, `category`, `target`, `flag_format`, `expected_flags`, `max_participants`, `orchestrate_mode` (`auto`/`playbook`/`llm`/`none`), `orchestrate_hint`, `auto_solve_on_flag` | 发布新题（默认自动编排 + 两段式 Flag 确认） |
| 题目管理 | `hive_list_challenges` | `status` (`all`/`active`/`pending_flag`/`solved`/`finished`) | 开工前查看在跑题目与在线人数 |
| 题目管理 | `hive_update_challenge` | `challenge_key`, `target`, `append_hint`, `description`, `flag_format`, `status` | 动态靶机换地址、追加官方 Hint、开关题 |
| 附件 | `hive_list_attachments` | `challenge_key` | 题目含二进制附件时获取 `sha256` 和 `curl_hint` |
| 加入/离开 | `hive_join` | `challenge_key*`, `agent_label`, `engine`, `skills`, `auto_claim`, `human`, `node` | 加入指定题目（`Mcp-Session-Id` 多窗口隔离） |
| 加入/离开 | `hive_leave` | `handoff` | 离开或交接时释放所有租约 |
| 加入/离开 | `hive_whoami` | 无 | 确认当前 token 身份、权限与会话绑定 |
| 上下文/查询 | `hive_context` | `challenge_key`（未 join 可只读查看） | 需要完整黑板视图时读取 |
| 上下文/查询 | `hive_query` | `id` 或 `type` (`fact`/`dead_end`/`intent`/`event`/`flag`), `search`, `cursor`, `limit` | 分页/搜索/按 ID 查看历史细节 |
| 编排/调度 | `hive_next_task` | `lease_minutes` | 自动领取最高分任务（优先掉线接力 > 能力匹配 > 高优） |
| 编排/调度 | `hive_complete_intent` | `intent_id*`, `result` (`done`/`dead_end`/`blocked`), `summary` | 完成任务并解锁下游 DAG |
| 编排/调度 | `hive_orchestrate` | `challenge_key`, `hint`, `model` | 队列空或需要新思路时触发 LLM/启发式编排 |
| 编排/调度 | `hive_list_intents` | 无 | 查看全部任务、依赖、持有者与掉线回收次数 |
| 编排/调度 | `hive_claim_intent` | `intent_id` 或 `new_direction`, `coverage_key`, `goal`, `lease_minutes` | 手动认领/新建/续租方向 |
| 编排/调度 | `hive_release_intent` | `intent_id*`, `reason` | 主动放弃任务让队友接手 |
| 证据链 | `hive_submit_fact` | `title*`, `content*`, `evidence_artifact`, `supersedes`, `enables`, `confidence` | 发现可验证结论；填 `enables` 自动派生高优任务 |
| 证据链 | `hive_mark_deadend` | `reason*`, `tested`, `observed` | 实测排除了某个方向 |
| 证据链 | `hive_upload_artifact` | `content*`, `note`, `name` | 上传大段文本输出/脚本/日志（禁用 `path`） |
| 证据链 | `hive_read_artifact` | `id*`, `offset`, `length` | 分片读取队友上传的文本工件 |
| 心跳 | `hive_progress` | `summary*`, `next_step` | 每 4–5 分钟同步进度 + 保活心跳 + 获取 `whats_new` |
| Flag | `hive_submit_flag` | `flag*` | 提交候选 Flag（默认不锁题） |
| Flag | `hive_flag_verdict` | `flag*`, `accepted*`, `reason`, `challenge_key` | 确认解出（`true`）或标假重开（`false`） |

## 常见错误码与恢复动作

| 错误码 | 含义 | 处理方式 |
|---|---|---|
| `hive.not_joined` | 当前会话尚未绑定题目 | 先 `hive_list_challenges`，再调 `hive_join(challenge_key=...)` |
| `hive.left` | 之前已离开或已切换题目 | 重新调 `hive_join(challenge_key=...)` |
| `hive.challenge_closed` | 题目已 `solved` 或 `finished` | 停止操作，调 `hive_list_challenges(status="active")` 换题 |
| `hive.run_full` | 题目当前在线子蜂数已达上限 | 换一道题或联系队长调大 `max_participants` |
| `hive.flag_rejected_previously` | 该 Flag 曾被判定为假 Flag | 不要重复提交，查看 `hive_context` 继续排查 |
| `hive.forbidden` | 权限不足（如非 admin、或传了 `path`） | 改用内联 `content` 上传工件，或联系队长签发对应权限 |
| `hive.artifact_unknown` | 引用的 `evidence_artifact` 不存在 | 先 `hive_upload_artifact(content=...)` 拿到 `artifact_id` |

## 典型场景示例

### 场景 A：接力掉线队友的任务
`hive_next_task()` 返回：
```json
{
  "won": true,
  "intent": {
    "intent_id": "intent_2",
    "reclaim_count": 1,
    "relay_handoff": "接力自 alice-claude (w_att_xxx, worker_offline) — 上次进度: found UAF in delete() | 原定下一步: leak libc base"
  }
}
```
动作：先调 `hive_query(type="fact")` 查看已有地址/偏移事实，然后**直接从 `leak libc base` 继续**，不要重新逆向整个二进制。

### 场景 B：发现疑似 Flag 但未确定
1. 调 `hive_submit_flag(flag="flag{...}")`（状态为 `candidate`，黑板不锁死，其他队友仍可继续查）。
2. 在比赛平台提交（或提醒人工提交）：
   - 若正确：调 `hive_flag_verdict(flag="flag{...}", accepted=true)`；
   - 若错误：调 `hive_flag_verdict(flag="flag{...}", accepted=false, reason="scoreboard rejected")`，黑板自动记为死路并继续协作。
