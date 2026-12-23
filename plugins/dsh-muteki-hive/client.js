/* Muteki Hive 协同蜂群 (dsh-muteki-hive) Web / Desktop Client
 *
 * 三个界面入口：
 *  1. conversation.input.dock — 实时连接状态胶囊（在线题数 / 成员身份 / 连接状态）
 *  2. conversation.view       — 会话内「Muteki Hive」工作台
 *  3. sidebar.panellist + main — 侧栏蜂巢图标独立工作台
 *
 * 三个标签页：题板协同 / 发布题目 / 连接设置
 */
window.__ModuleLoader__.load({
  id: "dsh-muteki-hive",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useCallback = React.useCallback;

    var PLUGIN_ID = "dsh-muteki-hive";
    var PANEL_ID = "muteki-hive-panel";
    var TAB_LABEL = "Muteki Hive";
    var API_BASE = "/muteki-hive";
    var POLL_MS = 8000;
    var DOCK_POLL_MS = 12000;
    var TOAST_MS = 3200;

    var CATEGORIES = ["web", "pwn", "rev", "crypto", "misc", "forensics"];
    var CATEGORY_LABEL = {
      web: "Web",
      pwn: "Pwn",
      rev: "Rev",
      reverse: "Rev",
      crypto: "Crypto",
      misc: "Misc",
      forensics: "Forensics",
    };
    var STATUS_FILTERS = [
      ["all", "全部"],
      ["active", "进行中"],
      ["pending_flag", "待验 Flag"],
      ["solved", "已解出"],
    ];
    var STATUS_LABEL = {
      active: "进行中",
      pending_flag: "待验 Flag",
      solved: "已解出",
      finished: "已结束",
    };
    var ORCHESTRATE_MODES = [
      ["auto", "auto（Playbook + LLM）"],
      ["playbook", "playbook（内置规则）"],
      ["llm", "llm（动态模型规划）"],
      ["none", "none（仅人工拆解）"],
    ];

    var CSS = [
      "body{--mh-bg:#f7f9fc;--mh-panel:#ffffff;--mh-card:#f9fbff;--mh-border:#dce5f0;--mh-border-strong:#bfd0e4;--mh-ink:#0f1f33;--mh-ink-2:#2c425a;--mh-muted:#60748b;--mh-accent:#f59e0b;--mh-accent-2:#d97706;--mh-accent-soft:rgba(245,158,11,.12);--mh-ok:#16a34a;--mh-ok-soft:rgba(22,163,74,.12);--mh-warn:#d97706;--mh-warn-soft:rgba(217,119,6,.12);--mh-err:#dc2626;--mh-err-soft:rgba(220,38,38,.12);--mh-info:#2563eb;--mh-info-soft:rgba(37,99,235,.1);--mh-input:#ffffff}",
      "body[data-ds-dark-theme]{--mh-bg:#0d1320;--mh-panel:#121b2d;--mh-card:#162238;--mh-border:rgba(148,163,184,.2);--mh-border-strong:rgba(148,163,184,.36);--mh-ink:#edf2f7;--mh-ink-2:#cbd5e1;--mh-muted:#94a3b8;--mh-accent:#fbbf24;--mh-accent-2:#f59e0b;--mh-accent-soft:rgba(251,191,36,.15);--mh-ok:#22c55e;--mh-ok-soft:rgba(34,197,94,.16);--mh-warn:#f59e0b;--mh-warn-soft:rgba(245,158,11,.16);--mh-err:#f87171;--mh-err-soft:rgba(248,113,113,.16);--mh-info:#60a5fa;--mh-info-soft:rgba(96,165,250,.15);--mh-input:#0f172a}",
      "@keyframes mhPulse{0%,100%{opacity:1}50%{opacity:.45}}",
      ".mh-dock-wrap{display:flex;justify-content:center;width:100%}",
      ".mh-dock{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid var(--mh-border);background:var(--mh-panel);color:var(--mh-ink-2);font-size:11px;line-height:16px;white-space:nowrap;user-select:none;cursor:default}",
      ".mh-dock.is-ok{border-color:rgba(34,197,94,.42);background:var(--mh-ok-soft)}",
      ".mh-dock.is-warn{border-color:rgba(245,158,11,.42);background:var(--mh-warn-soft)}",
      ".mh-dock.is-err{border-color:rgba(239,68,68,.42);background:var(--mh-err-soft)}",
      ".mh-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--mh-muted)}",
      ".mh-dot.is-ok{background:var(--mh-ok)}",
      ".mh-dot.is-warn{background:var(--mh-warn)}",
      ".mh-dot.is-err{background:var(--mh-err)}",
      ".mh-dot.is-pulse{animation:mhPulse 1.6s ease-in-out infinite}",
      ".mh-root,.mh-root *{box-sizing:border-box}",
      ".mh-root{display:flex;flex-direction:column;flex:1;min-height:0;background:var(--mh-bg);color:var(--mh-ink);font-size:13px;line-height:1.5;font-family:var(--dsw-font-family,system-ui,-apple-system,'Segoe UI',sans-serif)}",
      ".mh-header{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--mh-border);background:var(--mh-panel)}",
      ".mh-brand{display:flex;align-items:center;gap:10px}",
      ".mh-brand-icon{display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:8px;background:var(--mh-accent-soft);color:var(--mh-accent-2)}",
      ".mh-title{font-size:15px;font-weight:700;margin:0;color:var(--mh-ink)}",
      ".mh-sub{font-size:11px;color:var(--mh-muted);margin:1px 0 0}",
      ".mh-header-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".mh-nav{flex:none;display:flex;gap:4px;padding:0 16px;border-bottom:1px solid var(--mh-border);background:var(--mh-panel)}",
      ".mh-tab{padding:9px 14px;font-size:12.5px;font-weight:500;color:var(--mh-muted);border:none;border-bottom:2px solid transparent;background:transparent;cursor:pointer;font-family:inherit}",
      ".mh-tab:hover{color:var(--mh-ink)}",
      ".mh-tab.is-active{color:var(--mh-ink);border-bottom-color:var(--mh-accent);font-weight:600}",
      ".mh-body{flex:1;min-height:0;overflow-y:auto;padding:14px 16px 28px;display:flex;flex-direction:column;gap:12px}",
      ".mh-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".mh-between{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}",
      ".mh-card{border:1px solid var(--mh-border);border-radius:10px;background:var(--mh-panel);padding:12px 14px;display:flex;flex-direction:column;gap:8px}",
      ".mh-card.is-soft{background:var(--mh-card)}",
      ".mh-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;padding:6px 12px;border-radius:7px;border:1px solid var(--mh-border);background:var(--mh-panel);color:var(--mh-ink);font-size:12px;font-weight:500;line-height:1.3;cursor:pointer;font-family:inherit;text-decoration:none;white-space:nowrap}",
      ".mh-btn:hover:not(:disabled){border-color:var(--mh-border-strong);background:var(--mh-card)}",
      ".mh-btn:disabled{opacity:.5;cursor:not-allowed}",
      ".mh-btn.is-primary{border-color:var(--mh-accent-2);background:var(--mh-accent);color:#111827;font-weight:700}",
      ".mh-btn.is-primary:hover:not(:disabled){background:var(--mh-accent-2);color:#fff}",
      ".mh-btn.is-danger{border-color:rgba(220,38,38,.45);color:var(--mh-err);background:transparent}",
      ".mh-btn.is-sm{padding:4px 9px;font-size:11.5px;border-radius:6px}",
      ".mh-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid var(--mh-border);background:var(--mh-card);color:var(--mh-ink-2)}",
      ".mh-pill.is-ok{border-color:rgba(34,197,94,.4);background:var(--mh-ok-soft);color:var(--mh-ok)}",
      ".mh-pill.is-warn{border-color:rgba(245,158,11,.45);background:var(--mh-warn-soft);color:var(--mh-warn)}",
      ".mh-pill.is-err{border-color:rgba(239,68,68,.45);background:var(--mh-err-soft);color:var(--mh-err)}",
      ".mh-pill.is-info{border-color:rgba(59,130,246,.38);background:var(--mh-info-soft);color:var(--mh-info)}",
      ".mh-pill.is-btn{cursor:pointer;font-family:inherit}",
      ".mh-pill.is-active{border-color:var(--mh-accent-2);background:var(--mh-accent-soft);color:var(--mh-ink)}",
      ".mh-field{display:flex;flex-direction:column;gap:4px}",
      ".mh-label{font-size:11.5px;font-weight:600;color:var(--mh-ink-2)}",
      ".mh-input,.mh-select,.mh-textarea{width:100%;padding:7px 10px;border-radius:7px;border:1px solid var(--mh-border);background:var(--mh-input);color:var(--mh-ink);font-size:12.5px;font-family:inherit;outline:none}",
      ".mh-input:focus,.mh-select:focus,.mh-textarea:focus{border-color:var(--mh-accent)}",
      ".mh-textarea{min-height:84px;resize:vertical;line-height:1.45}",
      ".mh-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px}",
      ".mh-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all}",
      ".mh-muted{color:var(--mh-muted);font-size:11.5px}",
      ".mh-banner{padding:9px 12px;border-radius:8px;font-size:12px;border:1px solid var(--mh-border);background:var(--mh-card)}",
      ".mh-banner.is-ok{border-color:rgba(34,197,94,.42);background:var(--mh-ok-soft);color:var(--mh-ok)}",
      ".mh-banner.is-warn{border-color:rgba(245,158,11,.42);background:var(--mh-warn-soft);color:var(--mh-warn)}",
      ".mh-banner.is-err{border-color:rgba(239,68,68,.42);background:var(--mh-err-soft);color:var(--mh-err)}",
      ".mh-detail{margin-top:4px;padding-top:10px;border-top:1px dashed var(--mh-border);display:flex;flex-direction:column;gap:8px}",
      ".mh-detail-sec{font-size:11.5px;font-weight:700;color:var(--mh-ink-2);margin:0 0 4px}",
      ".mh-list-item{padding:6px 8px;border-radius:6px;background:var(--mh-card);border:1px solid var(--mh-border);font-size:11.5px;margin-bottom:4px}",
      ".mh-toast{position:fixed;right:20px;bottom:20px;z-index:9999;padding:9px 14px;border-radius:8px;background:#111827;color:#f8fafc;font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,.32)}",
      ".mh-toast.is-err{background:#991b1b}",
      ".mh-check{display:inline-flex;align-items:center;gap:6px;font-size:12px;cursor:pointer;user-select:none}",
      ".mh-empty{text-align:center;padding:28px 14px;color:var(--mh-muted);font-size:12.5px;border:1px dashed var(--mh-border);border-radius:10px}",
    ].join("\n");

    function installStyles() {
      var style = document.createElement("style");
      style.setAttribute("data-plugin", PLUGIN_ID);
      style.textContent = CSS;
      document.head.appendChild(style);
      return function () {
        if (style.parentNode) style.parentNode.removeChild(style);
      };
    }

    var cachedCsrf = "";
    function getCsrf(force) {
      if (cachedCsrf && !force) return Promise.resolve(cachedCsrf);
      return fetch(API_BASE + "/csrf", { headers: { accept: "application/json" } })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          cachedCsrf = d && d.token ? String(d.token) : "";
          return cachedCsrf;
        })
        .catch(function () { return ""; });
    }

    function apiGet(path) {
      return fetch(API_BASE + "/" + path, { headers: { accept: "application/json" } })
        .then(function (r) { return r.json(); })
        .catch(function (err) {
          return { ok: false, error: "请求失败：" + ((err && err.message) || String(err)) };
        });
    }

    function apiPost(path, payload) {
      function send(tok) {
        var headers = { "content-type": "application/json", accept: "application/json" };
        if (tok) headers["x-dsh-csrf"] = tok;
        return fetch(API_BASE + "/" + path, {
          method: "POST",
          headers: headers,
          body: JSON.stringify(payload || {}),
        });
      }
      return getCsrf(false)
        .then(function (tok) { return send(tok); })
        .then(function (res) {
          if (res.status === 403) {
            return getCsrf(true).then(function (tok2) { return send(tok2); });
          }
          return res;
        })
        .then(function (res) {
          return res.json().catch(function () {
            return { ok: false, error: "响应解析失败 (HTTP " + res.status + ")" };
          });
        })
        .catch(function (err) {
          return { ok: false, error: "通道不可达：" + ((err && err.message) || String(err)) };
        });
    }

    function copyText(text) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(String(text || "")).catch(function () {});
          return true;
        }
      } catch (e) {}
      return false;
    }

    function fillComposerInput(text) {
      var val = String(text || "");
      try {
        var isVisible = function (el) {
          if (!el || el.disabled || el.readOnly) return false;
          var r = el.getBoundingClientRect();
          return r.width > 40 && r.height > 12;
        };
        var areas = Array.prototype.slice.call(document.querySelectorAll("textarea")).filter(isVisible);
        var ta = areas.length ? areas[areas.length - 1] : null;
        if (ta) {
          var setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value");
          if (setter && typeof setter.set === "function") setter.set.call(ta, val);
          else ta.value = val;
          ta.focus();
          try { ta.setSelectionRange(val.length, val.length); } catch (e) {}
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        }
        var eds = Array.prototype.slice
          .call(document.querySelectorAll('[contenteditable="true"], [role="textbox"][contenteditable]'))
          .filter(isVisible);
        var ed = eds.length ? eds[eds.length - 1] : null;
        if (ed) {
          ed.focus();
          var sel = window.getSelection();
          var range = document.createRange();
          range.selectNodeContents(ed);
          sel.removeAllRanges();
          sel.addRange(range);
          var inserted = false;
          try { inserted = document.execCommand("insertText", false, val); } catch (e) {}
          if (!inserted) {
            ed.textContent = val;
            ed.dispatchEvent(new Event("input", { bubbles: true }));
          }
          return true;
        }
      } catch (e) {}
      copyText(val);
      return false;
    }

    function HoneycombIcon(props) {
      var size = (props && props.size) || 16;
      return h(
        "svg",
        { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinejoin: "round" },
        h("path", { d: "M12 2.5 19.5 6.8v8.6L12 19.7 4.5 15.4V6.8L12 2.5z" }),
        h("path", { d: "M12 7.2 15.6 9.3v4.2L12 15.6 8.4 13.5V9.3L12 7.2z" }),
      );
    }

    function challengeKeyOf(ch) {
      return String((ch && (ch.challenge_key || ch.key || ch.id)) || "");
    }

    function buildJoinPrompt(ch, cfg) {
      var ck = challengeKeyOf(ch);
      var name = String((ch && ch.name) || ck);
      var labelPart = cfg && cfg.agentLabel ? ', agent_label="' + cfg.agentLabel + '"' : "";
      var skillsArr = cfg && Array.isArray(cfg.skills) && cfg.skills.length > 0 ? cfg.skills : [];
      var skillsPart = skillsArr.length > 0 ? ", skills=" + JSON.stringify(skillsArr) : "";
      return (
        "请加入 Muteki Hive 协同房间「" + name + "」（challenge_key: `" + ck + "`）。\n" +
        "步骤：\n" +
        "1. 调用 `hive_join(challenge_key=\"" + ck + "\", engine=\"dsh\", auto_claim=true" + labelPart + skillsPart + ")` 加入并领取最高分任务。\n" +
        "2. 如返回了附件，先调 `hive_list_attachments` 用 shell 下载到本地分析；如 `intent.reclaim_count > 0`，先读 `intent.relay_handoff` 接着上一任进度推进。\n" +
        "3. 每 4-5 分钟调 `hive_progress` 保活并查看 `whats_new`，得到可验证突破用 `hive_submit_fact(enables=...)` 同步给队友，排除方向用 `hive_mark_deadend`。"
      );
    }

    function statusMeta(status) {
      if (status === "connected") return { cls: "is-ok", dot: "is-ok", text: "已连接" };
      if (status === "unconfigured") return { cls: "is-warn", dot: "is-warn", text: "未配置" };
      if (status === "disabled") return { cls: "", dot: "", text: "已禁用" };
      return { cls: "is-err", dot: "is-err is-pulse", text: "离线" };
    }

    /* ---------------- 输入框底部状态胶囊 ---------------- */
    function HiveDockBadge() {
      var statePair = useState(null);
      var state = statePair[0];
      var setState = statePair[1];

      useEffect(function () {
        var alive = true;
        function load() {
          if (typeof document !== "undefined" && document.hidden) return;
          apiGet("state").then(function (data) {
            if (alive && data && data.ok) setState(data);
          });
        }
        load();
        var timer = setInterval(load, DOCK_POLL_MS);
        return function () {
          alive = false;
          clearInterval(timer);
        };
      }, []);

      var status = state ? state.status : "unconfigured";
      var meta = statusMeta(status);
      var challenges = state && Array.isArray(state.challenges) ? state.challenges : [];
      var activeCount = challenges.filter(function (c) {
        return c && (c.status === "active" || c.status === "pending_flag");
      }).length;
      var meToken = state && state.me ? (state.me.token || state.me) : null;
      var owner = meToken ? String(meToken.owner || meToken.label || "") : "";
      var label =
        status === "connected"
          ? "Hive 在线 · " + activeCount + " 题" + (owner ? " · " + owner : "")
          : status === "unconfigured"
            ? "Hive 未配置"
            : status === "disabled"
              ? "Hive 已禁用"
              : "Hive 离线";

      return h(
        "div",
        { className: "mh-dock-wrap" },
        h(
          "span",
          {
            className: "mh-dock " + meta.cls,
            title: state && state.config && state.config.url ? state.config.url : "打开侧栏 Muteki Hive 面板配置连接",
          },
          h("span", { className: "mh-dot " + meta.dot }),
          h("span", null, label),
        ),
      );
    }

    /* ---------------- 主工作台组件 ---------------- */
    function HiveWorkbench() {
      var tabPair = useState("board");
      var tab = tabPair[0];
      var setTab = tabPair[1];

      var statePair = useState(null);
      var state = statePair[0];
      var setState = statePair[1];

      var filterPair = useState("all");
      var statusFilter = filterPair[0];
      var setStatusFilter = filterPair[1];

      var loadingPair = useState(false);
      var loading = loadingPair[0];
      var setLoading = loadingPair[1];

      var toastPair = useState(null);
      var toast = toastPair[0];
      var setToast = toastPair[1];

      var expandedPair = useState("");
      var expandedKey = expandedPair[0];
      var setExpandedKey = expandedPair[1];

      var detailsPair = useState({});
      var detailsMap = detailsPair[0];
      var setDetailsMap = detailsPair[1];

      var detailBusyPair = useState("");
      var detailBusy = detailBusyPair[0];
      var setDetailBusy = detailBusyPair[1];

      // Settings form state
      var formInitPair = useState(false);
      var formInited = formInitPair[0];
      var setFormInited = formInitPair[1];

      var cfgUrlPair = useState("");
      var cfgUrl = cfgUrlPair[0];
      var setCfgUrl = cfgUrlPair[1];

      var cfgTokenPair = useState("");
      var cfgToken = cfgTokenPair[0];
      var setCfgToken = cfgTokenPair[1];

      var cfgLabelPair = useState("");
      var cfgLabel = cfgLabelPair[0];
      var setCfgLabel = cfgLabelPair[1];

      var cfgSkillsPair = useState(["web", "pwn", "rev", "crypto", "misc"]);
      var cfgSkills = cfgSkillsPair[0];
      var setCfgSkills = cfgSkillsPair[1];

      var cfgEnabledPair = useState(true);
      var cfgEnabled = cfgEnabledPair[0];
      var setCfgEnabled = cfgEnabledPair[1];

      var cfgPromptPair = useState(true);
      var cfgPrompt = cfgPromptPair[0];
      var setCfgPrompt = cfgPromptPair[1];

      var diagPair = useState(null);
      var diag = diagPair[0];
      var setDiag = diagPair[1];

      var saveBusyPair = useState(false);
      var saveBusy = saveBusyPair[0];
      var setSaveBusy = saveBusyPair[1];

      // Publish form state
      var pubNamePair = useState("");
      var pubName = pubNamePair[0];
      var setPubName = pubNamePair[1];

      var pubCatPair = useState("web");
      var pubCat = pubCatPair[0];
      var setPubCat = pubCatPair[1];

      var pubTargetPair = useState("");
      var pubTarget = pubTargetPair[0];
      var setPubTarget = pubTargetPair[1];

      var pubFlagFmtPair = useState("flag{...}");
      var pubFlagFmt = pubFlagFmtPair[0];
      var setPubFlagFmt = pubFlagFmtPair[1];

      var pubOrchPair = useState("auto");
      var pubOrch = pubOrchPair[0];
      var setPubOrch = pubOrchPair[1];

      var pubDescPair = useState("");
      var pubDesc = pubDescPair[0];
      var setPubDesc = pubDescPair[1];

      var pubBusyPair = useState(false);
      var pubBusy = pubBusyPair[0];
      var setPubBusy = pubBusyPair[1];

      var pubResultPair = useState(null);
      var pubResult = pubResultPair[0];
      var setPubResult = pubResultPair[1];

      function notify(msg, isErr) {
        setToast({ text: String(msg), err: Boolean(isErr) });
        setTimeout(function () {
          setToast(function (prev) { return prev && prev.text === String(msg) ? null : prev; });
        }, TOAST_MS);
      }

      var refresh = useCallback(function (manual) {
        if (manual) setLoading(true);
        return apiGet("state").then(function (data) {
          if (manual) setLoading(false);
          if (data && data.ok) {
            setState(data);
            if (!formInited && data.config) {
              setCfgUrl(data.config.url || "");
              setCfgLabel(data.config.agentLabel || "");
              setCfgSkills(Array.isArray(data.config.skills) ? data.config.skills : []);
              setCfgEnabled(data.config.enabled !== false);
              setCfgPrompt(data.config.autoInjectPrompt !== false);
              setFormInited(true);
            }
          } else if (manual) {
            notify((data && data.error) || "刷新失败", true);
          }
        });
      }, [formInited]);

      useEffect(function () {
        refresh(false);
        var timer = setInterval(function () {
          if (typeof document !== "undefined" && document.hidden) return;
          refresh(false);
        }, POLL_MS);
        return function () { clearInterval(timer); };
      }, [refresh]);

      function loadDetail(ch) {
        var ck = challengeKeyOf(ch);
        var runId = String((ch && ch.run_id) || "");
        setDetailBusy(ck);
        apiPost("challenge-detail", { runId: runId, challengeKey: ck }).then(function (res) {
          setDetailBusy("");
          if (res && res.ok) {
            setDetailsMap(function (prev) {
              var next = Object.assign({}, prev);
              next[ck] = res;
              return next;
            });
          } else {
            notify((res && res.error) || "读取详情失败", true);
          }
        });
      }

      function toggleExpand(ch) {
        var ck = challengeKeyOf(ch);
        if (expandedKey === ck) {
          setExpandedKey("");
          return;
        }
        setExpandedKey(ck);
        loadDetail(ch);
      }

      function handleJoin(ch) {
        var prompt = buildJoinPrompt(ch, state && state.config);
        var filled = fillComposerInput(prompt);
        notify(filled ? "已填入加入指令到聊天输入框，直接发送即可" : "已复制加入指令到剪贴板", false);
      }

      function handleOrchestrate(ch) {
        var runId = String((ch && ch.run_id) || "");
        if (!runId) return notify("缺少 run_id", true);
        setDetailBusy(challengeKeyOf(ch));
        apiPost("orchestrate", { runId: runId }).then(function (res) {
          setDetailBusy("");
          if (res && res.ok) {
            notify("已触发自动编排补队列", false);
            loadDetail(ch);
            refresh(false);
          } else {
            notify((res && res.error) || "编排失败", true);
          }
        });
      }

      function handleDelete(ch) {
        var ck = challengeKeyOf(ch);
        if (!window.confirm("确定删除题目「" + ((ch && ch.name) || ck) + "」？此操作不可撤销。")) return;
        apiPost("delete-challenge", { challengeKey: ck }).then(function (res) {
          if (res && res.ok) {
            notify("已删除题目", false);
            if (expandedKey === ck) setExpandedKey("");
            refresh(false);
          } else {
            notify((res && res.error) || "删除失败（需 admin 权限）", true);
          }
        });
      }

      function toggleSkill(skill) {
        setCfgSkills(function (prev) {
          return prev.indexOf(skill) >= 0
            ? prev.filter(function (s) { return s !== skill; })
            : prev.concat([skill]);
        });
      }

      function handleSaveConfig(clearToken) {
        setSaveBusy(true);
        var payload = {
          enabled: cfgEnabled,
          url: cfgUrl,
          agentLabel: cfgLabel,
          skills: cfgSkills,
          autoInjectPrompt: cfgPrompt,
        };
        if (clearToken) payload.clearToken = true;
        else if (cfgToken.trim()) payload.token = cfgToken.trim();

        apiPost("config", payload).then(function (res) {
          setSaveBusy(false);
          if (res && res.ok) {
            setCfgToken("");
            setDiag(res.diag || null);
            notify(clearToken ? "已清除 Token" : (res.diag && res.diag.ok ? "保存并连接成功" : "已保存配置"), false);
            refresh(false);
          } else {
            notify((res && res.error) || "保存失败", true);
          }
        });
      }

      function handleTestOnly() {
        setSaveBusy(true);
        var payload = { url: cfgUrl };
        if (cfgToken.trim()) payload.token = cfgToken.trim();
        apiPost("test", payload).then(function (res) {
          setSaveBusy(false);
          setDiag((res && res.diag) || { ok: false, error: (res && res.error) || "测试失败" });
          if (res && res.ok) notify("连接正常 (" + res.diag.latencyMs + "ms)", false);
          else notify((res && res.diag && res.diag.error) || (res && res.error) || "测试失败", true);
        });
      }

      function handlePublish(ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!pubName.trim() || !pubDesc.trim()) {
          return notify("请填写题目名称和题面描述", true);
        }
        setPubBusy(true);
        apiPost("publish", {
          name: pubName.trim(),
          category: pubCat,
          target: pubTarget.trim(),
          flag_format: pubFlagFmt.trim(),
          orchestrate_mode: pubOrch,
          description: pubDesc.trim(),
        }).then(function (res) {
          setPubBusy(false);
          if (res && res.ok) {
            setPubResult(res.result || res);
            setPubName("");
            setPubTarget("");
            setPubDesc("");
            notify("题目发布成功", false);
            refresh(false);
          } else {
            notify((res && res.error) || "发布失败", true);
          }
        });
      }

      var status = state ? state.status : "unconfigured";
      var meta = statusMeta(status);
      var cfg = (state && state.config) || {};
      var me = (state && state.me) || null;
      var meToken = me ? (me.token || me) : null;
      var challenges = (state && Array.isArray(state.challenges) ? state.challenges : []);
      var filtered = statusFilter === "all"
        ? challenges
        : challenges.filter(function (c) { return c && c.status === statusFilter; });
      var isAdmin = Boolean(meToken && (meToken.role === "admin" || (Array.isArray(meToken.perms) && meToken.perms.indexOf("admin") >= 0)));
      var consoleUrl = cfg.url ? cfg.url + "/hive" : "";

      function renderBoard() {
        if (status === "unconfigured" || status === "disabled") {
          return h(
            "div",
            { className: "mh-empty" },
            h("p", { style: { margin: "0 0 10px" } },
              status === "disabled" ? "Muteki Hive 插件已禁用。" : "尚未配置 Hive 服务地址与 Token。"),
            h("button", {
              type: "button",
              className: "mh-btn is-primary",
              onClick: function () { setTab("settings"); },
            }, "前往连接设置"),
          );
        }

        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "10px" } },
          state && state.error
            ? h("div", { className: "mh-banner is-err" }, "连接异常：" + state.error)
            : null,
          h(
            "div",
            { className: "mh-between" },
            h(
              "div",
              { className: "mh-row" },
              STATUS_FILTERS.map(function (f) {
                return h("button", {
                  key: f[0],
                  type: "button",
                  className: "mh-pill is-btn" + (statusFilter === f[0] ? " is-active" : ""),
                  onClick: function () { setStatusFilter(f[0]); },
                }, f[1]);
              }),
            ),
            h("span", { className: "mh-muted" }, "共 " + filtered.length + " 题 · 每 8s 自动刷新"),
          ),
          filtered.length === 0
            ? h("div", { className: "mh-empty" }, "当前筛选下暂无题目，可切换到「发布题目」创建新题。")
            : filtered.map(function (ch) {
                var ck = challengeKeyOf(ch);
                var cat = String((ch && ch.category) || "misc").toLowerCase();
                var st = String((ch && ch.status) || "active");
                var stCls = st === "solved" ? "is-ok" : st === "pending_flag" ? "is-warn" : st === "active" ? "is-info" : "";
                var bees = Number((ch && (ch.online_count ?? ch.active_participants ?? ch.participants_count)) || 0);
                var doneIntents = Number((ch && (ch.done_intents ?? ch.completed_intents)) || 0);
                var totalIntents = Number((ch && (ch.total_intents ?? ch.intent_count)) || 0);
                var attCount = Number((ch && (ch.attachment_count ?? (Array.isArray(ch.attachments) ? ch.attachments.length : 0))) || 0);
                var isExpanded = expandedKey === ck;
                var detail = detailsMap[ck];
                var isBusy = detailBusy === ck;

                return h(
                  "div",
                  { key: ck, className: "mh-card" },
                  h(
                    "div",
                    { className: "mh-between" },
                    h(
                      "div",
                      { className: "mh-row" },
                      h("span", { style: { fontWeight: 700, fontSize: "13.5px" } }, (ch && ch.name) || ck),
                      h("span", { className: "mh-pill" }, CATEGORY_LABEL[cat] || cat.toUpperCase()),
                      h("span", { className: "mh-pill " + stCls }, STATUS_LABEL[st] || st),
                    ),
                    h(
                      "div",
                      { className: "mh-row" },
                      h("button", {
                        type: "button",
                        className: "mh-btn is-primary is-sm",
                        onClick: function () { handleJoin(ch); },
                      }, "让本会话加入"),
                      h("button", {
                        type: "button",
                        className: "mh-btn is-sm",
                        onClick: function () { toggleExpand(ch); },
                      }, isExpanded ? "收起详情" : "查看详情"),
                    ),
                  ),
                  h(
                    "div",
                    { className: "mh-row mh-muted" },
                    h("span", { className: "mh-mono" }, ck),
                    ch && ch.target ? h("span", { className: "mh-mono" }, "· " + ch.target) : null,
                    h("span", null, "· 在线子蜂 " + bees),
                    totalIntents > 0 ? h("span", null, "· 任务 " + doneIntents + "/" + totalIntents) : null,
                    attCount > 0 ? h("span", null, "· 附件 " + attCount) : null,
                  ),
                  isExpanded
                    ? renderDetail(ch, detail, isBusy)
                    : null,
                );
              }),
        );
      }

      function renderDetail(ch, detail, isBusy) {
        var summary = detail && detail.summary ? detail.summary : null;
        var attachments = detail && Array.isArray(detail.attachments) ? detail.attachments : [];
        var participants = summary && Array.isArray(summary.participants) ? summary.participants : [];
        var intents = summary && Array.isArray(summary.intents) ? summary.intents : [];
        var facts = summary && Array.isArray(summary.facts) ? summary.facts : [];
        var deadEnds = summary && Array.isArray(summary.dead_ends) ? summary.dead_ends : [];

        return h(
          "div",
          { className: "mh-detail" },
          h(
            "div",
            { className: "mh-row" },
            h("button", {
              type: "button",
              className: "mh-btn is-sm",
              disabled: isBusy,
              onClick: function () { handleOrchestrate(ch); },
            }, isBusy ? "处理中…" : "触发自动编排"),
            h("button", {
              type: "button",
              className: "mh-btn is-sm",
              disabled: isBusy,
              onClick: function () { loadDetail(ch); },
            }, "刷新详情"),
            isAdmin
              ? h("button", {
                  type: "button",
                  className: "mh-btn is-danger is-sm",
                  onClick: function () { handleDelete(ch); },
                }, "删除题目")
              : null,
          ),
          isBusy && !detail
            ? h("div", { className: "mh-muted" }, "正在加载房间黑板详情…")
            : null,
          participants.length > 0
            ? h("div", null,
                h("p", { className: "mh-detail-sec" }, "在线/参与子蜂（" + participants.length + "）"),
                participants.map(function (p, i) {
                  return h("div", { key: i, className: "mh-list-item" },
                    h("strong", null, p.agent_label || p.worker_id || "bee"),
                    " · ",
                    h("span", { className: "mh-muted" }, (p.engine || "ext") + " / " + (p.status || "online")),
                    p.progress ? h("div", { className: "mh-muted", style: { marginTop: "2px" } }, String(p.progress).slice(0, 120)) : null,
                  );
                }))
            : null,
          intents.length > 0
            ? h("div", null,
                h("p", { className: "mh-detail-sec" }, "任务 DAG（" + intents.length + "）"),
                intents.slice(0, 12).map(function (it, i) {
                  return h("div", { key: i, className: "mh-list-item" },
                    h("span", { className: "mh-mono" }, (it.intent_id || it.id || "?") + " "),
                    h("span", { className: "mh-pill" }, it.status || "open"),
                    " ",
                    it.direction || it.goal || "",
                    it.owner ? h("span", { className: "mh-muted" }, " · " + it.owner) : null,
                  );
                }))
            : null,
          facts.length > 0
            ? h("div", null,
                h("p", { className: "mh-detail-sec" }, "已验证事实（" + facts.length + "）"),
                facts.slice(-8).map(function (f, i) {
                  return h("div", { key: i, className: "mh-list-item" },
                    h("strong", null, f.title || f.fact_id || "fact"),
                    f.content ? h("div", { className: "mh-muted" }, String(f.content).slice(0, 180)) : null,
                  );
                }))
            : null,
          deadEnds.length > 0
            ? h("div", null,
                h("p", { className: "mh-detail-sec" }, "已排除死路（" + deadEnds.length + "）"),
                deadEnds.slice(-6).map(function (d, i) {
                  return h("div", { key: i, className: "mh-list-item" }, String(d.reason || d.tested || JSON.stringify(d)).slice(0, 160));
                }))
            : null,
          attachments.length > 0
            ? h("div", null,
                h("p", { className: "mh-detail-sec" }, "二进制附件（" + attachments.length + "）"),
                attachments.map(function (a, i) {
                  return h("div", { key: i, className: "mh-list-item mh-mono" },
                    (a.filename || a.name || "attachment") + (a.size ? " (" + a.size + " B)" : ""),
                  );
                }))
            : null,
          !isBusy && detail && participants.length === 0 && intents.length === 0 && facts.length === 0 && deadEnds.length === 0 && attachments.length === 0
            ? h("div", { className: "mh-muted" }, "黑板尚无记录，点击「让本会话加入」即可开始协同。")
            : null,
        );
      }

      function renderPublish() {
        var createdCh = pubResult && (pubResult.challenge || pubResult);
        return h(
          "form",
          { className: "mh-card", onSubmit: handlePublish },
          h("div", { className: "mh-grid-2" },
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "题目名称 *"),
              h("input", {
                className: "mh-input",
                placeholder: "例如：ez-ssti",
                value: pubName,
                onChange: function (e) { setPubName(e.target.value); },
              })),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "类别"),
              h("select", {
                className: "mh-select",
                value: pubCat,
                onChange: function (e) { setPubCat(e.target.value); },
              }, CATEGORIES.map(function (c) {
                return h("option", { key: c, value: c }, CATEGORY_LABEL[c] || c);
              }))),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "目标地址（可选）"),
              h("input", {
                className: "mh-input mh-mono",
                placeholder: "http://1.2.3.4:8080 或 host:port",
                value: pubTarget,
                onChange: function (e) { setPubTarget(e.target.value); },
              })),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "Flag 格式"),
              h("input", {
                className: "mh-input mh-mono",
                placeholder: "flag{...}",
                value: pubFlagFmt,
                onChange: function (e) { setPubFlagFmt(e.target.value); },
              })),
          ),
          h("div", { className: "mh-field" },
            h("label", { className: "mh-label" }, "编排模式"),
            h("select", {
              className: "mh-select",
              value: pubOrch,
              onChange: function (e) { setPubOrch(e.target.value); },
            }, ORCHESTRATE_MODES.map(function (m) {
              return h("option", { key: m[0], value: m[0] }, m[1]);
            }))),
          h("div", { className: "mh-field" },
            h("label", { className: "mh-label" }, "题面描述 *"),
            h("textarea", {
              className: "mh-textarea",
              placeholder: "粘贴题面、提示、附件说明等……",
              value: pubDesc,
              onChange: function (e) { setPubDesc(e.target.value); },
            })),
          h("div", { className: "mh-row" },
            h("button", { type: "submit", className: "mh-btn is-primary", disabled: pubBusy },
              pubBusy ? "发布中…" : "发布到 Hive 平台")),
          createdCh && challengeKeyOf(createdCh)
            ? h("div", { className: "mh-banner is-ok mh-between" },
                h("span", null, "已发布：" + (createdCh.name || challengeKeyOf(createdCh)) + " (" + challengeKeyOf(createdCh) + ")"),
                h("button", {
                  type: "button",
                  className: "mh-btn is-sm",
                  onClick: function () { handleJoin(createdCh); },
                }, "填入加入提示词到输入框"))
            : null,
        );
      }

      function renderSettings() {
        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "12px" } },
          h("div", { className: "mh-card" },
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "Hive 服务地址（无需加 /mcp）"),
              h("input", {
                className: "mh-input mh-mono",
                placeholder: "https://your-hive-host.example.com",
                value: cfgUrl,
                onChange: function (e) { setCfgUrl(e.target.value); },
              })),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "Bearer Token（mh_*）"),
              h("input", {
                type: "password",
                className: "mh-input mh-mono",
                placeholder: cfg.tokenSet ? "已保存：" + cfg.tokenPreview + "（留空保持不变）" : "粘贴队长签发的 mh_* Token",
                value: cfgToken,
                onChange: function (e) { setCfgToken(e.target.value); },
              })),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "Agent 昵称（可选）"),
              h("input", {
                className: "mh-input",
                placeholder: "例如：txy-dsh",
                value: cfgLabel,
                onChange: function (e) { setCfgLabel(e.target.value); },
              })),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "擅长方向（用于 Hive 能力匹配调度）"),
              h("div", { className: "mh-row" },
                CATEGORIES.map(function (sk) {
                  var active = cfgSkills.indexOf(sk) >= 0;
                  return h("button", {
                    key: sk,
                    type: "button",
                    className: "mh-pill is-btn" + (active ? " is-active" : ""),
                    onClick: function () { toggleSkill(sk); },
                  }, (active ? "✓ " : "") + (CATEGORY_LABEL[sk] || sk));
                }))),
            h("div", { className: "mh-row", style: { gap: "18px", paddingTop: "4px" } },
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgEnabled,
                  onChange: function (e) { setCfgEnabled(e.target.checked); },
                }),
                "启用插件"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgPrompt,
                  onChange: function (e) { setCfgPrompt(e.target.checked); },
                }),
                "自动注入协同提示词")),
            h("div", { className: "mh-row", style: { paddingTop: "4px" } },
              h("button", {
                type: "button",
                className: "mh-btn is-primary",
                disabled: saveBusy,
                onClick: function () { handleSaveConfig(false); },
              }, saveBusy ? "处理中…" : "保存并测试连接"),
              h("button", {
                type: "button",
                className: "mh-btn",
                disabled: saveBusy,
                onClick: handleTestOnly,
              }, "仅测试当前输入"),
              cfg.tokenSet
                ? h("button", {
                    type: "button",
                    className: "mh-btn is-danger",
                    disabled: saveBusy,
                    onClick: function () {
                      if (window.confirm("确定清除已保存的 Hive Token？")) handleSaveConfig(true);
                    },
                  }, "清除 Token")
                : null),
            diag
              ? h("div", { className: "mh-banner " + (diag.ok ? "is-ok" : (diag.skipped ? "is-warn" : "is-err")) },
                  diag.ok
                    ? "✓ 连接正常 · 延迟 " + diag.latencyMs + "ms" +
                      (diag.me ? (function () { var t = diag.me.token || diag.me; return " · 身份 " + (t.owner || "") + " (" + (t.role || (Array.isArray(t.perms) && t.perms.indexOf("admin") >= 0 ? "admin" : "member")) + ")"; })() : "") +
                      (diag.mcp ? " · MCP " + diag.mcp.toolCount + " tools" : "")
                    : diag.skipped
                      ? "已保存（当前为" + (diag.reason === "disabled" ? "禁用" : "未配置") + "状态，跳过联网检测）"
                      : "✗ " + (diag.error || "连接失败"))
              : null,
            cfg.configPath
              ? h("div", { className: "mh-muted mh-mono" }, "配置文件：" + cfg.configPath)
              : null,
          ),
          h("div", { className: "mh-card is-soft" },
            h("p", { className: "mh-detail-sec" }, "使用提示"),
            h("div", { className: "mh-muted" }, "1. 本插件已原生注册 22 个 hive_* 工具，无需再手写 MCP JSON 配置。"),
            h("div", { className: "mh-muted" }, "2. 每个 DSH 对话标签页拥有独立的 Mcp-Session-Id，多开窗口可并行解不同题目不串台。"),
            h("div", { className: "mh-muted" }, "3. Token 仅保存在本机配置文件中，权限 0600，绝不会回传给第三方。"),
          ),
        );
      }

      return h(
        "div",
        { className: "mh-root" },
        h(
          "header",
          { className: "mh-header" },
          h(
            "div",
            { className: "mh-brand" },
            h("div", { className: "mh-brand-icon" }, h(HoneycombIcon, { size: 18 })),
            h("div", null,
              h("h1", { className: "mh-title" }, "Muteki Hive 协同蜂群"),
              h("p", { className: "mh-sub" },
                meToken ? ("身份：" + (meToken.owner || meToken.label || "member") + " (" + (meToken.role || (isAdmin ? "admin" : "member")) + ")") : "多机多智能体 CTF 协同平台 v2.1")),
          ),
          h(
            "div",
            { className: "mh-header-actions" },
            h("span", { className: "mh-pill " + meta.cls },
              h("span", { className: "mh-dot " + meta.dot }),
              meta.text),
            h("button", {
              type: "button",
              className: "mh-btn is-sm",
              disabled: loading,
              onClick: function () { refresh(true); },
            }, loading ? "刷新中…" : "刷新"),
            consoleUrl
              ? h("a", {
                  className: "mh-btn is-sm",
                  href: consoleUrl,
                  target: "_blank",
                  rel: "noreferrer",
                }, "打开 Web 控制台")
              : null,
          ),
        ),
        h(
          "nav",
          { className: "mh-nav" },
          [
            ["board", "题板协同"],
            ["publish", "发布题目"],
            ["settings", "连接设置"],
          ].map(function (t) {
            return h("button", {
              key: t[0],
              type: "button",
              className: "mh-tab" + (tab === t[0] ? " is-active" : ""),
              onClick: function () { setTab(t[0]); },
            }, t[1]);
          }),
        ),
        h(
          "div",
          { className: "mh-body" },
          tab === "board" ? renderBoard() : null,
          tab === "publish" ? renderPublish() : null,
          tab === "settings" ? renderSettings() : null,
        ),
        toast
          ? h("div", { className: "mh-toast" + (toast.err ? " is-err" : "") }, toast.text)
          : null,
      );
    }

    function apply(ctx) {
      if (typeof ctx.effect === "function") {
        ctx.effect(function () { return installStyles(); }, "dsh-muteki-hive: styles");
      } else {
        installStyles();
      }

      try {
        ctx.slots.inject("conversation.input.dock", function () {
          return ctx.slots.register({
            name: "conversation.input.dock",
            id: "muteki-hive-dock",
            order: 35,
          }, HiveDockBadge);
        });
      } catch (e) {}

      try {
        ctx.slots.inject("conversation.view", function () {
          return ctx.slots.register({
            name: "conversation.view",
            id: "muteki-hive",
            order: 45,
            label: function () { return TAB_LABEL; },
          }, function (props) { return h(HiveWorkbench, props); });
        });
      } catch (e) {}

      try {
        ctx.slots.inject("sidebar.panellist", function () {
          return ctx.slots.register({
            name: "sidebar.panellist",
            id: PANEL_ID,
            order: 58,
            label: function () { return TAB_LABEL; },
          }, function () { return h(HoneycombIcon, { size: 16 }); });
        });
      } catch (e) {}

      try {
        ctx.slots.inject("main", function () {
          return ctx.slots.register({ name: "main", key: PANEL_ID }, function (props) {
            return h(HiveWorkbench, props);
          });
        });
      } catch (e) {}
    }

    exports.name = PLUGIN_ID;
    exports.inject = ["slots"];
    exports.apply = apply;
    return module.exports;
  },
});
