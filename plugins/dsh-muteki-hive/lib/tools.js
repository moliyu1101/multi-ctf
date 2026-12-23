function schema(properties, required = []) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: true,
  };
}

export const HIVE_TOOL_DEFS = [
  {
    name: "hive_publish_challenge",
    description:
      "把一道题发布到 Hive 平台（新建一题 = 新建活跃 Run + 共享黑板 + 默认自动拆解初始任务 DAG）。重复发布返回已有活跃 Run。",
    inputSchema: schema(
      {
        name: { type: "string", description: "题目名称" },
        description: { type: "string", description: "题面描述（目标、附件说明、提示等）" },
        category: {
          type: "string",
          description: "类别：web/pwn/rev/crypto/misc/forensics（默认 misc）",
        },
        target: {
          type: "string",
          description: "目标地址，如 http://1.2.3.4:8080 或 host:port（可选）",
        },
        flag_format: { type: "string", description: "flag 格式，如 flag{...}（可选）" },
        expected_flags: { type: "integer", description: "需要多少个 flag（默认 1）" },
        max_participants: {
          type: "integer",
          description: "最大在线子蜂数（默认 12，范围 1..32）",
        },
        orchestrate_mode: {
          type: "string",
          enum: ["auto", "playbook", "llm", "none"],
          description: "编排模式：auto(Playbook+LLM)、playbook、llm、none（默认 auto）",
        },
        orchestrate_hint: { type: "string", description: "给编排器的初始方向提示（可选）" },
        auto_solve_on_flag: {
          type: "boolean",
          description: "交 flag 是否直接锁题 solved（默认 false，建议走两段式候选确认防假 flag 锁题）",
        },
        auto_orchestrate: {
          type: "boolean",
          description: "发布后是否立即按类别与关键词自动拆解任务 DAG（默认 true，向后兼容）",
        },
        challenge_key: {
          type: "string",
          description: "自定义全队唯一标识（默认 sha256(名称+描述)）",
        },
      },
      ["name", "description"],
    ),
  },
  {
    name: "hive_list_challenges",
    readOnly: true,
    description:
      "列出平台上的题目：正在跑（active）、待验候选 Flag（pending_flag）、已解出（solved）、已结束（finished），含在线人数、任务进度、附件数。",
    inputSchema: schema({
      status: {
        type: "string",
        enum: ["all", "active", "pending_flag", "solved", "finished"],
        description: "按状态过滤（默认 all）",
      },
    }),
  },
  {
    name: "hive_update_challenge",
    description:
      "动态更新题目信息：靶机重启换地址（target）、追加官方 Hint（append_hint）、更新描述/flag格式或开关题（active/finished），实时广播给全队。",
    inputSchema: schema({
      challenge_key: { type: "string", description: "题目 key（已 join 可省略）" },
      target: { type: "string", description: "新的靶机地址" },
      append_hint: { type: "string", description: "追加的官方提示 / 新线索" },
      description: { type: "string", description: "覆盖题面描述" },
      flag_format: { type: "string", description: "更新 flag 格式" },
      status: { type: "string", enum: ["active", "finished"], description: "重开或关闭题目" },
    }),
  },
  {
    name: "hive_list_attachments",
    readOnly: true,
    description:
      "列出题目的二进制附件清单（含 sha256、下载路径与 curl 下载命令），请在本机 shell 下载分析，不要把二进制塞进上下文。",
    inputSchema: schema({
      challenge_key: { type: "string", description: "题目 key（已 join 可省略）" },
    }),
  },
  {
    name: "hive_join",
    description:
      "手动加入一道正在跑的题（绑定到当前 DSH 会话独立的 Mcp-Session-Id，多窗口互不串题；切换题目会自动释放旧租约）。默认自动填充 engine=\"dsh\"。",
    inputSchema: schema(
      {
        challenge_key: {
          type: "string",
          description: "要加入的 challenge_key（来自 hive_list_challenges）",
        },
        agent_label: {
          type: "string",
          description: "显示给队友的名字，如 tian-dsh（默认取插件设置或 owner）",
        },
        engine: {
          type: "string",
          description: "引擎：dsh / claude / codex / cursor（本插件默认 dsh）",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description: '擅长标签，如 ["web","exploit"] 或 ["pwn","rev"]',
        },
        auto_claim: {
          type: "boolean",
          description: "加入后是否立刻自动认领最高分任务（默认 false）",
        },
        human: { type: "string", description: "操作者名字（默认取 token 的 owner）" },
        node: { type: "string", description: "所在机器名（可选）" },
      },
      ["challenge_key"],
    ),
  },
  {
    name: "hive_next_task",
    description:
      "弹性调度：自动原子领取当前对你得分最高的任务（优先掉线回收接力任务 > 能力匹配 > 高优 > 引擎多样性 > FIFO），并附带上一任遗留的 relay_handoff 与 whats_new。",
    inputSchema: schema({
      lease_minutes: { type: "number", description: "租约分钟数（默认 15，最大 240）" },
    }),
  },
  {
    name: "hive_complete_intent",
    description:
      "标记当前任务完成（done / dead_end / blocked），自动解锁依赖它的下游 DAG 任务，并返回下一个推荐任务与 whats_new。",
    inputSchema: schema(
      {
        intent_id: { type: "string", description: "任务 ID，如 intent_1" },
        result: {
          type: "string",
          enum: ["done", "dead_end", "blocked"],
          description: "完成状态（默认 done）",
        },
        summary: { type: "string", description: "简短总结本任务结果" },
      },
      ["intent_id"],
    ),
  },
  {
    name: "hive_orchestrate",
    description:
      "触发自动编排补队列：若平台配置了 LLM Planner（可在 /hive 控制台设置多供应商模型）则结合黑板状态动态规划新任务，否则使用内置领域启发式规则补充未覆盖方向。",
    inputSchema: schema({
      challenge_key: { type: "string", description: "题目 key（已 join 可省略）" },
      hint: { type: "string", description: "给编排器的方向提示（可选）" },
      model: { type: "string", description: "临时指定模型名覆盖全局默认（可选）" },
    }),
  },
  {
    name: "hive_context",
    readOnly: true,
    description:
      "读取当前题目的有界黑板上下文（包裹在 <untrusted_blackboard_data> 中）：题目、附件、事实、死路、编排任务与租约、队友进度、候选/已确认/驳回 flag。",
    inputSchema: schema({
      challenge_key: { type: "string", description: "只读查看某题上下文（未 join 时可用）" },
      worker_id: { type: "string", description: "仅 admin/同 owner 可指定" },
    }),
  },
  {
    name: "hive_query",
    readOnly: true,
    description:
      "分页查询黑板对象。可按 id 取单条（fact_001 / event_12 / intent_1），或按 type 列表 + search 过滤。",
    inputSchema: schema({
      id: {
        type: "string",
        description: "对象 ID：fact_001、event_12、intent_1 或 fact_seq_17",
      },
      type: {
        type: "string",
        enum: ["fact", "dead_end", "intent", "event", "flag"],
        description: "列表类型（默认 fact）",
      },
      search: { type: "string", description: "关键字过滤" },
      cursor: { type: "integer", description: "分页游标（默认 0）" },
      limit: { type: "integer", description: "每页数量（默认 20，最大 100）" },
    }),
  },
  {
    name: "hive_list_intents",
    readOnly: true,
    description: "列出当前题目的所有探索任务、DAG 依赖、租约持有者、掉线回收次数与可接力上下文。",
    inputSchema: schema({}),
  },
  {
    name: "hive_claim_intent",
    description:
      "手动认领指定方向或新建方向（带独占租约，默认 15 分钟）。传 intent_id 认领/续租；传 new_direction 新建并认领。",
    inputSchema: schema({
      intent_id: { type: "string", description: "已有方向 ID，如 intent_1" },
      new_direction: { type: "string", description: "新方向描述（新建 intent 并认领）" },
      coverage_key: { type: "string", description: "去重键，如 web:sqli:/login" },
      goal: { type: "string", description: "新方向的完整目标（可选）" },
      expected_observable: { type: "string", description: "预期可观测结果（可选）" },
      stop_condition: { type: "string", description: "停止条件（可选）" },
      lease_minutes: { type: "number", description: "租约分钟数（默认 15，最大 240）" },
    }),
  },
  {
    name: "hive_release_intent",
    description: "主动释放你持有的任务租约，让其他在线子蜂可以立刻接手。",
    inputSchema: schema(
      {
        intent_id: { type: "string", description: "要释放的任务 ID" },
        reason: { type: "string", description: "释放原因（可选）" },
      },
      ["intent_id"],
    ),
  },
  {
    name: "hive_submit_fact",
    description:
      "提交可验证结论到共享黑板（立即对全队可见）。若填 enables 字段，编排器会自动派生一条高优跟进任务供队友接力！",
    inputSchema: schema(
      {
        title: { type: "string", description: "一句话结论标题" },
        content: { type: "string", description: "结论正文：机制、payload、凭据、下一步能做什么" },
        evidence_artifact: {
          type: "string",
          description: "证据工件 ID（来自 hive_upload_artifact）",
        },
        supersedes: { type: "string", description: "要替换的旧事实 ID，逗号分隔" },
        enables: {
          type: "string",
          description: "该突破解锁的新能力与下一步（自动派生高优跟进任务）",
        },
        confidence: { type: "number", description: "置信度 0..1（默认 0.9）" },
      },
      ["title", "content"],
    ),
  },
  {
    name: "hive_mark_deadend",
    description: "记录已被真实测试排除的方向，避免队友重复踩坑。",
    inputSchema: schema(
      {
        reason: { type: "string", description: "为什么此路不通" },
        tested: { type: "string", description: "测试了什么" },
        observed: { type: "string", description: "实际观察到的结果" },
      },
      ["reason"],
    ),
  },
  {
    name: "hive_submit_flag",
    description:
      "提交 flag（默认记录为候选 flag，不锁死黑板，等待比赛平台验证后调 hive_flag_verdict 确认或标假重开）。",
    inputSchema: schema(
      {
        flag: { type: "string", description: "完整 flag 字符串" },
      },
      ["flag"],
    ),
  },
  {
    name: "hive_flag_verdict",
    description:
      "记录比赛平台对候选 flag 的判定结果：accepted=true 确认解出并关闭题目；accepted=false 标为假 flag 并记录死路、广播全队继续解题。",
    inputSchema: schema(
      {
        flag: { type: "string", description: "要判定的 flag 字符串" },
        accepted: { type: "boolean", description: "true=正确解出，false=假 flag 重开" },
        reason: { type: "string", description: "备注/驳回原因（可选）" },
        challenge_key: { type: "string", description: "题目 key（已 join 可省略）" },
      },
      ["flag", "accepted"],
    ),
  },
  {
    name: "hive_upload_artifact",
    description:
      "上传内联文本证据（脚本输出、payload、日志），返回 artifact_id 供 hive_submit_fact 引用。（禁止传 path；二进制附件请走 REST /attachments 接口）",
    inputSchema: schema(
      {
        content: { type: "string", description: "UTF-8 文本内容" },
        note: { type: "string", description: "说明这个工件是什么" },
        name: { type: "string", description: "标题（可选）" },
      },
      ["content"],
    ),
  },
  {
    name: "hive_read_artifact",
    readOnly: true,
    description: "分片读取文本工件内容。",
    inputSchema: schema(
      {
        id: { type: "string", description: "工件 ID，如 art_1a2b3c4d" },
        offset: { type: "integer", description: "字符偏移（默认 0）" },
        length: { type: "integer", description: "读取字符数（默认 4000，最大 32000）" },
      },
      ["id"],
    ),
  },
  {
    name: "hive_progress",
    description:
      "同步一句话进度与下一步计划，同时作为保活心跳（建议每 5 分钟内调一次），并返回 teammates 的 whats_new 增量动态。",
    inputSchema: schema(
      {
        summary: { type: "string", description: "到目前为止做了什么、发现了什么" },
        next_step: { type: "string", description: "接下来准备做什么" },
      },
      ["summary"],
    ),
  },
  {
    name: "hive_leave",
    description: "离开当前题目：释放全部租约并写交接说明，供队友无缝接力。",
    inputSchema: schema({
      handoff: { type: "string", description: "给队友的交接说明" },
    }),
  },
  {
    name: "hive_whoami",
    readOnly: true,
    description: "查看当前 token 身份、权限与当前会话绑定的 worker / 题目。",
    inputSchema: schema({}),
  },
];

