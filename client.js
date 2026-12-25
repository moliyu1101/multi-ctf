/* Muteki Hive 协同蜂群 (dsh-muteki-hive) Web / Desktop Client
 *
 * 四个原生界面入口：
 *  1. conversation.session.header.actions — 对话页顶部 Hive 状态按钮 + 右侧滑出协同抽屉（Portal 到 body）
 *  2. conversation.input.dock             — 输入框底部可点击实时状态胶囊（点开同会话抽屉）
 *  3. conversation.view                   — 会话内「Muteki Hive」完整标签页工作台
 *  4. sidebar.panellist + main            — 侧栏蜂巢图标全局工作台
 *
 * 一键自动加入：点击「让本会话加入」直接调用宿主 /muteki-hive/join：
 * 绑定当前会话 Mcp-Session-Id → 调 hive_join(auto_claim=true) → 通过 sessionController.prompt 自动开工！
 */
window.__ModuleLoader__.load({
  id: "dsh-muteki-hive",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var React = require("react");
    var ReactDOM = null;
    try { ReactDOM = require("react-dom"); } catch (e) {}
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useCallback = React.useCallback;

    var PLUGIN_ID = "dsh-muteki-hive";
    var PANEL_ID = "muteki-hive-panel";
    var TAB_LABEL = "Muteki Hive";
    var API_BASE = "/muteki-hive";
    var DRAWER_EVENT = "dsh-muteki-hive:toggle-drawer";
    var BINDING_EVENT = "dsh-muteki-hive:binding-changed";
    var POLL_MS = 8000;
    var CHIP_POLL_MS = 10000;
    var TOAST_MS = 3500;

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
      ".mh-chip,.mh-dock{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;border:1px solid var(--mh-border);background:var(--mh-panel);color:var(--mh-ink-2);font-size:11.5px;line-height:18px;white-space:nowrap;user-select:none;cursor:pointer;font-family:inherit;transition:background .15s,border-color .15s}",
      ".mh-chip:hover,.mh-dock:hover{border-color:var(--mh-border-strong);background:var(--mh-card)}",
      ".mh-chip.is-ok,.mh-dock.is-ok{border-color:rgba(34,197,94,.45);background:var(--mh-ok-soft);color:var(--mh-ok)}",
      ".mh-chip.is-warn,.mh-dock.is-warn{border-color:rgba(245,158,11,.45);background:var(--mh-warn-soft);color:var(--mh-warn)}",
      ".mh-chip.is-err,.mh-dock.is-err{border-color:rgba(239,68,68,.45);background:var(--mh-err-soft);color:var(--mh-err)}",
      ".mh-chip.is-info,.mh-dock.is-info{border-color:rgba(59,130,246,.42);background:var(--mh-info-soft);color:var(--mh-info)}",
      ".mh-dock{font-size:11px;line-height:16px}",
      ".mh-dot{width:7px;height:7px;border-radius:50%;flex:none;background:var(--mh-muted)}",
      ".mh-dot.is-ok{background:var(--mh-ok)}",
      ".mh-dot.is-warn{background:var(--mh-warn)}",
      ".mh-dot.is-err{background:var(--mh-err)}",
      ".mh-dot.is-info{background:var(--mh-info)}",
      ".mh-dot.is-pulse{animation:mhPulse 1.6s ease-in-out infinite}",
      ".mh-backdrop{position:fixed;inset:0;z-index:9900;background:rgba(2,6,23,.45);backdrop-filter:blur(2px);display:flex;justify-content:flex-end}",
      ".mh-drawer{width:min(460px,96vw);height:100vh;display:flex;flex-direction:column;background:var(--mh-bg);border-left:1px solid var(--mh-border-strong);box-shadow:-16px 0 42px rgba(0,0,0,.38)}",
      ".mh-drawer-bar{flex:none;display:flex;align-items:center;justify-content:space-between;padding:8px 14px;border-bottom:1px solid var(--mh-border);background:var(--mh-panel);font-size:12px;color:var(--mh-muted)}",
      ".mh-root,.mh-root *{box-sizing:border-box}",
      ".mh-root{display:flex;flex-direction:column;flex:1;min-height:0;background:var(--mh-bg);color:var(--mh-ink);font-size:13px;line-height:1.5;font-family:var(--dsw-font-family,system-ui,-apple-system,'Segoe UI',sans-serif)}",
      ".mh-header{flex:none;display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--mh-border);background:var(--mh-panel)}",
      ".mh-brand{display:flex;align-items:center;gap:10px}",
      ".mh-brand-icon{display:flex;align-items:center;justify-content:center;width:30px;height:30px;border-radius:8px;background:var(--mh-accent-soft);color:var(--mh-accent-2)}",
      ".mh-title{font-size:15px;font-weight:700;margin:0;color:var(--mh-ink)}",
      ".mh-sub{font-size:11px;color:var(--mh-muted);margin:1px 0 0}",
      ".mh-header-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".mh-session-strip{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:8px 16px;border-bottom:1px solid var(--mh-border);background:var(--mh-card);font-size:12px}",
      ".mh-session-strip.is-joined{background:var(--mh-ok-soft);border-bottom-color:rgba(34,197,94,.35)}",
      ".mh-nav{flex:none;display:flex;gap:4px;padding:0 16px;border-bottom:1px solid var(--mh-border);background:var(--mh-panel)}",
      ".mh-tab{padding:9px 14px;font-size:12.5px;font-weight:500;color:var(--mh-muted);border:none;border-bottom:2px solid transparent;background:transparent;cursor:pointer;font-family:inherit}",
      ".mh-tab:hover{color:var(--mh-ink)}",
      ".mh-tab.is-active{color:var(--mh-ink);border-bottom-color:var(--mh-accent);font-weight:600}",
      ".mh-body{flex:1;min-height:0;overflow-y:auto;padding:14px 16px 28px;display:flex;flex-direction:column;gap:12px}",
      ".mh-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
      ".mh-between{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}",
      ".mh-card{border:1px solid var(--mh-border);border-radius:10px;background:var(--mh-panel);padding:12px 14px;display:flex;flex-direction:column;gap:8px}",
      ".mh-card.is-soft{background:var(--mh-card)}",
      ".mh-card.is-current{border-color:rgba(34,197,94,.55);box-shadow:0 0 0 1px rgba(34,197,94,.2)}",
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
      ".mh-grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}",
      ".mh-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;word-break:break-all}",
      ".mh-muted{color:var(--mh-muted);font-size:11.5px}",
      ".mh-banner{padding:9px 12px;border-radius:8px;font-size:12px;border:1px solid var(--mh-border);background:var(--mh-card)}",
      ".mh-banner.is-ok{border-color:rgba(34,197,94,.42);background:var(--mh-ok-soft);color:var(--mh-ok)}",
      ".mh-banner.is-warn{border-color:rgba(245,158,11,.42);background:var(--mh-warn-soft);color:var(--mh-warn)}",
      ".mh-banner.is-err{border-color:rgba(239,68,68,.42);background:var(--mh-err-soft);color:var(--mh-err)}",
      ".mh-detail{margin-top:4px;padding-top:10px;border-top:1px dashed var(--mh-border);display:flex;flex-direction:column;gap:8px}",
      ".mh-detail-sec{font-size:11.5px;font-weight:700;color:var(--mh-ink-2);margin:0 0 4px}",
      ".mh-list-item{padding:6px 8px;border-radius:6px;background:var(--mh-card);border:1px solid var(--mh-border);font-size:11.5px;margin-bottom:4px}",
      ".mh-toast{position:fixed;right:20px;bottom:20px;z-index:9999;padding:9px 14px;border-radius:8px;background:#111827;color:#f8fafc;font-size:12px;box-shadow:0 8px 24px rgba(0,0,0,.38)}",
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

    function renderPortal(node) {
      if (ReactDOM && typeof ReactDOM.createPortal === "function" && typeof document !== "undefined" && document.body) {
        return ReactDOM.createPortal(node, document.body);
      }
      return node;
    }

    function resolveSessionId(props) {
      if (props) {
        if (typeof props.sessionId === "string" && props.sessionId.trim()) return props.sessionId.trim();
        if (typeof props.conversationId === "string" && props.conversationId.trim()) return props.conversationId.trim();
        if (props.session && typeof props.session.id === "string" && props.session.id.trim()) return props.session.id.trim();
      }
      return "";
    }

    function shortSession(id) {
      var s = String(id || "");
      if (s.length <= 16) return s;
      return s.slice(0, 6) + "…" + s.slice(-6);
    }

    function emitBindingChanged() {
      try {
        window.dispatchEvent(new CustomEvent(BINDING_EVENT));
      } catch (e) {}
    }

    function emitToggleDrawer(sessionId, tab) {
      try {
        window.dispatchEvent(new CustomEvent(DRAWER_EVENT, { detail: { sessionId: sessionId || "", tab: tab || "" } }));
      } catch (e) {}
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

    function statusMeta(status) {
      if (status === "connected") return { cls: "is-ok", dot: "is-ok", text: "已连接" };
      if (status === "unconfigured") return { cls: "is-warn", dot: "is-warn", text: "未配置" };
      if (status === "disabled") return { cls: "", dot: "", text: "已禁用" };
      return { cls: "is-err", dot: "is-err is-pulse", text: "离线" };
    }

    function stateQueryPath(sessionId) {
      return sessionId ? "state?sessionId=" + encodeURIComponent(sessionId) : "state";
    }

    function useHiveSummary(sessionId) {
      var pair = useState(null);
      var state = pair[0];
      var setState = pair[1];

      useEffect(function () {
        var alive = true;
        function load() {
          if (typeof document !== "undefined" && document.hidden) return;
          apiGet(stateQueryPath(sessionId)).then(function (data) {
            if (alive && data && data.ok) setState(data);
          });
        }
        load();
        var timer = setInterval(load, CHIP_POLL_MS);
        window.addEventListener(BINDING_EVENT, load);
        return function () {
          alive = false;
          clearInterval(timer);
          window.removeEventListener(BINDING_EVENT, load);
        };
      }, [sessionId]);

      return state;
    }

    /* ---------------- 主工作台组件 ---------------- */
    function HiveWorkbench(props) {
      var propSessionId = resolveSessionId(props);
      var inputActions = props && props.inputActions ? props.inputActions : null;
      var inDrawer = Boolean(props && props.inDrawer);
      var onRequestClose = props && typeof props.onClose === "function" ? props.onClose : null;
      var initialTab = (props && props.initialTab) || "board";

      var tabPair = useState(initialTab);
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

      var joiningPair = useState("");
      var joiningKey = joiningPair[0];
      var setJoiningKey = joiningPair[1];

      var leavingPair = useState(false);
      var leaving = leavingPair[0];
      var setLeaving = leavingPair[1];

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

      var cfgAutoStopPair = useState(true);
      var cfgAutoStop = cfgAutoStopPair[0];
      var setCfgAutoStop = cfgAutoStopPair[1];

      var cfgCandNotifyPair = useState(true);
      var cfgCandNotify = cfgCandNotifyPair[0];
      var setCfgCandNotify = cfgCandNotifyPair[1];

      var cfgAutoUploadPair = useState(true);
      var cfgAutoUpload = cfgAutoUploadPair[0];
      var setCfgAutoUpload = cfgAutoUploadPair[1];

      var cfgAutoLocalPair = useState(true);
      var cfgAutoLocal = cfgAutoLocalPair[0];
      var setCfgAutoLocal = cfgAutoLocalPair[1];

      var cfgAutoTeamPair = useState(true);
      var cfgAutoTeam = cfgAutoTeamPair[0];
      var setCfgAutoTeam = cfgAutoTeamPair[1];

      // CCB backup settings state
      var cbEnabledPair = useState(false);
      var cbEnabled = cbEnabledPair[0];
      var setCbEnabled = cbEnabledPair[1];

      var cbAutoSyncPair = useState(true);
      var cbAutoSync = cbAutoSyncPair[0];
      var setCbAutoSync = cbAutoSyncPair[1];

      var cbUrlPair = useState("");
      var cbUrl = cbUrlPair[0];
      var setCbUrl = cbUrlPair[1];

      var cbUserPair = useState("");
      var cbUser = cbUserPair[0];
      var setCbUser = cbUserPair[1];

      var cbPassPair = useState("");
      var cbPass = cbPassPair[0];
      var setCbPass = cbPassPair[1];

      var cbDiagPair = useState(null);
      var cbDiag = cbDiagPair[0];
      var setCbDiag = cbDiagPair[1];

      // Auto-Pilot unattended mode settings state
      var apEnabledPair = useState(false);
      var apEnabled = apEnabledPair[0];
      var setApEnabled = apEnabledPair[1];

      var apMaxConcPair = useState(2);
      var apMaxConc = apMaxConcPair[0];
      var setApMaxConc = apMaxConcPair[1];

      var apMaxBeesPair = useState(0);
      var apMaxBees = apMaxBeesPair[0];
      var setApMaxBees = apMaxBeesPair[1];

      var apStrategyPair = useState("least_bees");
      var apStrategy = apStrategyPair[0];
      var setApStrategy = apStrategyPair[1];

      var apPollPair = useState(12);
      var apPoll = apPollPair[0];
      var setApPoll = apPollPair[1];

      var apSkipCandPair = useState(true);
      var apSkipCand = apSkipCandPair[0];
      var setApSkipCand = apSkipCandPair[1];

      var apCatsPair = useState([]);
      var apCats = apCatsPair[0];
      var setApCats = apCatsPair[1];

      var apQueueOpenPair = useState(false);
      var apQueueOpen = apQueueOpenPair[0];
      var setApQueueOpen = apQueueOpenPair[1];

      var apBusyPair = useState(false);
      var apBusy = apBusyPair[0];
      var setApBusy = apBusyPair[1];

      // Complete reasoning log export modal state
      var expOpenPair = useState(false);
      var expOpen = expOpenPair[0];
      var setExpOpen = expOpenPair[1];

      var expChPair = useState(null);
      var expChallenge = expChPair[0];
      var setExpChallenge = expChPair[1];

      var expSidPair = useState("");
      var expSessionId = expSidPair[0];
      var setExpSessionId = expSidPair[1];

      var expSessListPair = useState([]);
      var expSessions = expSessListPair[0];
      var setExpSessions = expSessListPair[1];

      var expIncSubPair = useState(true);
      var expIncSub = expIncSubPair[0];
      var setExpIncSub = expIncSubPair[1];

      var expIncSysPair = useState(true);
      var expIncSys = expIncSysPair[0];
      var setExpIncSys = expIncSysPair[1];

      var expBusyPair = useState(false);
      var expBusy = expBusyPair[0];
      var setExpBusy = expBusyPair[1];

      var expResultPair = useState(null);
      var expResult = expResultPair[0];
      var setExpResult = expResultPair[1];

      var startingPair = useState("");
      var startingKey = startingPair[0];
      var setStartingKey = startingPair[1];

      var attBusyPair = useState("");
      var attBusyKey = attBusyPair[0];
      var setAttBusyKey = attBusyPair[1];

      var backupBusyPair = useState("");
      var backupBusyKey = backupBusyPair[0];
      var setBackupBusyKey = backupBusyPair[1];

      var pubFilesPair = useState([]);
      var pubFiles = pubFilesPair[0];
      var setPubFiles = pubFilesPair[1];

      var dirTargetPair = useState("");
      var dirTarget = dirTargetPair[0];
      var setDirTarget = dirTargetPair[1];

      var dirActionPair = useState("message");
      var dirAction = dirActionPair[0];
      var setDirAction = dirActionPair[1];

      var dirMsgPair = useState("");
      var dirMsg = dirMsgPair[0];
      var setDirMsg = dirMsgPair[1];

      var dirBusyPair = useState(false);
      var dirBusy = dirBusyPair[0];
      var setDirBusy = dirBusyPair[1];

      var seenNotifRef = React.useRef("");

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
        return apiGet(stateQueryPath(propSessionId)).then(function (data) {
          if (manual) setLoading(false);
          if (data && data.ok) {
            setState(data);
            if (!formInited && data.config) {
              setCfgUrl(data.config.url || "");
              setCfgLabel(data.config.agentLabel || "");
              setCfgSkills(Array.isArray(data.config.skills) ? data.config.skills : []);
              setCfgEnabled(data.config.enabled !== false);
              setCfgPrompt(data.config.autoInjectPrompt !== false);
              setCfgAutoStop(data.config.autoStopOnSolved !== false);
              setCfgCandNotify(data.config.notifyOnCandidateFlag !== false);
              setCfgAutoUpload(data.config.autoUploadTranscript !== false);
              setCfgAutoLocal(data.config.autoSaveLocalBundleOnSolved !== false);
              setCfgAutoTeam(data.config.autoEnableAgentTeam !== false);
              if (data.config.backup) {
                setCbEnabled(Boolean(data.config.backup.enabled));
                setCbAutoSync(data.config.backup.autoSync !== false);
                setCbUrl(data.config.backup.url || "");
                setCbUser(data.config.backup.username || "");
              }
              if (data.config.autopilot) {
                setApEnabled(Boolean(data.config.autopilot.enabled));
                setApMaxConc(Number(data.config.autopilot.maxConcurrent || 2));
                setApMaxBees(Number(data.config.autopilot.maxBeesPerChallenge || 0));
                setApStrategy(data.config.autopilot.priorityStrategy || "least_bees");
                setApPoll(Number(data.config.autopilot.pollIntervalSec || 12));
                setApSkipCand(data.config.autopilot.skipPendingFlag !== false);
                setApCats(Array.isArray(data.config.autopilot.categories) ? data.config.autopilot.categories : []);
              }
              setFormInited(true);
            }
            if (Array.isArray(data.notifications) && data.notifications.length > 0) {
              var latest = data.notifications[0];
              if (latest && latest.id && latest.id !== seenNotifRef.current) {
                var wasInit = Boolean(seenNotifRef.current);
                seenNotifRef.current = latest.id;
                if (wasInit) notify(latest.title + "：" + latest.message, latest.kind === "flag_rejected");
              }
            }
          } else if (manual) {
            notify((data && data.error) || "刷新失败", true);
          }
        });
      }, [formInited, propSessionId]);

      useEffect(function () {
        refresh(false);
        var timer = setInterval(function () {
          if (typeof document !== "undefined" && document.hidden) return;
          refresh(false);
        }, POLL_MS);
        return function () { clearInterval(timer); };
      }, [refresh]);

      var effectiveSessionId = propSessionId || (state && state.sessionId) || "";
      var binding = state && state.binding ? state.binding : null;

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

      function handleJoin(ch, autoStart) {
        var ck = challengeKeyOf(ch);
        var name = String((ch && ch.name) || ck);
        if (!ck) return notify("缺少 challenge_key", true);
        setJoiningKey(ck);
        apiPost("join", {
          sessionId: effectiveSessionId,
          challengeKey: ck,
          challengeName: name,
          autoClaim: true,
          autoStart: autoStart !== false,
        }).then(function (res) {
          setJoiningKey("");
          if (!res || !res.ok) {
            return notify((res && res.error) || "自动加入失败", true);
          }
          emitBindingChanged();
          if (autoStart !== false) {
            if (res.dispatched) {
              notify("已自动加入「" + name + "」并启动解题", false);
              if (inDrawer && onRequestClose) {
                setTimeout(onRequestClose, 600);
              }
            } else if (inputActions && typeof inputActions.setDraft === "function" && typeof inputActions.submit === "function") {
              inputActions.setDraft(res.kickoffText || "");
              inputActions.submit();
              notify("已加入「" + name + "」并通过会话输入自动开工", false);
              if (inDrawer && onRequestClose) {
                setTimeout(onRequestClose, 600);
              }
            } else {
              notify("已加入房间「" + name + "」（" + (res.dispatchError || "请在对话中发消息开始") + "）", false);
            }
          } else {
            notify("本会话已绑定到「" + name + "」并认领任务", false);
          }
          refresh(false);
        });
      }

      function handleLeave() {
        setLeaving(true);
        apiPost("leave", {
          sessionId: effectiveSessionId,
          handoff: "用户从 DSH 会话界面手动离开房间",
        }).then(function (res) {
          setLeaving(false);
          if (res && res.ok) {
            emitBindingChanged();
            notify("已离开房间并释放任务租约", false);
            refresh(false);
          } else {
            notify((res && res.error) || "离开失败", true);
          }
        });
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
            emitBindingChanged();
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

      function handleStartNewSession(ch) {
        var ck = challengeKeyOf(ch);
        var name = String((ch && ch.name) || ck);
        if (!ck) return notify("缺少 challenge_key", true);
        setStartingKey(ck);
        apiPost("start-session", {
          challengeKey: ck,
          challengeName: name,
          autoClaim: true,
        }).then(function (res) {
          setStartingKey("");
          if (!res || !res.ok) {
            return notify((res && res.error) || "新建会话开解失败", true);
          }
          emitBindingChanged();
          var fileCount = res.downloaded && Array.isArray(res.downloaded.files) ? res.downloaded.files.length : 0;
          var extra = fileCount > 0 ? "（已自动拉取 " + fileCount + " 个附件）" : "";
          var teamTag = res.agentTeamEnabled ? " · 已开启智能体团队" : "";
          notify("已新建会话开解「" + name + "」" + extra + teamTag, false);
          if (inDrawer && onRequestClose) onRequestClose();
          if (res.sessionId && openSessionInHost(res.sessionId)) {
            return;
          }
          refresh(false);
        });
      }

      function handlePullAttachments(ch) {
        var ck = challengeKeyOf(ch);
        setAttBusyKey(ck);
        apiPost("pull-attachments", {
          challengeKey: ck,
          challengeName: (ch && ch.name) || ck,
          sessionId: effectiveSessionId,
        }).then(function (res) {
          setAttBusyKey("");
          if (res && res.ok) {
            var n = Array.isArray(res.files) ? res.files.length : 0;
            notify(n > 0 ? "已拉取 " + n + " 个附件到：" + res.dir : "本题暂无题目附件", false);
          } else {
            notify((res && res.error) || "拉取附件失败", true);
          }
        });
      }

      function handleUploadAttachmentFile(ch, fileList) {
        var ck = challengeKeyOf(ch);
        var files = Array.prototype.slice.call(fileList || []);
        if (!ck || files.length === 0) return;
        setAttBusyKey(ck);
        var idx = 0;
        var okCount = 0;
        function next() {
          if (idx >= files.length) {
            setAttBusyKey("");
            notify("已上传 " + okCount + "/" + files.length + " 个附件", okCount === files.length ? false : true);
            loadDetail(ch);
            refresh(false);
            return;
          }
          var f = files[idx++];
          getCsrf(false).then(function (tok) {
            var headers = { "content-type": f.type || "application/octet-stream" };
            if (tok) headers["x-dsh-csrf"] = tok;
            return fetch(API_BASE + "/upload-attachment?challengeKey=" + encodeURIComponent(ck) + "&filename=" + encodeURIComponent(f.name), {
              method: "POST",
              headers: headers,
              body: f,
            });
          })
            .then(function (r) { return r.json(); })
            .then(function (d) {
              if (d && d.ok) okCount += 1;
              next();
            })
            .catch(function () { next(); });
        }
        next();
      }

      function handleBackupToCcb(ch) {
        var ck = challengeKeyOf(ch);
        setBackupBusyKey(ck);
        apiPost("backup-ccb", { challengeKey: ck }).then(function (res) {
          setBackupBusyKey("");
          if (res && res.ok) {
            var r = res.result || {};
            var upCount = Array.isArray(r.uploaded) ? r.uploaded.length : 0;
            var skCount = Array.isArray(r.skipped) ? r.skipped.length : 0;
            notify("已备份到 CCB #" + (r.ccbChallengeId || "") + "（新传附件 " + upCount + "，跳过 " + skCount + "）", false);
          } else {
            notify((res && res.error) || "备份到 CCB 失败", true);
          }
        });
      }

      function handleTestCcb() {
        setSaveBusy(true);
        var payload = { url: cbUrl, username: cbUser, enabled: cbEnabled, autoSync: cbAutoSync };
        if (cbPass.trim()) payload.password = cbPass;
        apiPost("backup-test", payload).then(function (res) {
          setSaveBusy(false);
          setCbDiag((res && res.result) || { ok: false, error: (res && res.error) || "测试失败" });
          if (res && res.ok) notify("CCB 连接成功 (" + res.result.latencyMs + "ms)", false);
          else notify((res && res.result && res.result.error) || "CCB 连接失败", true);
        });
      }

      function handleSyncAllCcb() {
        setSaveBusy(true);
        apiPost("backup-ccb-all", {}).then(function (res) {
          setSaveBusy(false);
          if (res && res.ok) {
            var msg = "全量同步完成：新同步 " + (res.synced || 0) + " 题，跳过 " + (res.skipped || 0) + " 题";
            setCbDiag({ ok: true, summary: msg });
            notify(msg, false);
          } else {
            var errMsg = (res && res.errors && res.errors[0] && res.errors[0].error) || (res && res.error) || "部分或全部同步失败";
            setCbDiag({ ok: false, error: errMsg });
            notify("CCB 全量同步失败：" + errMsg, true);
          }
          refresh(false);
        });
      }

      function toggleApCat(cat) {
        setApCats(function (prev) {
          return prev.indexOf(cat) >= 0
            ? prev.filter(function (s) { return s !== cat; })
            : prev.concat([cat]);
        });
      }

      function handleApToggle(patch) {
        setApBusy(true);
        apiPost("autopilot/toggle", patch).then(function (res) {
          setApBusy(false);
          if (res && res.ok) {
            if (res.autopilot) {
              setApEnabled(Boolean(res.autopilot.enabled));
              setApMaxConc(Number(res.autopilot.maxConcurrent || 2));
            }
            emitBindingChanged();
            refresh(false);
            notify(patch.enabled === false ? "已关闭无人值守自动参战" : (patch.paused === true ? "已暂停自动接新题" : "已更新无人值守设置"), false);
          } else {
            notify((res && res.error) || "操作失败", true);
          }
        });
      }

      function handleApTick() {
        setApBusy(true);
        apiPost("autopilot/tick", {}).then(function (res) {
          setApBusy(false);
          if (res && res.ok) {
            emitBindingChanged();
            refresh(false);
            notify("巡检完成：" + ((res.autopilot && res.autopilot.lastAction) || "已刷新队列"), false);
          } else {
            notify((res && res.error) || "巡检失败", true);
          }
        });
      }

      function handleApQueueAction(action, challengeKey) {
        apiPost("autopilot/queue-action", { action: action, challengeKey: challengeKey }).then(function (res) {
          if (res && res.ok) {
            refresh(false);
            notify(action === "pin" ? "已插队到最前" : (action === "skip" ? "已跳过该题" : "已更新排队列表"), false);
          } else {
            notify((res && res.error) || "队列操作失败", true);
          }
        });
      }

      function handleSaveConfig(clearToken) {
        setSaveBusy(true);
        var backupPatch = {
          enabled: cbEnabled,
          autoSync: cbAutoSync,
          url: cbUrl,
          username: cbUser,
        };
        if (cbPass.trim()) backupPatch.password = cbPass;
        var autopilotPatch = {
          enabled: apEnabled,
          maxConcurrent: Math.max(1, Math.min(10, Number(apMaxConc) || 2)),
          maxBeesPerChallenge: Math.max(0, Math.min(32, Number(apMaxBees) || 0)),
          priorityStrategy: apStrategy,
          pollIntervalSec: Math.max(5, Math.min(120, Number(apPoll) || 12)),
          skipPendingFlag: apSkipCand,
          categories: apCats,
        };
        var payload = {
          enabled: cfgEnabled,
          url: cfgUrl,
          agentLabel: cfgLabel,
          skills: cfgSkills,
          autoInjectPrompt: cfgPrompt,
          autoStopOnSolved: cfgAutoStop,
          notifyOnCandidateFlag: cfgCandNotify,
          autoUploadTranscript: cfgAutoUpload,
          autoSaveLocalBundleOnSolved: cfgAutoLocal,
          autoEnableAgentTeam: cfgAutoTeam,
          backup: backupPatch,
          autopilot: autopilotPatch,
        };
        if (clearToken) payload.clearToken = true;
        else if (cfgToken.trim()) payload.token = cfgToken.trim();

        apiPost("config", payload).then(function (res) {
          setSaveBusy(false);
          if (res && res.ok) {
            setCfgToken("");
            setCbPass("");
            setDiag(res.diag || null);
            emitBindingChanged();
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
          if (res && res.ok) {
            var chObj = (res.result && (res.result.challenge || res.result)) || res.result;
            var chKey = challengeKeyOf(chObj);
            if (pubFiles.length > 0 && chKey) {
              var idx = 0;
              function uploadNext() {
                if (idx >= pubFiles.length) {
                  setPubBusy(false);
                  setPubFiles([]);
                  setPubResult(res.result || res);
                  setPubName("");
                  setPubTarget("");
                  setPubDesc("");
                  notify("题目与 " + pubFiles.length + " 个附件已发布（已自动同步 CCB）", false);
                  refresh(false);
                  return;
                }
                var f = pubFiles[idx++];
                getCsrf(false).then(function (tok) {
                  var headers = { "content-type": f.type || "application/octet-stream" };
                  if (tok) headers["x-dsh-csrf"] = tok;
                  return fetch(API_BASE + "/upload-attachment?challengeKey=" + encodeURIComponent(chKey) + "&filename=" + encodeURIComponent(f.name), {
                    method: "POST",
                    headers: headers,
                    body: f,
                  });
                }).then(uploadNext).catch(uploadNext);
              }
              uploadNext();
              return;
            }
            setPubBusy(false);
            setPubResult(res.result || res);
            setPubName("");
            setPubTarget("");
            setPubDesc("");
            if (res.backup && res.backup.ok === false && !res.backup.skipped) {
              notify("题目已发布，但 CCB 备份失败：" + (res.backup.error || "未知错误"), true);
            } else {
              var bkMsg = res.backup && res.backup.ok ? "（已备份至 CCB #" + res.backup.ccbChallengeId + "）" : "";
              notify("题目发布成功" + bkMsg, false);
            }
            refresh(false);
          } else {
            setPubBusy(false);
            notify((res && res.error) || "发布失败", true);
          }
        });
      }

      function openExportModal(ch) {
        setExpChallenge(ch || null);
        setExpSessionId(effectiveSessionId || "");
        setExpResult(null);
        setExpOpen(true);
        apiGet("local-sessions?limit=60").then(function (res) {
          if (res && res.ok && Array.isArray(res.sessions)) {
            setExpSessions(res.sessions);
            if (!effectiveSessionId && res.sessions.length > 0) {
              setExpSessionId(res.sessions[0].sessionId || "");
            }
          }
        });
      }

      function handleExportDownload(format, ch, opts) {
        var o = opts || {};
        var sid = o.sessionId !== undefined ? o.sessionId : effectiveSessionId;
        var incSub = o.includeSubagents !== undefined ? o.includeSubagents : true;
        var incSys = o.includeSystem !== undefined ? o.includeSystem : true;
        var fmt = format || "md";
        var qs = [];
        qs.push("format=" + encodeURIComponent(fmt));
        qs.push("includeSubagents=" + (incSub ? "1" : "0"));
        qs.push("includeSystem=" + (incSys ? "1" : "0"));
        if (sid) qs.push("sessionId=" + encodeURIComponent(sid));
        if (ch && ch.run_id) qs.push("runId=" + encodeURIComponent(ch.run_id));
        if (ch && challengeKeyOf(ch)) qs.push("challengeKey=" + encodeURIComponent(challengeKeyOf(ch)));
        var url = API_BASE + "/export?" + qs.join("&");
        var a = document.createElement("a");
        a.href = url;
        a.target = "_blank";
        a.rel = "noreferrer";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        var label = fmt === "jsonl" ? "完整推理日志 JSONL" : fmt === "json" ? "JSON 归档" : "完整报告 Markdown";
        notify("正在导出" + label + "…", false);
      }

      function handleUploadTranscript(ch, opts) {
        var o = opts || {};
        var sid = o.sessionId !== undefined ? o.sessionId : effectiveSessionId;
        setExpBusy(true);
        apiPost("upload-transcript", {
          sessionId: sid,
          runId: (ch && ch.run_id) || (binding && binding.runId) || "",
          challengeKey: (ch && challengeKeyOf(ch)) || (binding && binding.challengeKey) || "",
          includeSubagents: o.includeSubagents !== undefined ? o.includeSubagents : true,
          includeSystem: o.includeSystem !== undefined ? o.includeSystem : true,
        }).then(function (res) {
          setExpBusy(false);
          if (res && res.ok) {
            setExpResult(res);
            var extra = "（" + (res.reasoningBlocks || 0) + " 推理块 / " + (res.subagentCount || 0) + " 子智能体 / " + (res.totalTokens || 0) + " tokens）";
            notify("已同步 .md + .jsonl 到网页端 " + extra, false);
            if (ch && expandedKey === challengeKeyOf(ch)) loadDetail(ch);
          } else {
            notify((res && res.error) || "同步推理日志失败", true);
          }
        });
      }

      function handleExportSave(format, ch, opts) {
        var o = opts || {};
        var sid = o.sessionId !== undefined ? o.sessionId : effectiveSessionId;
        setExpBusy(true);
        apiPost("export-save", {
          format: format || "md",
          bundle: format === "all",
          sessionId: sid,
          runId: (ch && ch.run_id) || (binding && binding.runId) || "",
          challengeKey: (ch && challengeKeyOf(ch)) || (binding && binding.challengeKey) || "",
          includeSubagents: o.includeSubagents !== undefined ? o.includeSubagents : true,
          includeSystem: o.includeSystem !== undefined ? o.includeSystem : true,
        }).then(function (res) {
          setExpBusy(false);
          if (res && res.ok) {
            setExpResult(res);
            var dest = res.mode === "bundle" ? res.dir : res.path;
            notify("已保存至：" + dest + "（" + (res.reasoningBlocks || 0) + " 推理块）", false);
          } else {
            notify((res && res.error) || "保存证据失败", true);
          }
        });
      }

      function handleSendDirective(ch, actionOverride, msgOverride, targetOverride) {
        var runId = String((ch && ch.run_id) || "");
        if (!runId) return notify("缺少 run_id", true);
        var act = actionOverride || dirAction;
        var msg = msgOverride !== undefined ? msgOverride : dirMsg.trim();
        var target = targetOverride !== undefined ? targetOverride : dirTarget;
        if (!msg && act !== "stop") return notify("请输入指令内容", true);
        setDirBusy(true);
        var payload = { runId: runId, action: act, message: msg };
        if (target) payload.target_worker_id = target;
        apiPost("directive", payload).then(function (res) {
          setDirBusy(false);
          if (res && res.ok) {
            setDirMsg("");
            notify(act === "stop" ? "已向终端下达停机指令" : "指令已发送至终端", false);
            loadDetail(ch);
          } else {
            notify((res && res.error) || "指令下发失败", true);
          }
        });
      }

      var status = state ? state.status : "unconfigured";
      var meta = statusMeta(status);
      var cfg = (state && state.config) || {};
      var me = (state && state.me) || null;
      var meToken = me ? (me.token || me) : null;
      var rt = (state && state.realtime) || { active: false, connected: false, channel: "idle" };
      var ap = (state && state.autopilot) || null;
      var apSlotMap = {};
      var apQueuePosMap = {};
      var apSkippedMap = {};
      if (ap) {
        (Array.isArray(ap.activeSlots) ? ap.activeSlots : []).forEach(function (sl) {
          if (sl && sl.challengeKey) apSlotMap[sl.challengeKey] = sl;
        });
        (Array.isArray(ap.queue) ? ap.queue : []).forEach(function (qi) {
          if (qi && qi.challenge_key) apQueuePosMap[qi.challenge_key] = qi.position;
        });
        (Array.isArray(ap.skipped) ? ap.skipped : []).forEach(function (sk) {
          if (sk && sk.challenge_key) apSkippedMap[sk.challenge_key] = true;
        });
      }
      var notifications = (state && Array.isArray(state.notifications) ? state.notifications : []);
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
          ap
            ? h("div", { className: "mh-card is-soft", style: { padding: "9px 12px", gap: "8px" } },
                h("div", { className: "mh-between" },
                  h("div", { className: "mh-row" },
                    h("span", { className: "mh-dot " + (ap.enabled ? (ap.paused ? "is-warn" : "is-ok is-pulse") : "") }),
                    h("strong", { style: { fontSize: "12.5px" } },
                      ap.enabled
                        ? (ap.paused
                            ? "🤖 无人值守已暂停 · 槽位 " + (ap.activeSlots || []).length + "/" + ap.maxConcurrent
                            : "🤖 无人值守运行中 · 槽位 " + (ap.activeSlots || []).length + "/" + ap.maxConcurrent + " · 排队 " + (ap.queue || []).length + " 题")
                        : "🤖 无人值守未开启（挂机自动接题）"),
                    ap.lastAction ? h("span", { className: "mh-muted" }, "· " + ap.lastAction) : null),
                  h("div", { className: "mh-row" },
                    h("button", {
                      type: "button",
                      className: "mh-btn is-sm" + (ap.enabled ? "" : " is-primary"),
                      disabled: apBusy,
                      onClick: function () { handleApToggle({ enabled: !ap.enabled, paused: false }); },
                    }, ap.enabled ? "关闭" : "开启自动参战"),
                    ap.enabled
                      ? h("button", {
                          type: "button",
                          className: "mh-btn is-sm",
                          disabled: apBusy,
                          onClick: function () { handleApToggle({ paused: !ap.paused }); },
                        }, ap.paused ? "▶ 恢复" : "⏸ 暂停")
                      : null,
                    h("button", {
                      type: "button",
                      className: "mh-btn is-sm",
                      disabled: apBusy || ap.maxConcurrent <= 1,
                      title: "减少同时解题数",
                      onClick: function () { handleApToggle({ maxConcurrent: Math.max(1, ap.maxConcurrent - 1) }); },
                    }, "－"),
                    h("span", { className: "mh-mono", style: { fontSize: "11.5px" } }, ap.maxConcurrent + "题"),
                    h("button", {
                      type: "button",
                      className: "mh-btn is-sm",
                      disabled: apBusy || ap.maxConcurrent >= 10,
                      title: "增加同时解题数",
                      onClick: function () { handleApToggle({ maxConcurrent: Math.min(10, ap.maxConcurrent + 1) }); },
                    }, "＋"),
                    h("button", {
                      type: "button",
                      className: "mh-btn is-sm",
                      disabled: apBusy,
                      onClick: handleApTick,
                    }, "立即巡检"),
                    h("button", {
                      type: "button",
                      className: "mh-btn is-sm",
                      onClick: function () { setApQueueOpen(function (v) { return !v; }); },
                    }, (apQueueOpen ? "收起队列" : "查看队列 (" + ((ap.activeSlots || []).length + (ap.queue || []).length) + ")")))),
                apQueueOpen
                  ? h("div", { className: "mh-detail", style: { marginTop: 0, paddingTop: "8px" } },
                      (ap.activeSlots || []).length > 0
                        ? h("div", null,
                            h("p", { className: "mh-detail-sec" }, "运行中槽位（" + ap.activeSlots.length + "/" + ap.maxConcurrent + "）"),
                            ap.activeSlots.map(function (sl) {
                              return h("div", { key: sl.challengeKey, className: "mh-list-item mh-between" },
                                h("span", null,
                                  h("strong", null, sl.challengeName || sl.challengeKey),
                                  " ",
                                  h("span", { className: "mh-pill is-info" }, sl.source === "auto" ? "自动" : "手动")),
                                sl.sessionId
                                  ? h("button", {
                                      type: "button",
                                      className: "mh-btn is-sm",
                                      onClick: function () { openSessionInHost(sl.sessionId); },
                                    }, "切到会话")
                                  : null);
                            }))
                        : h("div", { className: "mh-muted" }, "当前无运行中槽位"),
                      (ap.queue || []).length > 0
                        ? h("div", null,
                            h("p", { className: "mh-detail-sec" }, "排队中题目（" + ap.queue.length + "）"),
                            ap.queue.map(function (qi) {
                              return h("div", { key: qi.challenge_key, className: "mh-list-item mh-between" },
                                h("span", null,
                                  h("span", { className: "mh-mono", style: { marginRight: "6px" } }, "#" + qi.position),
                                  h("strong", null, qi.name || qi.challenge_key),
                                  " ",
                                  qi.pinned ? h("span", { className: "mh-pill is-warn" }, "已置顶") : null,
                                  h("span", { className: "mh-muted" }, " · " + qi.category + " · 子蜂 " + qi.online_participants)),
                                h("div", { className: "mh-row" },
                                  h("button", {
                                    type: "button",
                                    className: "mh-btn is-sm",
                                    onClick: function () { handleApQueueAction(qi.pinned ? "unpin" : "pin", qi.challenge_key); },
                                  }, qi.pinned ? "取消置顶" : "⬆ 插队"),
                                  h("button", {
                                    type: "button",
                                    className: "mh-btn is-sm",
                                    onClick: function () { handleApQueueAction("skip", qi.challenge_key); },
                                  }, "跳过")));
                            }))
                        : null,
                      ((ap.skipped || []).length > 0 || (ap.failures || []).length > 0)
                        ? h("div", null,
                            h("div", { className: "mh-between" },
                              h("p", { className: "mh-detail-sec", style: { margin: 0 } }, "已跳过 / 失败冷却"),
                              h("button", {
                                type: "button",
                                className: "mh-btn is-sm",
                                onClick: function () { handleApQueueAction("clear_skips", ""); },
                              }, "全部恢复入队")),
                            (ap.skipped || []).map(function (sk) {
                              return h("div", { key: "sk-" + sk.challenge_key, className: "mh-list-item mh-between" },
                                h("span", { className: "mh-muted" }, "⏭ " + (sk.name || sk.challenge_key)),
                                h("button", {
                                  type: "button",
                                  className: "mh-btn is-sm",
                                  onClick: function () { handleApQueueAction("unskip", sk.challenge_key); },
                                }, "恢复入队"));
                            }),
                            (ap.failures || []).map(function (fl) {
                              return h("div", { key: "fl-" + fl.challenge_key, className: "mh-list-item mh-between" },
                                h("span", { className: "mh-muted" }, "⚠ " + (fl.name || fl.challenge_key) + "（重试×" + fl.count + "：" + fl.lastError + "）"),
                                h("button", {
                                  type: "button",
                                  className: "mh-btn is-sm",
                                  onClick: function () { handleApQueueAction("unskip", fl.challenge_key); },
                                }, "立即重试"));
                            }))
                        : null)
                  : null)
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
            h(
              "div",
              { className: "mh-row" },
              h("span", { className: "mh-muted" }, "共 " + filtered.length + " 题 · 8s 自动刷新"),
              h("a", {
                className: "mh-btn is-sm is-primary",
                href: API_BASE + "/export-all?status=solved",
                download: "muteki-hive-solved-logs.zip",
                title: "一键打包下载所有已解题的全队推理日志与对话（含原始 JSONL + SHA256SUMS.txt）",
              }, "📦 导出全部已解题 (.zip)"),
            ),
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
                var isCurrent = Boolean(binding && binding.challengeKey === ck);
                var isJoining = joiningKey === ck;

                return h(
                  "div",
                  { key: ck, className: "mh-card" + (isCurrent ? " is-current" : "") },
                  h(
                    "div",
                    { className: "mh-between" },
                    h(
                      "div",
                      { className: "mh-row" },
                      h("span", {
                        style: { fontWeight: 700, fontSize: "13.5px", cursor: "pointer", textDecoration: "underline dotted rgba(148,163,184,.5)" },
                        title: "点击新建独立会话并自动开解（自动拉取附件）",
                        onClick: function () { handleStartNewSession(ch); },
                      }, (ch && ch.name) || ck),
                      h("span", { className: "mh-pill" }, CATEGORY_LABEL[cat] || cat.toUpperCase()),
                      h("span", { className: "mh-pill " + stCls }, STATUS_LABEL[st] || st),
                      apSlotMap[ck] ? h("span", { className: "mh-pill is-info" }, "🤖 运行槽位") : null,
                      !apSlotMap[ck] && apQueuePosMap[ck] ? h("span", { className: "mh-pill is-warn" }, "⏳ 排队 #" + apQueuePosMap[ck]) : null,
                      apSkippedMap[ck] ? h("span", { className: "mh-pill" }, "⏭ 已跳过") : null,
                      isCurrent ? h("span", { className: "mh-pill is-ok" }, "✓ 本会话已加入") : null,
                    ),
                    h(
                      "div",
                      { className: "mh-row" },
                      h("button", {
                        type: "button",
                        className: "mh-btn is-primary is-sm",
                        disabled: Boolean(startingKey || joiningKey),
                        onClick: function () { handleStartNewSession(ch); },
                      }, startingKey === ck ? "建会话中…" : "🚀 新建会话开解"),
                      isCurrent
                        ? h("button", {
                            type: "button",
                            className: "mh-btn is-danger is-sm",
                            disabled: leaving,
                            onClick: handleLeave,
                          }, leaving ? "离开中…" : "离开房间")
                        : (effectiveSessionId
                            ? h("button", {
                                type: "button",
                                className: "mh-btn is-sm",
                                disabled: Boolean(joiningKey || startingKey),
                                onClick: function () { handleJoin(ch, true); },
                              }, isJoining ? "加入中…" : "本会话加入")
                            : null),
                      h("button", {
                        type: "button",
                        className: "mh-btn is-sm",
                        onClick: function () { toggleExpand(ch); },
                      }, isExpanded ? "收起详情" : "详情"),
                    ),
                  ),
                  h(
                    "div",
                    { className: "mh-row mh-muted" },
                    h("span", { className: "mh-mono" }, ck),
                    ch && ch.target ? h("span", { className: "mh-mono" }, "· " + ch.target) : null,
                    h("span", null, "· 子蜂 " + bees),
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
            h("button", {
              type: "button",
              className: "mh-btn is-sm",
              disabled: backupBusyKey === challengeKeyOf(ch),
              onClick: function () { handleBackupToCcb(ch); },
            }, backupBusyKey === challengeKeyOf(ch) ? "备份中…" : "☁️ 备份到 CCB"),
            h("button", {
              type: "button",
              className: "mh-btn is-sm is-primary",
              onClick: function () { openExportModal(ch); },
            }, "📦 导出推理日志"),
            h("button", {
              type: "button",
              className: "mh-btn is-sm",
              disabled: expBusy,
              onClick: function () { handleUploadTranscript(ch); },
            }, "☁️ 同步日志"),
            isAdmin
              ? h("button", {
                  type: "button",
                  className: "mh-btn is-danger is-sm",
                  onClick: function () { handleDelete(ch); },
                }, "删除题目")
              : null,
          ),
          h("div", { className: "mh-card is-soft", style: { padding: "8px 10px", gap: "6px" } },
            h("p", { className: "mh-detail-sec", style: { margin: 0 } }, "📡 向终端下发实时指令（平台 → 终端）"),
            h("div", { className: "mh-row" },
              h("select", {
                className: "mh-select",
                style: { width: "auto", minWidth: "110px", padding: "4px 6px", fontSize: "11.5px" },
                value: dirTarget,
                onChange: function (e) { setDirTarget(e.target.value); },
              }, [h("option", { key: "", value: "" }, "全体子蜂")].concat(participants.map(function (p, idx) {
                var wid = String(p.worker_id || "");
                var lbl = String(p.agent_label || wid || "bee");
                return h("option", { key: wid || idx, value: wid }, lbl);
              }))),
              h("select", {
                className: "mh-select",
                style: { width: "auto", padding: "4px 6px", fontSize: "11.5px" },
                value: dirAction,
                onChange: function (e) { setDirAction(e.target.value); },
              },
                h("option", { value: "message" }, "发消息"),
                h("option", { value: "steer" }, "转向"),
                h("option", { value: "stop" }, "立刻停机")),
              h("input", {
                className: "mh-input",
                style: { flex: 1, minWidth: "120px", padding: "4px 8px", fontSize: "11.5px" },
                placeholder: "输入指令内容…",
                value: dirMsg,
                onChange: function (e) { setDirMsg(e.target.value); },
              }),
              h("button", {
                type: "button",
                className: "mh-btn is-primary is-sm",
                disabled: dirBusy,
                onClick: function () { handleSendDirective(ch); },
              }, "发送"),
              h("button", {
                type: "button",
                className: "mh-btn is-danger is-sm",
                disabled: dirBusy,
                onClick: function () { handleSendDirective(ch, "stop", "平台通知：请立即停止当前解题任务", ""); },
              }, "全队停机"))),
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
          (function () {
            var chalAtts = [];
            var trAtts = [];
            for (var ai = 0; ai < attachments.length; ai++) {
              var aItem = attachments[ai];
              var aName = String((aItem && (aItem.filename || aItem.name)) || "");
              if (/^(transcript-.*\.(md|txt)|reasoning-log-.*\.(jsonl|json))$/i.test(aName)) trAtts.push(aItem);
              else chalAtts.push(aItem);
            }
            var ckNow = challengeKeyOf(ch);
            return h(
              React.Fragment,
              null,
              h("div", null,
                h("div", { className: "mh-between", style: { marginBottom: "4px" } },
                  h("p", { className: "mh-detail-sec", style: { margin: 0 } }, "题目附件（" + chalAtts.length + "）"),
                  h("div", { className: "mh-row" },
                    chalAtts.length > 0
                      ? h("button", {
                          type: "button",
                          className: "mh-btn is-sm",
                          disabled: attBusyKey === ckNow,
                          onClick: function () { handlePullAttachments(ch); },
                        }, attBusyKey === ckNow ? "拉取中…" : "⬇ 拉取到本地")
                      : null,
                    h("label", { className: "mh-btn is-sm", style: { cursor: "pointer" } },
                      attBusyKey === ckNow ? "上传中…" : "➕ 上传附件",
                      h("input", {
                        type: "file",
                        multiple: true,
                        style: { display: "none" },
                        onChange: function (e) {
                          handleUploadAttachmentFile(ch, e.target.files);
                          e.target.value = "";
                        },
                      })))),
                chalAtts.length > 0
                  ? chalAtts.map(function (a, i) {
                      var aId = String(a.att_id || a.id || a.attachment_id || "");
                      var aName = String(a.filename || a.name || "attachment");
                      var dlHref = API_BASE + "/download-attachment?challengeKey=" + encodeURIComponent(ckNow) + "&attId=" + encodeURIComponent(aId) + "&filename=" + encodeURIComponent(aName);
                      return h("div", { key: i, className: "mh-list-item mh-between" },
                        h("span", { className: "mh-mono" }, aName + (a.size ? " (" + a.size + " B)" : "")),
                        h("a", { className: "mh-btn is-sm", href: dlHref, download: aName }, "💾 下载"));
                    })
                  : h("div", { className: "mh-muted" }, "暂无题目附件，可点右上角「➕ 上传附件」")),
              trAtts.length > 0
                ? h("div", null,
                    h("p", { className: "mh-detail-sec" }, "终端推理日志 / 证据（" + trAtts.length + "）"),
                    trAtts.map(function (a, i) {
                      var aId = String(a.att_id || a.id || a.attachment_id || "");
                      var aName = String(a.filename || a.name || "transcript.md");
                      var icon = /\.jsonl$/i.test(aName) ? "🧠 " : "📄 ";
                      var dlHref = API_BASE + "/download-attachment?challengeKey=" + encodeURIComponent(ckNow) + "&attId=" + encodeURIComponent(aId) + "&filename=" + encodeURIComponent(aName);
                      return h("div", { key: i, className: "mh-list-item mh-between" },
                        h("span", { className: "mh-mono" }, icon + aName + (a.size ? " (" + a.size + " B)" : "")),
                        h("a", { className: "mh-btn is-sm", href: dlHref, download: aName }, "下载"));
                    }))
                : null,
            );
          })(),
          !isBusy && detail && participants.length === 0 && intents.length === 0 && facts.length === 0 && deadEnds.length === 0 && attachments.length === 0
            ? h("div", { className: "mh-muted" }, "黑板尚无记录，点击「让本会话加入」即可直接开工。")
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
          h("div", { className: "mh-field" },
            h("label", { className: "mh-label" }, "题目附件（可选，支持多选，发布后自动同步至 CCB）"),
            h("input", {
              type: "file",
              multiple: true,
              className: "mh-input",
              onChange: function (e) { setPubFiles(Array.prototype.slice.call(e.target.files || [])); },
            }),
            pubFiles.length > 0
              ? h("div", { className: "mh-muted" }, "已选 " + pubFiles.length + " 个文件：" + pubFiles.map(function (f) { return f.name; }).join("、"))
              : null),
          h("div", { className: "mh-row" },
            h("button", { type: "submit", className: "mh-btn is-primary", disabled: pubBusy },
              pubBusy ? "发布中…" : "发布到 Hive 平台")),
          createdCh && challengeKeyOf(createdCh)
            ? h("div", { className: "mh-banner is-ok mh-between" },
                h("span", null, "已发布：" + (createdCh.name || challengeKeyOf(createdCh))),
                h("div", { className: "mh-row" },
                  h("button", {
                    type: "button",
                    className: "mh-btn is-primary is-sm",
                    disabled: Boolean(startingKey),
                    onClick: function () { handleStartNewSession(createdCh); },
                  }, "🚀 新建会话开解"),
                  h("button", {
                    type: "button",
                    className: "mh-btn is-sm",
                    disabled: Boolean(joiningKey),
                    onClick: function () { handleJoin(createdCh, true); },
                  }, "本会话加入")))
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
                "自动注入协同提示词"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgAutoStop,
                  onChange: function (e) { setCfgAutoStop(e.target.checked); },
                }),
                "出 Flag / 停机指令自动中断当前任务"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgCandNotify,
                  onChange: function (e) { setCfgCandNotify(e.target.checked); },
                }),
                "队友交候选 Flag 实时提醒"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgAutoUpload,
                  onChange: function (e) { setCfgAutoUpload(e.target.checked); },
                }),
                "出 Flag / 停机 / 离开时自动同步完整对话与推理日志到网页端"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgAutoLocal,
                  onChange: function (e) { setCfgAutoLocal(e.target.checked); },
                }),
                "解出 Flag 时同时自动保存本地全套比赛包 (~/.dsh/muteki-hive-exports/)"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cfgAutoTeam,
                  onChange: function (e) { setCfgAutoTeam(e.target.checked); },
                }),
                "新建会话开解 / 无人值守 / 本会话加入时默认开启 DSH 智能体团队协作")),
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
          h("div", { className: "mh-card" },
            h("p", { className: "mh-detail-sec" }, "🤖 无人值守自动参战（挂机多机协同与并发排队）"),
            h("div", { className: "mh-row", style: { gap: "18px" } },
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: apEnabled,
                  onChange: function (e) { setApEnabled(e.target.checked); },
                }),
                "开启无人值守自动参战（自动新建会话、拉附件、开工、解出后拉下一题）"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: apSkipCand,
                  onChange: function (e) { setApSkipCand(e.target.checked); },
                }),
                "跳过已有候选 Flag 的题")),
            h("div", { className: "mh-grid-2" },
              h("div", { className: "mh-field" },
                h("label", { className: "mh-label" }, "同时自动解题上限（并发槽位，1~10）"),
                h("input", {
                  type: "number",
                  min: 1,
                  max: 10,
                  className: "mh-input",
                  value: apMaxConc,
                  onChange: function (e) { setApMaxConc(Math.max(1, Math.min(10, Number(e.target.value) || 2))); },
                })),
              h("div", { className: "mh-field" },
                h("label", { className: "mh-label" }, "单题在线子蜂上限（0=不限）"),
                h("input", {
                  type: "number",
                  min: 0,
                  max: 32,
                  className: "mh-input",
                  value: apMaxBees,
                  onChange: function (e) { setApMaxBees(Math.max(0, Math.min(32, Number(e.target.value) || 0))); },
                })),
              h("div", { className: "mh-field" },
                h("label", { className: "mh-label" }, "排队挑题策略"),
                h("select", {
                  className: "mh-select",
                  value: apStrategy,
                  onChange: function (e) { setApStrategy(e.target.value); },
                },
                  h("option", { value: "least_bees" }, "人最少优先 (least_bees)"),
                  h("option", { value: "unassigned_first" }, "无人接手优先 (unassigned_first)"),
                  h("option", { value: "oldest" }, "先出先解 (oldest)"),
                  h("option", { value: "newest" }, "新题优先 (newest)"))),
              h("div", { className: "mh-field" },
                h("label", { className: "mh-label" }, "巡检心跳周期（秒，5~120）"),
                h("input", {
                  type: "number",
                  min: 5,
                  max: 120,
                  className: "mh-input",
                  value: apPoll,
                  onChange: function (e) { setApPoll(Math.max(5, Math.min(120, Number(e.target.value) || 12))); },
                }))),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "只接这些类别（留空=接全部类别）"),
              h("div", { className: "mh-row" },
                CATEGORIES.map(function (sk) {
                  var active = apCats.indexOf(sk) >= 0;
                  return h("button", {
                    key: "ap-" + sk,
                    type: "button",
                    className: "mh-pill is-btn" + (active ? " is-active" : ""),
                    onClick: function () { toggleApCat(sk); },
                  }, (active ? "✓ " : "") + (CATEGORY_LABEL[sk] || sk));
                })))),
          h("div", { className: "mh-card" },
            h("p", { className: "mh-detail-sec" }, "☁️ 外部备份平台（CCB 团队题目共享平台）"),
            h("div", { className: "mh-row", style: { gap: "18px" } },
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cbEnabled,
                  onChange: function (e) { setCbEnabled(e.target.checked); },
                }),
                "启用 CCB 备份"),
              h("label", { className: "mh-check" },
                h("input", {
                  type: "checkbox",
                  checked: cbAutoSync,
                  onChange: function (e) { setCbAutoSync(e.target.checked); },
                }),
                "发题（含 MCP / 网页端）/ 开题 / 传附件时自动同步至 CCB")),
            h("div", { className: "mh-field" },
              h("label", { className: "mh-label" }, "CCB 平台地址"),
              h("input", {
                className: "mh-input mh-mono",
                placeholder: "http://host/ccb",
                value: cbUrl,
                onChange: function (e) { setCbUrl(e.target.value); },
              })),
            h("div", { className: "mh-grid-2" },
              h("div", { className: "mh-field" },
                h("label", { className: "mh-label" }, "管理员账号"),
                h("input", {
                  className: "mh-input",
                  placeholder: "admin",
                  value: cbUser,
                  onChange: function (e) { setCbUser(e.target.value); },
                })),
              h("div", { className: "mh-field" },
                h("label", { className: "mh-label" }, "管理员密码"),
                h("input", {
                  type: "password",
                  className: "mh-input",
                  placeholder: (cfg.backup && cfg.backup.passwordSet) ? "已保存（留空保持不变）" : "输入密码",
                  value: cbPass,
                  onChange: function (e) { setCbPass(e.target.value); },
                }))),
            h("div", { className: "mh-row" },
              h("button", {
                type: "button",
                className: "mh-btn is-sm",
                disabled: saveBusy,
                onClick: handleTestCcb,
              }, "测试 CCB 连接"),
              h("button", {
                type: "button",
                className: "mh-btn is-sm is-primary",
                disabled: saveBusy,
                onClick: handleSyncAllCcb,
              }, "☁️ 立即全量同步到 CCB")),
            state && state.ccbSync && state.ccbSync.lastSyncAt > 0
              ? h("div", { className: state.ccbSync.lastError ? "mh-banner is-err" : "mh-muted" },
                  state.ccbSync.lastError
                    ? "⚠ 最近自动同步 CCB 失败：" + state.ccbSync.lastError
                    : "最近自动同步：" + new Date(state.ccbSync.lastSyncAt).toLocaleTimeString("zh-CN", { hour12: false }) +
                      " · 已追踪 " + (state.ccbSync.trackedCount || 0) + " 题" +
                      (state.ccbSync.lastSyncedName ? " · 最新：" + state.ccbSync.lastSyncedName : ""))
              : null,
            cbDiag
              ? h("div", { className: "mh-banner " + (cbDiag.ok ? "is-ok" : "is-err") },
                  cbDiag.ok
                    ? (cbDiag.summary
                        ? "✓ " + cbDiag.summary
                        : "✓ CCB 连接正常 · 延迟 " + cbDiag.latencyMs + "ms · 账号 " + cbDiag.username + " (" + cbDiag.role + ") · 已有 " + cbDiag.challengeCount + " 题")
                    : "✗ " + (cbDiag.error || "CCB 连接失败"))
              : null),
          h("div", { className: "mh-card is-soft" },
            h("p", { className: "mh-detail-sec" }, "使用提示"),
            h("div", { className: "mh-muted" }, "1. 本插件原生注册 22 个 hive_* 工具，点击「让本会话加入」即可直连房间并自动开工。"),
            h("div", { className: "mh-muted" }, "2. 每个 DSH 对话标签页拥有独立 Mcp-Session-Id，多开窗口并行解不同题目不串台。"),
            h("div", { className: "mh-muted" }, "3. Token 仅保存在本机配置文件（权限 0600）。"),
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
                (function () {
                  var verStr = (state && state.version) ? ("v" + state.version) : "v2.7.0";
                  return meToken
                    ? ("身份：" + (meToken.owner || meToken.label || "member") + " (" + (meToken.role || (isAdmin ? "admin" : "member")) + ") · " + verStr)
                    : ("多机多智能体 CTF 协同平台 " + verStr);
                })())),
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
                }, "Web 控制台")
              : null,
            onRequestClose
              ? h("button", {
                  type: "button",
                  className: "mh-btn is-sm",
                  onClick: onRequestClose,
                }, "关闭")
              : null,
          ),
        ),
        effectiveSessionId
          ? h(
              "div",
              { className: "mh-session-strip" + (binding ? " is-joined" : "") },
              h(
                "div",
                { className: "mh-row" },
                h("span", { className: "mh-mono" }, "会话 " + shortSession(effectiveSessionId)),
                  binding
                  ? h(
                      React.Fragment,
                      null,
                      h("span", { className: "mh-pill is-ok" }, "已加入：" + (binding.challengeName || binding.challengeKey)),
                      binding.solved ? h("span", { className: "mh-pill is-warn" }, "已解出") : null,
                      rt.active
                        ? h("span", { className: "mh-pill " + (rt.connected ? "is-info" : "is-warn"), title: "通道：" + (rt.channel || "connecting") },
                            rt.connected ? "双向推送在线" : "推送重连中")
                        : null,
                      binding.intent && binding.intent.intentId
                        ? h("span", { className: "mh-muted mh-mono" }, "任务 " + binding.intent.intentId)
                        : null,
                      state && state.syncStatus
                        ? h("span", {
                            className: "mh-pill " + (state.syncStatus.status === "synced" ? "is-ok" : (state.syncStatus.status === "error" ? "is-err" : "is-info")),
                            title: state.syncStatus.error || (state.syncStatus.localDir ? "本地备份：" + state.syncStatus.localDir : "已同步至平台"),
                          }, state.syncStatus.status === "syncing"
                            ? "☁️ 日志同步中…"
                            : state.syncStatus.status === "synced"
                              ? "✅ 日志已同步" + (state.syncStatus.reasoningBlocks ? " (" + state.syncStatus.reasoningBlocks + "推理块)" : "")
                              : "⚠ 同步失败")
                        : null,
                    )
                  : h("span", { className: "mh-muted" }, "尚未加入任何题目"),
              ),
              h("div", { className: "mh-row" },
                binding
                  ? h("button", {
                      type: "button",
                      className: "mh-btn is-sm",
                      title: "将本会话完整 .md + .jsonl 推理日志上传到网页端汇总",
                      onClick: function () { handleUploadTranscript({ run_id: binding.runId, challenge_key: binding.challengeKey }); },
                    }, "☁️ 同步日志")
                  : null,
                h("button", {
                  type: "button",
                  className: "mh-btn is-sm is-primary",
                  title: "打开完整模型推理日志导出窗口（支持 JSONL / Markdown / 子智能体 / 历史会话）",
                  onClick: function () { openExportModal(binding ? { run_id: binding.runId, challenge_key: binding.challengeKey, name: binding.challengeName } : null); },
                }, "📦 导出推理日志"),
                h("button", {
                  type: "button",
                  className: "mh-btn is-sm",
                  title: "一键下载原始 JSONL 推理日志（含思考链/子智能体/SHA256）",
                  onClick: function () { handleExportDownload("jsonl", binding ? { run_id: binding.runId, challenge_key: binding.challengeKey } : null); },
                }, ".jsonl"),
                binding
                  ? h("button", {
                      type: "button",
                      className: "mh-btn is-danger is-sm",
                      disabled: leaving,
                      onClick: handleLeave,
                    }, leaving ? "离开中…" : "离开房间")
                  : null),
            )
          : null,
        notifications.length > 0
          ? h("div", { className: "mh-banner is-warn", style: { margin: "8px 16px 0", flex: "none" } },
              h("strong", null, "最新平台推送："),
              notifications[0].title + " — " + notifications[0].message)
          : null,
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
        expOpen
          ? renderPortal(
              h("div", {
                className: "mh-backdrop",
                style: { alignItems: "center", justifyContent: "center" },
                onClick: function (ev) { if (ev.target === ev.currentTarget) setExpOpen(false); },
              },
                h("div", {
                  className: "mh-card",
                  style: { width: "min(560px, 94vw)", maxHeight: "90vh", overflowY: "auto", boxShadow: "0 20px 60px rgba(0,0,0,.48)", gap: "12px" },
                },
                  h("div", { className: "mh-between" },
                    h("strong", { style: { fontSize: "15px" } }, "📦 导出完整模型推理日志（比赛提交）"),
                    h("button", { type: "button", className: "mh-btn is-sm", onClick: function () { setExpOpen(false); } }, "关闭")),
                  expChallenge && challengeKeyOf(expChallenge)
                    ? h("div", { className: "mh-card is-soft", style: { padding: "10px 12px", gap: "8px" } },
                        h("div", { className: "mh-between" },
                          h("strong", { style: { fontSize: "13px" } }, "🌐 一键导出本题全队完整日志（" + (expChallenge.name || challengeKeyOf(expChallenge)) + "）")),
                        h("div", { className: "mh-muted" }, "服务端自动合并所有已同步终端的原始 JSONL 推理日志、Markdown 对话报告与 Hive 黑板证据链，并附带 SHA256SUMS.txt。"),
                        h("div", { className: "mh-row" },
                          h("a", {
                            className: "mh-btn is-primary is-sm",
                            href: API_BASE + "/export-team?challengeKey=" + encodeURIComponent(challengeKeyOf(expChallenge)) + "&format=zip",
                            download: "evidence-bundle.zip",
                          }, "📦 下载全队完整比赛包 (.zip · 推荐)"),
                          h("a", {
                            className: "mh-btn is-sm",
                            href: API_BASE + "/export-team?challengeKey=" + encodeURIComponent(challengeKeyOf(expChallenge)) + "&format=jsonl",
                            download: "reasoning.jsonl",
                          }, "⬇ 全队合并 (.jsonl)"),
                          h("a", {
                            className: "mh-btn is-sm",
                            href: API_BASE + "/export-team?challengeKey=" + encodeURIComponent(challengeKeyOf(expChallenge)) + "&format=md",
                            download: "evidence.md",
                          }, "⬇ 全队合并 (.md)")))
                    : null,
                  h("div", { className: "mh-field" },
                    h("label", { className: "mh-label" }, "导出本机指定 DSH 会话（含历史已关闭会话）"),
                    h("select", {
                      className: "mh-select",
                      value: expSessionId,
                      onChange: function (e) { setExpSessionId(e.target.value); },
                    }, (effectiveSessionId ? [h("option", { key: "__cur", value: effectiveSessionId }, "当前会话 · " + shortSession(effectiveSessionId))] : []).concat(
                      expSessions.filter(function (s) { return s.sessionId !== effectiveSessionId; }).map(function (s) {
                        var tStr = s.updatedAt ? new Date(s.updatedAt).toLocaleString("zh-CN", { hour12: false }) : "";
                        var sz = s.sizeBytes ? " · " + Math.max(1, Math.round(s.sizeBytes / 1024)) + "KB" : "";
                        return h("option", { key: s.sessionId, value: s.sessionId }, (s.title || s.sessionId).slice(0, 32) + " (" + tStr + sz + ")");
                      }),
                    ))),
                  h("div", { className: "mh-row", style: { gap: "16px" } },
                    h("label", { className: "mh-check" },
                      h("input", { type: "checkbox", checked: expIncSub, onChange: function (e) { setExpIncSub(e.target.checked); } }),
                      "包含子智能体 (subagent) 完整推理日志"),
                    h("label", { className: "mh-check" },
                      h("input", { type: "checkbox", checked: expIncSys, onChange: function (e) { setExpIncSys(e.target.checked); } }),
                      "包含系统提示词 (system prompt)")),
                  h("div", { className: "mh-muted" }, "零截断完整导出：每一步模型思考链（reasoning）、工具调用与完整返回、模型/推理强度、Token 用量（in/out/cache）与 SHA256 完整性校验。"),
                  h("div", { className: "mh-row" },
                    h("button", {
                      type: "button",
                      className: "mh-btn is-primary",
                      disabled: expBusy,
                      onClick: function () {
                        handleExportDownload("jsonl", expChallenge, { sessionId: expSessionId, includeSubagents: expIncSub, includeSystem: expIncSys });
                      },
                    }, "⬇ 下载完整推理日志 (.jsonl)"),
                    h("button", {
                      type: "button",
                      className: "mh-btn",
                      disabled: expBusy,
                      onClick: function () {
                        handleExportDownload("md", expChallenge, { sessionId: expSessionId, includeSubagents: expIncSub, includeSystem: expIncSys });
                      },
                    }, "⬇ 下载报告 (.md)"),
                    h("button", {
                      type: "button",
                      className: "mh-btn",
                      disabled: expBusy,
                      onClick: function () {
                        handleExportDownload("json", expChallenge, { sessionId: expSessionId, includeSubagents: expIncSub, includeSystem: expIncSys });
                      },
                    }, "⬇ JSON"),
                  ),
                  h("div", { className: "mh-row" },
                    h("button", {
                      type: "button",
                      className: "mh-btn is-sm",
                      disabled: expBusy,
                      onClick: function () {
                        handleExportSave("all", expChallenge, { sessionId: expSessionId, includeSubagents: expIncSub, includeSystem: expIncSys });
                      },
                    }, expBusy ? "处理中…" : "💾 一键存本地全套比赛包 (.jsonl+.md+.json+SHA256)"),
                    expChallenge && challengeKeyOf(expChallenge)
                      ? h("button", {
                          type: "button",
                          className: "mh-btn is-sm",
                          disabled: expBusy,
                          onClick: function () {
                            handleUploadTranscript(expChallenge, { sessionId: expSessionId, includeSubagents: expIncSub, includeSystem: expIncSys });
                          },
                        }, "☁️ 同步 .md+.jsonl 到网页端")
                      : null,
                  ),
                  expResult
                    ? h("div", { className: "mh-banner is-ok mh-mono", style: { fontSize: "11.5px" } },
                        "✓ 已导出：" + (expResult.reasoningBlocks || 0) + " 推理块 / " + (expResult.subagentCount || 0) + " 子智能体 / " + (expResult.totalTokens || 0) + " tokens" +
                        (expResult.dir ? "\n目录：" + expResult.dir : "") +
                        (expResult.jsonlFilename ? "\n已上传：" + expResult.filename + " + " + expResult.jsonlFilename : "") +
                        (expResult.integrity && expResult.integrity.digest ? "\nSHA256：" + expResult.integrity.digest : ""))
                    : null,
                ),
              ),
            )
          : null,
      );
    }

    /* ---------------- 对话页顶部按钮 + 滑出抽屉 ---------------- */
    function HiveHeaderAction(props) {
      var sessionId = resolveSessionId(props);
      var inputActions = props && props.inputActions ? props.inputActions : null;
      var summary = useHiveSummary(sessionId);

      var openPair = useState(false);
      var open = openPair[0];
      var setOpen = openPair[1];

      var initTabPair = useState("board");
      var initTab = initTabPair[0];
      var setInitTab = initTabPair[1];

      useEffect(function () {
        function onToggle(ev) {
          var detail = (ev && ev.detail) || {};
          if (detail.sessionId && sessionId && detail.sessionId !== sessionId) return;
          if (detail.tab) setInitTab(detail.tab);
          setOpen(function (prev) { return !prev; });
        }
        function onKey(ev) {
          if (ev.key === "Escape") setOpen(false);
        }
        window.addEventListener(DRAWER_EVENT, onToggle);
        window.addEventListener("keydown", onKey);
        return function () {
          window.removeEventListener(DRAWER_EVENT, onToggle);
          window.removeEventListener("keydown", onKey);
        };
      }, [sessionId]);

      var status = summary ? summary.status : "unconfigured";
      var binding = summary && summary.binding ? summary.binding : null;
      var challenges = summary && Array.isArray(summary.challenges) ? summary.challenges : [];
      var activeCount = challenges.filter(function (c) {
        return c && (c.status === "active" || c.status === "pending_flag");
      }).length;

      var chipCls = binding
        ? "is-ok"
        : status === "connected"
          ? "is-info"
          : status === "unconfigured"
            ? "is-warn"
            : status === "disabled"
              ? ""
              : "is-err";
      var dotCls = binding
        ? "is-ok"
        : status === "connected"
          ? "is-info"
          : status === "unconfigured"
            ? "is-warn"
            : status === "disabled"
              ? ""
              : "is-err is-pulse";
      var ap = summary && summary.autopilot ? summary.autopilot : null;
      var apSuffix = ap && ap.enabled ? " · 🤖 " + (ap.activeSlots || []).length + "/" + ap.maxConcurrent : "";
      var chipLabel = (binding
        ? "已加入: " + (binding.challengeName || binding.challengeKey)
        : status === "connected"
          ? "Hive · " + activeCount + " 题"
          : status === "unconfigured"
            ? "Hive 未配置"
            : status === "disabled"
              ? "Hive 已禁用"
              : "Hive 离线") + apSuffix;

      return h(
        React.Fragment,
        null,
        h(
          "button",
          {
            type: "button",
            className: "mh-chip " + chipCls,
            title: "打开本会话的 Muteki Hive 协同面板",
            onClick: function () { setOpen(true); },
          },
          h("span", { className: "mh-dot " + dotCls }),
          h(HoneycombIcon, { size: 13 }),
          h("span", null, chipLabel),
        ),
        open
          ? renderPortal(
              h(
                "div",
                {
                  className: "mh-backdrop",
                  onClick: function (ev) {
                    if (ev.target === ev.currentTarget) setOpen(false);
                  },
                },
                h(
                  "div",
                  { className: "mh-drawer" },
                  h(HiveWorkbench, {
                    sessionId: sessionId,
                    inputActions: inputActions,
                    inDrawer: true,
                    initialTab: initTab,
                    onClose: function () { setOpen(false); },
                  }),
                ),
              ),
            )
          : null,
      );
    }

    /* ---------------- 输入框底部可点击状态胶囊 ---------------- */
    function HiveDockBadge(props) {
      var sessionId = resolveSessionId(props);
      var state = useHiveSummary(sessionId);

      var status = state ? state.status : "unconfigured";
      var binding = state && state.binding ? state.binding : null;
      var challenges = state && Array.isArray(state.challenges) ? state.challenges : [];
      var activeCount = challenges.filter(function (c) {
        return c && (c.status === "active" || c.status === "pending_flag");
      }).length;
      var chipCls = binding
        ? "is-ok"
        : status === "connected"
          ? "is-ok"
          : status === "unconfigured"
            ? "is-warn"
            : status === "disabled"
              ? ""
              : "is-err";
      var dotCls = binding
        ? "is-ok"
        : status === "connected"
          ? "is-ok"
          : status === "unconfigured"
            ? "is-warn"
            : status === "disabled"
              ? ""
              : "is-err is-pulse";
      var ap = state && state.autopilot ? state.autopilot : null;
      var apSuffix = ap && ap.enabled ? " · 🤖 " + (ap.activeSlots || []).length + "/" + ap.maxConcurrent : "";
      var label = (binding
        ? "本会话已加入「" + (binding.challengeName || binding.challengeKey) + "」· 管理"
        : status === "connected"
          ? "Hive 在线 · " + activeCount + " 题活跃 · 点击打开题板"
          : status === "unconfigured"
            ? "Hive 未配置 · 点击设置"
            : status === "disabled"
              ? "Hive 已禁用 · 点击开启"
              : "Hive 离线 · 点击查看") + apSuffix;

      return h(
        "div",
        { className: "mh-dock-wrap" },
        h(
          "button",
          {
            type: "button",
            className: "mh-dock " + chipCls,
            title: "点击展开 Muteki Hive 协同面板",
            onClick: function () {
              emitToggleDrawer(sessionId, status === "unconfigured" ? "settings" : "board");
            },
          },
          h("span", { className: "mh-dot " + dotCls }),
          h("span", null, label),
        ),
      );
    }

    var hostServices = { uiWorkspace: null, layout: null };
    function openSessionInHost(sessionId) {
      try {
        if (hostServices.uiWorkspace && typeof hostServices.uiWorkspace.openSession === "function") {
          hostServices.uiWorkspace.openSession(sessionId);
          return true;
        }
      } catch (e) {}
      try {
        if (hostServices.layout && typeof hostServices.layout.selectPanel === "function") {
          hostServices.layout.selectPanel(null);
        }
      } catch (e) {}
      return false;
    }

    function apply(ctx) {
      try { hostServices.uiWorkspace = ctx.get("uiWorkspace") || null; } catch (e) {}
      try { hostServices.layout = ctx.get("layout") || null; } catch (e) {}
      if (typeof ctx.inject === "function") {
        try {
          ctx.inject(["uiWorkspace"], function (sctx) {
            hostServices.uiWorkspace = sctx.uiWorkspace || hostServices.uiWorkspace;
          });
        } catch (e) {}
        try {
          ctx.inject(["layout"], function (sctx) {
            hostServices.layout = sctx.layout || hostServices.layout;
          });
        } catch (e) {}
      }

      if (typeof ctx.effect === "function") {
        ctx.effect(function () { return installStyles(); }, "dsh-muteki-hive: styles");
      } else {
        installStyles();
      }

      // 1. 对话页顶部按钮 + 滑出抽屉（直接绑定当前会话）
      try {
        ctx.slots.inject("conversation.session.header.actions", function () {
          return ctx.slots.register({
            name: "conversation.session.header.actions",
            id: "muteki-hive-header",
            order: 20,
            inject: function (sid) { return { sessionId: sid }; },
          }, HiveHeaderAction);
        });
      } catch (e) {}

      // 2. 输入框底部可点击胶囊
      try {
        ctx.slots.inject("conversation.input.dock", function () {
          return ctx.slots.register({
            name: "conversation.input.dock",
            id: "muteki-hive-dock",
            order: 35,
            inject: function (sid) { return { sessionId: sid }; },
          }, HiveDockBadge);
        });
      } catch (e) {}

      // 3. 会话内完整标签页工作台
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

      // 4. 侧栏蜂巢图标全局工作台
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