export function formatToolResult(value) {
  if (value && typeof value === "object" && typeof value.text === "string") {
    const meta = { ...value };
    delete meta.text;
    const keys = Object.keys(meta);
    if (keys.length === 0) return value.text;
    return `${value.text}\n\n---\n${JSON.stringify(meta, null, 2)}`;
  }
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? { ok: true }, null, 2);
}

export function extractSessionKey(exec) {
  const sid =
    exec?.session?.id ||
    exec?.sessionId ||
    exec?.conversationId ||
    exec?.agent?.session?.id ||
    exec?.agent?.id ||
    "default";
  return String(sid || "default");
}

export function registerHiveTools(ctx, client) {
  const disposers = [];
  for (const def of HIVE_TOOL_DEFS) {
    const tool = {
      name: def.name,
      description: def.description,
      parameters: def.inputSchema,
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: formatToolResult(value) }],
      },
      ...(def.readOnly ? { isConcurrencySafe: () => true } : {}),
      async execute(args, exec) {
        const sessionKey = extractSessionKey(exec);
        return client.callTool(def.name, args ?? {}, sessionKey);
      },
    };
    const dispose = ctx.tools.register(tool);
    if (typeof dispose === "function") {
      disposers.push(dispose);
    }
  }
  return disposers;
}
