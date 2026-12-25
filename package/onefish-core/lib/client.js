/**
 * OneFish Core —— DSH 设置页客户端。
 *
 * 页面：概览 / 人格 / 记忆 / 空闲钟 / 工作 / 配置 / 会话 / 组件 / 自检。
 * 用 DSH 提供的 React，由 settings.section slot 注入；所有数据走本机回环 API。
 *
 * 约定：
 * - 每个页签自己负责空状态和出错提示，不让「加载中…」冒充结果；
 * - 写操作成功后一定回读一次服务端状态（不做乐观更新）；
 * - 配置保存后把服务端修正过的字段原样列出来，不假装用户填的都生效了。
 */
window.__ModuleLoader__.load({
  id: "onefish-core",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const { createElement: h, useCallback, useEffect, useState } = React;
    const API = "/dsh-onefish-core/api";

    async function api(path, options = {}) {
      const method = String(options.method || "GET").toUpperCase();
      const hasBody = options.body !== undefined;
      const headers = { accept: "application/json", ...(options.headers || {}) };
      if (method !== "GET") headers["content-type"] = headers["content-type"] || "application/json";
      const init = { ...options, method, headers };
      // 宿主的写接口一律要求 application/json；没有 body 的写操作也要显式给一个空对象，
      // 否则会被 415「写操作必须是 application/json」挡下来。
      if (method !== "GET" && !hasBody) init.body = "{}";
      const res = await fetch(`${API}${path}`, init);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      return data;
    }

    const C = {
      card: { border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "10px", padding: "12px 14px", background: "rgba(127,127,127,.03)" },
      label: { color: "var(--dsw-alias-label-tertiary)", fontSize: "11px" },
      hint: { color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", lineHeight: "16px" },
      input: { background: "transparent", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "6px", color: "var(--dsw-alias-label-primary)", fontSize: "12.5px", padding: "6px 8px", fontFamily: "inherit", width: "100%", boxSizing: "border-box" },
      btn: { background: "#2f6fed", color: "#fff", border: "none", borderRadius: "6px", padding: "6px 12px", cursor: "pointer", fontSize: "12.5px" },
      btn2: { background: "transparent", border: "1px solid var(--dsw-alias-border-l2)", color: "var(--dsw-alias-label-primary)", borderRadius: "6px", padding: "6px 12px", cursor: "pointer", fontSize: "12.5px" },
      btnDanger: { background: "transparent", border: "1px solid var(--dsw-alias-state-error-primary)", color: "var(--dsw-alias-state-error-primary)", borderRadius: "6px", padding: "4px 10px", cursor: "pointer", fontSize: "12px" },
      err: { color: "var(--dsw-alias-state-error-primary)", fontSize: "12px" },
      ok: { color: "#2fbf71", fontSize: "12px" },
      warn: { color: "#c98a1b", fontSize: "12px" },
      grid: { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(220px,1fr))", gap: "10px" },
      paste: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" },
    };

    // ── 小部件 ────────────────────────────────────────────────────
    function Row({ name, value }) {
      return h("div", { style: { display: "flex", justifyContent: "space-between", gap: "12px", padding: "5px 0", borderBottom: ".5px solid var(--dsw-alias-border-l2)", fontSize: "12px" } },
        h("span", { style: { color: "var(--dsw-alias-label-tertiary)", flex: "0 0 auto" } }, name),
        h("span", { style: { textAlign: "right", wordBreak: "break-all" } }, String(value ?? "—")));
    }

    function Empty({ children }) {
      return h("div", { style: { ...C.label, padding: "20px 0", textAlign: "center", lineHeight: "18px" } }, children);
    }

    function Section({ title, desc, children }) {
      return h("div", { style: { ...C.card, marginBottom: "10px" } },
        h("div", { style: { fontWeight: 600, fontSize: "13px" } }, title),
        desc ? h("div", { style: { ...C.hint, marginTop: "3px" } }, desc) : null,
        h("div", { style: { ...C.grid, marginTop: "10px" } }, children));
    }

    function Field({ text, hint, children }) {
      return h("label", { style: { display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" } },
        h("span", { style: C.label }, text),
        children,
        hint ? h("span", { style: C.hint }, hint) : null);
    }

    function numInput(value, onChange, opts = {}) {
      return h("input", {
        ...C.input,
        type: "number",
        value: value === undefined || value === null ? "" : value,
        min: opts.min,
        max: opts.max,
        step: opts.step || 1,
        onChange: (e) => onChange(e.target.value === "" ? "" : Number(e.target.value)),
      });
    }

    function textInput(value, onChange, placeholder) {
      return h("input", { ...C.input, type: "text", value: value || "", placeholder: placeholder || "", onChange: (e) => onChange(e.target.value) });
    }

    function toggle(checked, onChange, text) {
      return h("label", { style: { display: "flex", alignItems: "center", gap: "7px", fontSize: "12.5px", cursor: "pointer" } },
        h("input", { type: "checkbox", checked: checked === true, onChange: (e) => onChange(e.target.checked) }),
        text);
    }

    /** 不可变地写嵌套路径，例如 setPath(draft, "recall.topK", 4)。 */
    function setPath(root, path, value) {
      const [head, ...rest] = String(path).split(".");
      if (rest.length === 0) return { ...(root || {}), [head]: value };
      return { ...(root || {}), [head]: setPath((root || {})[head] || {}, rest.join("."), value) };
    }

    function getPath(root, path) {
      let cur = root;
      for (const key of String(path).split(".")) {
        if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
        cur = cur[key];
      }
      return cur;
    }

    function isPlainObject(value) {
      return Boolean(value) && typeof value === "object" && !Array.isArray(value);
    }

    /** 结构相等：对象键顺序无关，数组顺序有关。dirty 判断用它，避免键顺序制造假 dirty。 */
    function deepEqual(a, b) {
      if (a === b) return true;
      if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
      if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
        return a.every((item, index) => deepEqual(item, b[index]));
      }
      const keysA = Object.keys(a);
      const keysB = Object.keys(b);
      if (keysA.length !== keysB.length) return false;
      return keysA.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
    }

    // ── 配置中心：字段表、分组与纯编辑工具 ─────────────────────────
    // 字段表是配置页的唯一真相；默认值与范围必须和 lib/core/domain/config.js 的
    // DEFAULT_CONFIG / normalize* 一致（test/client-config.test.mjs 逐叶核对）。
    // idleClock 的 7 个叶子由「空闲钟」页签编辑，不在本表重复；components 是动态组件配置，
    // 没有固定叶子，归「组件」页签只读展示，这里不为它硬造字段。
    const F = {
      int(path, label, def, min, max, step, hint, extra = {}) {
        const field = { path, label, hint, type: "int", default: def, min, step, ...extra };
        if (max !== null && max !== undefined) field.max = max;
        return field;
      },
      num(path, label, def, min, max, step, hint, extra = {}) {
        return { path, label, hint, type: "number", default: def, min, max, step, ...extra };
      },
      bool(path, label, def, hint, extra = {}) {
        return { path, label, hint, type: "bool", default: def, ...extra };
      },
      str(path, label, def, hint, extra = {}) {
        return { path, label, hint, type: "string", default: def, ...extra };
      },
      select(path, label, def, options, hint, extra = {}) {
        return { path, label, hint, type: "select", default: def, options, ...extra };
      },
      list(path, label, def, list, hint, extra = {}) {
        return { path, label, hint, type: "list", default: def, list, ...extra };
      },
    };

    // 范围的唯一来源：lib/core/domain/config.js 的 clampInt / clampNumber / normalizeStringList /
    // normalizeWorkModels。step 只是 number 输入框的步进提示，后端不按 step 取整。
    const CONFIG_FIELDS_BASE = [
      // 基础与容量
      F.int("rolloverHour", "日切小时", 4, 0, 23, 1, "每天过了这个整点，日会话与记忆归档算作新的一天。", { unit: "点" }),
      F.str("preset", "主预设", "onefish-core", "OneFish 主会话使用的 DSH preset 名；留空会回退默认值。", { placeholder: "onefish-core" }),
      F.str("titlePrefix", "标题前缀", "OneFish", "日会话与摘要标题使用的前缀；留空会回退默认值。"),
      F.str("workspaceTitle", "工作区标题", "onefish", "日会话所在的 DSH 工作区显示名；留空会回退默认值。"),
      F.str("workspacePath", "工作区路径", "", "日会话落盘到哪个 DSH 工作区；留空使用默认位置。", { placeholder: "留空用默认", wide: true }),
      F.int("bootMaxChars", "开机包总字数上限", 6000, 1000, 12000, 100, "每轮开场注入的上下文总预算；太大挤占模型上下文。", { unit: "字" }),
      F.int("personaMaxChars", "人格卡字数上限", 2000, 200, 6000, 100, "保存人格卡时允许的最大字数。", { unit: "字" }),
      F.int("digestMaxChars", "日摘要字数上限", 1200, 200, 4000, 100, "日终生成摘要时的长度上限。", { unit: "字" }),
      F.int("historyPageMessages", "历史单页消息数", 200, 1, 1000, 1, "会话历史每页加载的消息条数；交给 DSH 会话适配器。", { unit: "条" }),
      F.int("historyMaxPages", "历史最多页数", 50, 1, 200, 1, "历史最多加载多少页；调大能回看更久，也占用更多资源。", { unit: "页" }),
      F.bool("autoConsolidate", "会话归档时自动整理", true, "开启后，日会话归档时自动跑日终整理；关闭就全靠手动。"),
      F.bool("consolidateOnBootstrap", "启动时补整理", true, "开启后，插件启动会补整理昨天尚未整理的日会话。"),
      F.bool("timestamp.enabled", "注入当前时间", true, "每轮给模型注入当前时间戳；关闭后模型不知道现在几点。"),
      // 开机包
      F.bool("bootMemory.enabled", "启用开机包记忆池", true, "每轮开场注入【长期记忆】单块（core + active 合成一个池）。"),
      F.int("bootMemory.maxItems", "开机包记忆池条数上限", 22, 1, 200, 1, "开机包记忆池最多选入多少条。", { unit: "条" }),
      F.int("bootMemory.maxChars", "开机包记忆池字数上限", 2700, 100, 100000, 100, "开机包记忆池的总字数预算。", { unit: "字" }),
      F.bool("bootMemory.topicDedupe", "同 topic 去重", true, "五类稳定事实（canon / preference / commitment / open_loop / decision）同 topic 只保留现行版。"),
      // 每轮召回
      F.bool("recall.enabled", "启用每轮自动召回", true, "每轮对话自动检索并注入相关记忆；关闭后不再自动召回。"),
      F.select("recall.mode", "召回运行模式", "enforce", [
        { value: "enforce", label: "enforce · 注入召回结果" },
        { value: "shadow", label: "shadow · 只记录，不注入" },
        { value: "off", label: "off · 关闭召回" },
      ], "enforce 真正注入；shadow 只记录本来会选什么；off 关闭每轮自动召回。"),
      F.int("recall.topK", "每轮最多召回条数", 3, 1, 6, 1, "每轮自动召回最多注入几条记忆。", { unit: "条" }),
      F.int("recall.maxChars", "召回整段字数上限", 600, 100, 4000, 50, "所有召回条目合计的字符预算。", { unit: "字" }),
      F.int("recall.maxItemChars", "单条召回最多字数", 1200, 100, 8000, 50, "每条被召回记忆展示时最多保留多少字，超出截断。", { unit: "字" }),
      F.int("recall.timeoutMs", "召回检索超时", 600, 100, 5000, 50, "检索超过这个时间就放弃本轮召回，安静跳过，不阻塞对话。", { unit: "毫秒" }),
      F.int("recall.maxQueryChars", "查询文本最大长度", 800, 100, 4000, 50, "当前用户消息超过这个长度时，只用前这么多字参与召回检索。", { unit: "字" }),
      F.int("recall.minContentChars", "参与召回的最短正文", 3, 1, 200, 1, "正文短于这个字数的记忆不参与自动召回（避免“嗯”“好”这类内容）。", { unit: "字" }),
      F.list("recall.socialWords", "社交句词表", [
        "早上好", "早安", "你好", "在吗", "晚上好", "晚安", "嗯", "哦", "好", "好的",
        "行", "可以", "收到", "谢谢", "哈哈", "没问题",
      ], { maxItems: 80, maxChars: 40 }, "整句只由这些词和语气词组成时视为社交句，硬跳过召回。", { placeholder: "用逗号或换行分隔，例如：早上好, 你好, 在吗", wide: true }),
      F.list("recall.addressWords", "称呼词", [], { maxItems: 80, maxChars: 40 }, "角色名会自动带入；这里补充常用昵称或称呼词，避免把称呼当召回证据。", { placeholder: "留空；用逗号或换行分隔，例如：鱼鱼, 咕咕", wide: true }),
      F.list("recall.socialParticles", "语气词", ["呀", "啊", "呢", "吧", "啦", "嘛", "哈", "哟", "喔"], { maxItems: 80, maxChars: 10 }, "判断社交句时忽略的语气词，不参与召回检索。", { placeholder: "用逗号或换行分隔，例如：呀, 啊, 呢", wide: true }),
      F.int("recall.socialMaxChars", "社交句最大长度", 20, 1, 200, 1, "整句长度不超过此值且只含社交词/语气词时，按社交句跳过召回。", { unit: "字" }),
      F.int("recall.contextTurns", "召回查询上下文轮数", 2, 0, 10, 1, "生成召回查询时带上前面多少轮对话；0 表示只看当前消息。", { unit: "轮" }),
      F.int("recall.contextMaxChars", "召回上下文最大字数", 300, 20, 4000, 10, "拼进召回查询的上下文总字数上限。", { unit: "字" }),
      F.num("recall.semanticMinCos", "纯语义召回门槛", 0.72, 0, 1, 0.01, "语义相似度（cosine）低于此值不选入召回；越大越严格。"),
      F.num("recall.dualChannelSemanticMinCos", "双通道语义下限", 0.55, 0, 1, 0.01, "词面 + 语义双通道都命中时，语义分仍不得低于此值。"),
      F.num("recall.lexicalMinScore", "词面召回门槛", 0.55, 0, 1, 0.01, "词面匹配分（IDF 加权）低于此值不算命中。"),
      F.num("recall.topicMatchMinSemantic", "topic 命中时的语义下限", 0.67, 0, 1, 0.01, "通过 topic 命中候选时，语义分至少达到此值才收下。"),
      F.int("recall.semanticGuardMinAnchors", "纯语义门的锚点数下限", 2, 0, 50, 1, "纯语义通道要求命中至少这么多锚点；与「词面下限」二选一满足即可，0 表示关闭锚点这一侧。", { unit: "个" }),
      F.num("recall.semanticGuardMinLexical", "纯语义门的词面下限", 0.15, 0, 1, 0.01, "纯语义通道的另一道护栏：词面分达到此值也可放行，与锚点数二选一。"),
      F.num("recall.topicMatchTagMaxShare", "泛化 tag 出现率上限", 0.05, 0, 1, 0.01, "某个 tag 在 active core+active 池中的出现率超过此值时，不再作为 topicMatch 证据；1 表示不启用该过滤。"),
      F.num("recall.lexicalOnlyMinScore", "向量缺失时的词面门槛", 0.65, 0, 1, 0.01, "向量通道不可用、只能靠词面召回时使用的更严格门槛。"),
      F.bool("recall.excludeBootMemory", "排除开机包已注入条目", true, "已经出现在本轮开机包里的记忆，本会话不再重复召回。"),
      F.int("recall.repeatCooldownTurns", "同一记忆重复冷却轮数", 12, 0, 1000, 1, "同一条记忆被召回后，至少隔这么多轮才会再次召回；0 表示不冷却。", { unit: "轮" }),
      F.bool("recall.skipFirstTurn", "首轮不召回", true, "每个会话的第一轮不自动召回，避免开场就塞记忆。"),
      F.list("recall.skipPrefixes", "跳过召回的前缀", ["【空闲】", "【开机包】", "【记忆召回】"], { maxItems: 10, maxChars: 60 }, "当前消息以这些前缀开头时直接跳过本轮召回，例如系统注入块。", { placeholder: "例如：【空闲】, 【开机包】, 【记忆召回】", wide: true }),
      F.num("recall.worklogBoost", "工作记录条目附加分", -0.05, -1, 1, 0.01, "工作记录类记忆在排序分上的附加分；负数降低优先级，不会越过证据门。"),
      // 写入前候选
      F.bool("writePreflight.enabled", "启用写前候选工具", true, "提供只读的 memory_preflight 工具，写记忆前先看相似旧条和同 topic 历史。"),
      F.int("writePreflight.limit", "每类候选条数上限", 20, 1, 100, 1, "语义、词面、topic 历史每类最多返回多少条候选。", { unit: "条" }),
      F.num("writePreflight.minSemantic", "写前候选语义门槛", 0.55, 0, 1, 0.01, "相似候选的语义 cosine 低于此值不列出。"),
      F.num("writePreflight.minLexical", "写前候选词面门槛", 0.4, 0, 1, 0.01, "相似候选的词面分低于此值不列出。"),
      F.bool("writePreflight.includeTopicHistory", "包含同 topic 历史", true, "写前候选里附上同 topic 已失效 / 被取代的旧条历史。"),
      F.int("writePreflight.timeoutMs", "写前候选检索超时", 2000, 100, 30000, 100, "相似候选检索超过这个时间就尽量返回已完成的部分，不阻塞写入。", { unit: "毫秒" }),
      F.int("writePreflight.maxChars", "写前候选总字数上限", 12000, 100, 200000, 500, "memory_preflight 返回候选的总字数预算。", { unit: "字" }),
      // 记忆容量与相似门禁
      F.int("memory.activeMaxEntries", "active 层条数配额", 1200, 1, 10000000, 100, "active 记忆最多保留多少条；超出后新写入会被配额门禁挡住。", { unit: "条" }),
      F.int("memory.activeMaxChars", "active 层字数配额", 240000, 1, 100000000, 1000, "active 记忆正文总字数最多多少；超出后新写入会被配额门禁挡住。", { unit: "字" }),
      F.int("memory.systemHalfLifeDays", "系统条目固定半衰期", 365, -1, null, 1, "worklog 等系统条目的半衰期天数：正整数，或 -1 表示永不衰减；0 或其他非正整数会回退默认 365。", { unit: "天", rangeText: "正整数或 -1（-1 = 永不衰减）" }),
      F.int("memory.similarity.topK", "写入相似候选条数", 5, 1, 30, 1, "写入 / update / supersede 判定时，每通道最多取多少条相似候选。", { unit: "条" }),
      F.num("memory.similarity.vectorMinCos", "写入判定语义门槛", 0.62, 0, 1, 0.01, "向量相似 cosine 低于此值不算相似候选。"),
      F.num("memory.similarity.lexicalMinScore", "写入判定词面门槛", 0.5, 0, 1, 0.01, "词面相似分低于此值不算相似候选。"),
      F.int("memory.retrieval.candidateK", "共享候选引擎每通道上限", 20, 1, 200, 1, "共享检索每通道（向量 / 词面 / topic）最多取多少条候选，再交给各用途筛选。", { unit: "条" }),
      F.select("memory.writeGate.updateSupersede", "正文变更写入闸门", "enforce", [
        { value: "enforce", label: "enforce · 命中候选即拦截" },
        { value: "shadow", label: "shadow · 只记录，不拦截" },
        { value: "off", label: "off · 关闭门禁" },
      ], "控制 update / supersede 改正文前的相似候选门禁；只影响这两类正文变更。"),
      // 整理批量与质量
      F.int("memory.reviewBatchLimit", "每批到期复审条数", 20, 1, 200, 1, "每批最多交付多少条到期的复审项（按到期时间排序）。", { unit: "条" }),
      F.int("memory.manifestTopicLimit", "整理清单 topic 候选上限", 40, 1, 500, 1, "整理清单里既有 topic 候选最多列多少条。", { unit: "条" }),
      F.int("memory.manifestRelatedLimit", "整理清单相关旧条上限", 30, 1, 200, 1, "整理清单里相关旧条最多列多少条。", { unit: "条" }),
      F.int("memory.manifestDuplicateLimit", "整理清单重复/冲突候选上限", 20, 1, 200, 1, "整理清单里重复或冲突候选最多列多少条。", { unit: "条" }),
      F.int("memory.applyMaxOps", "单次 apply_ops 最大条数", 50, 1, 200, 1, "一次 memory_apply_ops 最多接受多少条操作。", { unit: "条" }),
      F.int("memory.consolidation.completionTimeoutMs", "日摘要补全超时", 600000, 60000, 1800000, 1000, "日终摘要那一次模型补全的超时；分类、结论与整理分身的超时不受此项影响。", { unit: "毫秒" }),
      F.int("memory.quality.periodDays", "新 topic / 拒绝统计窗口", 0, 0, 3650, 1, "质量报告统计新 topic 与同 topic 拒绝的时间窗口（天）；0 = 全部历史。日终报告固定按当天 1 天。", { unit: "天" }),
      F.int("memory.quality.duplicateSeedLimit", "近重复向量抽样上限", 12, 0, 200, 1, "用向量找近重复时最多抽多少条 active 作为种子；0 = 只用词面粗筛、不跑向量。", { unit: "条" }),
      F.int("memory.quality.duplicateListLimit", "明细列表条数上限", 20, 1, 200, 1, "质量报告里近重复、冲突等明细最多列多少条。", { unit: "条" }),
      F.int("memory.quality.warnNearDuplicateStrong", "近重复（强）告警阈值", 100, 0, 10000000, 1, "强近重复的条数超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      F.int("memory.quality.warnNearDuplicateWeak", "近重复（弱）告警阈值", 200, 0, 10000000, 1, "弱近重复的条数超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      F.int("memory.quality.warnNewTopics", "新增 topic 数告警阈值", 100, 0, 10000000, 1, "统计窗口内新 topic 数超过此阈值时告警（0 = 不告警）。", { unit: "个" }),
      F.int("memory.quality.warnSameTopicRejected", "同 topic 候选被拒告警阈值", 50, 0, 10000000, 1, "同 topic 候选被拒次数超过此阈值时告警（0 = 不告警）。", { unit: "次" }),
      F.int("memory.quality.warnConflicts", "同 topic 冲突组告警阈值", 10, 0, 10000000, 1, "五类稳定事实中同 topic 冲突组数量超过此阈值时告警（0 = 不告警）。", { unit: "组" }),
      F.int("memory.quality.warnOverdueOpenLoops", "超期未闭合事项告警阈值", 50, 0, 10000000, 1, "超期 open_loop 总数（含缺 reviewAt）超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      F.int("memory.quality.warnMissingReviewAt", "缺 reviewAt 的未闭合事项阈值", 10, 0, 10000000, 1, "open_loop 缺少 reviewAt 的数量超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      F.num("memory.quality.warnActiveEntryRatio", "active 条数配额占比阈值", 0.9, 0, 1, 0.01, "active 条数占条数配额的比例超过此阈值时告警（0–1）。"),
      F.num("memory.quality.warnActiveCharRatio", "active 字数配额占比阈值", 0.9, 0, 1, 0.01, "active 字数占字数配额的比例超过此阈值时告警（0–1）。"),
      F.int("memory.quality.warnReviewDue", "复审到期数量阈值", 100, 0, 10000000, 1, "已到复审时间的记忆条数超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      F.int("memory.quality.warnDormant", "休眠记忆数量阈值", 500, 0, 10000000, 1, "状态为 dormant 的记忆条数超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      F.int("memory.quality.warnPending", "待主人裁决数量阈值", 20, 0, 10000000, 1, "等待主人裁决的 pending 项数量超过此阈值时告警（0 = 不告警）。", { unit: "条" }),
      // 工作会话
      F.bool("work.enabled", "启用工作会话工具", true, "关闭后 OneFish 看不到 work_* 派工工具（只保留 work_log），也不能再派工。"),
      F.str("work.preset", "工作会话预设", "onefish-work", "派出的工作会话使用的 DSH preset 名；留空回退默认。只影响之后新建的工作会话。", { placeholder: "onefish-work" }),
      F.str("work.defaultCwd", "默认工作目录", "", "work_start 未指定 cwd 时的默认目录；留空使用 ~/.dsh/OneFish-work（不存在会自动创建）。", { placeholder: "留空 = ~/.dsh/OneFish-work", wide: true }),
      F.int("work.maxActive", "最多并行工作会话数", 2, 1, 5, 1, "同时允许活跃的工作会话数量上限。", { unit: "个" }),
      F.int("work.resultMaxChars", "默认结果返回字数", 1200, 200, 4000, 100, "完成通知、work_status 等返回助手输出时的默认截断字数；完整输出仍会落盘。", { unit: "字" }),
      F.int("work.waitMaxMs", "work_status 最长等待", 90000, 5000, 90000, 1000, "work_status 传入 waitMs 时允许等待的上限（实际等待取 min(请求值, 此值)）。", { unit: "毫秒" }),
      F.bool("work.notifyOwner", "完成后通知主人", true, "工作会话一个 turn 结束后，把结果摘要 followup 通知当前日会话；关掉后不主动通知。"),
      F.str("work.defaultModel", "默认模型", "", "work_start 未指定模型时使用的兜底：从当前 work.models 的档位名（quick / deep 等）里选；留空跟随全局默认模型。选非档位名会按精确模型 id 处理，需要同时提供 provider。", { placeholder: "留空 = 跟随全局默认模型", wide: true }),
      // 向量模型
      F.str("embedding.runtimeDir", "向量运行时目录", "", "ONNX 嵌入运行时目录；留空按 DSH 缓存目录等默认位置查找（首选 ~/.dsh/cache/onefish/runtime/onnx-embed）。", { placeholder: "留空 = 默认缓存目录", wide: true }),
      F.str("embedding.modelDir", "向量模型目录", "", "嵌入模型目录（含 model.onnx / vocab.txt / tokenizer_config.json）；留空使用运行时目录下的 model。", { placeholder: "留空 = <运行时目录>/model", wide: true }),
    ];

    const CONFIG_MAP_SPECS = [
      {
        path: "recall.kindBoost",
        shortLabel: "召回 kind 加权",
        title: "按记忆 kind 加权（kindBoost）",
        desc: "排序分上的 kind 附加权重：0–1，越大越靠前；只影响排序，不越过证据门。默认键固定保留，可增删自定义键；清空一个自定义键即删除该键。",
        min: 0, max: 1, step: 0.01, newValue: 0,
        addPlaceholder: "新增 kind，例如 preference",
        keys: [
          { key: "commitment", label: "承诺", default: 0.05 },
          { key: "open_loop", label: "未闭合事项", default: 0.05 },
        ],
      },
      {
        path: "bootMemory.priorityByTopicCategory",
        shortLabel: "开机包 topic 优先级",
        title: "按 topicCategory 的优先级（priorityByTopicCategory）",
        desc: "开机包选记忆时按 topicCategory 取权重：0–1，越大越先入选。默认键由服务端固定保留并自动补齐，可追加自定义键；删除只对自定义键生效。",
        min: 0, max: 1, step: 0.01, newValue: 0.5,
        addPlaceholder: "新增 topicCategory，例如 project",
        keys: [
          { key: "commitment", label: "承诺", default: 1.0 },
          { key: "open_loop", label: "未闭合事项", default: 1.0 },
          { key: "canon", label: "设定 / 正典", default: 0.8 },
          { key: "preference", label: "偏好", default: 0.8 },
          { key: "decision", label: "决定", default: 0.8 },
          { key: "fact", label: "事实", default: 0.6 },
          { key: "relation", label: "关系", default: 0.5 },
          { key: "event", label: "事件", default: 0.5 },
          { key: "emotion", label: "情绪", default: 0.5 },
          { key: "scenario", label: "场景", default: 0.5 },
          { key: "meme", label: "梗", default: 0.4 },
          { key: "slang", label: "黑话", default: 0.4 },
          { key: "other", label: "其他", default: 0.4 },
        ],
      },
      {
        path: "bootMemory.priorityByKindFallback",
        shortLabel: "开机包 kind 兜底优先级",
        title: "按 kind 的兜底优先级（priorityByKindFallback）",
        desc: "没有命中 topicCategory 时按 kind 取兜底权重：0–1，越大越先入选。默认键由服务端固定保留并自动补齐，可追加自定义键。",
        min: 0, max: 1, step: 0.01, newValue: 0.5,
        addPlaceholder: "新增 kind，例如 project",
        keys: [
          { key: "commitment", label: "承诺", default: 1.0 },
          { key: "open_loop", label: "未闭合事项", default: 1.0 },
          { key: "preference", label: "偏好", default: 0.8 },
          { key: "fact", label: "事实", default: 0.6 },
          { key: "relation", label: "关系", default: 0.5 },
          { key: "meme", label: "梗", default: 0.4 },
          { key: "slang", label: "黑话", default: 0.4 },
          { key: "sticker", label: "表情", default: 0.4 },
          { key: "other", label: "其他", default: 0.4 },
        ],
      },
    ];

    const CONFIG_MAPS = CONFIG_MAP_SPECS.map((spec) => ({
      ...spec,
      defaultKeys: spec.keys.map((item) => item.key),
      keyDefaults: Object.fromEntries(spec.keys.map((item) => [item.key, item.default])),
    }));
    const CONFIG_MAP_BY_PATH = Object.fromEntries(CONFIG_MAPS.map((map) => [map.path, map]));
    const CONFIG_MAP_FIELDS = CONFIG_MAP_SPECS.flatMap((spec) => spec.keys.map((item) => ({
      path: `${spec.path}.${item.key}`,
      label: `${spec.shortLabel} · ${item.label}`,
      hint: spec.desc,
      type: "number",
      default: item.default,
      min: spec.min,
      max: spec.max,
      step: spec.step,
      inMap: spec.path,
      mapKey: item.key,
    })));

    const WORK_MODEL_PROPS = [
      { prop: "provider", label: "提供方 Provider", hint: "从 DSH 当前实际可用的提供方里下拉选择；旧配置值不在目录时会标为「当前配置」，不会自动改值或丢失。" },
      { prop: "model", label: "模型 Model", hint: "下拉选项来自所选提供方在 DSH 目录里的模型；改提供方后，不在新提供方目录里的模型会清空待选（同 id 存在则保留）。" },
      { prop: "reasoningEffort", label: "思考档位 reasoningEffort", hint: "可选；选项来自该模型在 DSH 目录里的思考档位。选「不指定」时配置里省略 reasoningEffort。" },
    ];
    const WORK_MODEL_DEFAULT_TIERS = [
      { name: "quick", provider: "opencode-go", model: "glm-5.3-flash", reasoningEffort: "low" },
      { name: "deep", provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "max" },
    ];
    const CONFIG_WORK_MODELS = {
      path: "work.models",
      title: "模型档位（work.models）",
      desc: "work_start 的 model 按档位名取一组 { provider, model, reasoningEffort }。三项都从 DSH 当前实际可用的模型目录下拉选择；reasoningEffort 选「不指定」时省略该项。最多 8 个档位；可新增自定义档位、删除不再用的档位。旧配置里已下架的值会标注为「当前配置」，不会自动改值。",
      max: 8,
      props: WORK_MODEL_PROPS,
      defaultTiers: WORK_MODEL_DEFAULT_TIERS,
      newNamePlaceholder: "新档位名，例如 quick / deep",
    };
    const CONFIG_WORK_MODEL_FIELDS = WORK_MODEL_DEFAULT_TIERS.flatMap((tier) => WORK_MODEL_PROPS.map((prop) => ({
      path: `work.models.${tier.name}.${prop.prop}`,
      label: `工作档位 ${tier.name} · ${prop.label}`,
      hint: prop.hint,
      type: "string",
      default: tier[prop.prop],
      inWorkModels: true,
    })));

    const CONFIG_FIELDS = [...CONFIG_FIELDS_BASE, ...CONFIG_MAP_FIELDS, ...CONFIG_WORK_MODEL_FIELDS];
    const CONFIG_FIELD_BY_PATH = Object.fromEntries(CONFIG_FIELDS.map((field) => [field.path, field]));

    const CONFIG_GROUPS = [
      {
        id: "basic",
        title: "基础与容量",
        desc: "日切、工作区、标题与上下文 / 历史容量，以及整理与时间戳开关。",
        sections: [
          { id: "basic-day", title: "日切与工作区", desc: "日切决定归档归属，工作区决定日会话落在哪里。", fields: ["rolloverHour", "preset", "titlePrefix", "workspaceTitle", "workspacePath"] },
          { id: "basic-capacity", title: "容量、历史与整理", desc: "各项字数 / 页数预算，以及自动整理和时间戳开关。", fields: ["bootMaxChars", "personaMaxChars", "digestMaxChars", "historyPageMessages", "historyMaxPages", "autoConsolidate", "consolidateOnBootstrap", "timestamp.enabled"] },
        ],
      },
      {
        id: "boot",
        title: "开机包",
        desc: "会话开始时注入的记忆池与排序权重。",
        sections: [
          { id: "boot-main", title: "开机包与记忆池", desc: "把 core + active 记忆合成一个池、单块【长期记忆】注入；条数与字数是两条上限。", fields: ["bootMemory.enabled", "bootMemory.maxItems", "bootMemory.maxChars", "bootMemory.topicDedupe"] },
          { id: "boot-topic-priority", title: "优先级：topicCategory", fields: [], maps: ["bootMemory.priorityByTopicCategory"] },
          { id: "boot-kind-priority", title: "兜底优先级：kind", fields: [], maps: ["bootMemory.priorityByKindFallback"] },
        ],
      },
      {
        id: "recall",
        title: "每轮召回",
        desc: "每轮从长期记忆里挑选与当前话语相关的片段；宁可少，不要噪声。",
        sections: [
          { id: "recall-main", title: "开关与总预算", desc: "先看开关、模式和总预算，再看证据门。", fields: ["recall.enabled", "recall.mode", "recall.topK", "recall.maxChars", "recall.maxItemChars", "recall.timeoutMs", "recall.maxQueryChars", "recall.minContentChars"] },
          { id: "recall-gate", title: "证据门与阈值", desc: "语义余弦与词面分都是 0–1；纯语义通道还需要锚点数或词面分任一护栏达标。阈值越高越严格。", fields: ["recall.semanticMinCos", "recall.dualChannelSemanticMinCos", "recall.lexicalMinScore", "recall.topicMatchMinSemantic", "recall.semanticGuardMinAnchors", "recall.semanticGuardMinLexical", "recall.topicMatchTagMaxShare", "recall.lexicalOnlyMinScore"] },
          { id: "recall-query", title: "查询、社交过滤与上下文", desc: "社交句和指定前缀会直接跳过召回；词表用逗号或换行分隔，失焦后会把显示整理成标准逗号列表。", fields: ["recall.socialWords", "recall.addressWords", "recall.socialParticles", "recall.socialMaxChars", "recall.contextTurns", "recall.contextMaxChars", "recall.excludeBootMemory", "recall.skipPrefixes", "recall.skipFirstTurn", "recall.repeatCooldownTurns"] },
          { id: "recall-boost", title: "记忆类型加权", desc: "只影响排序分，不越过证据门；kindBoost 默认键固定，可增删自定义键。", fields: ["recall.worklogBoost"], maps: ["recall.kindBoost"] },
        ],
      },
      {
        id: "memory",
        title: "写入与记忆",
        desc: "写入前候选、active 层容量、相似候选与写入闸门。",
        sections: [
          { id: "write-preflight", title: "写前候选（memory_preflight）", desc: "只读候选，帮模型在写入前看到相似旧条与同 topic 历史。", fields: ["writePreflight.enabled", "writePreflight.limit", "writePreflight.minSemantic", "writePreflight.minLexical", "writePreflight.includeTopicHistory", "writePreflight.timeoutMs", "writePreflight.maxChars"] },
          { id: "memory-quota", title: "active 层容量与系统半衰期", desc: "active 层有总条数与总字数配额；worklog 等系统条目用固定半衰期，不交给模型判。", fields: ["memory.activeMaxEntries", "memory.activeMaxChars", "memory.systemHalfLifeDays"] },
          { id: "memory-gates", title: "相似候选与写入闸门", desc: "相似候选用于写入判定；updateSupersede 只控制修改正文的 update / supersede。", fields: ["memory.similarity.topK", "memory.similarity.vectorMinCos", "memory.similarity.lexicalMinScore", "memory.retrieval.candidateK", "memory.writeGate.updateSupersede"] },
        ],
      },
      {
        id: "quality",
        title: "日终整理与质量",
        desc: "清单驱动整理的批量上限、日终补全超时，以及质量报告的取样与告警阈值。",
        sections: [
          { id: "quality-limits", title: "整理批量与日终补全", desc: "每批整理入口的条数上限，以及日终摘要补全超时。", fields: ["memory.reviewBatchLimit", "memory.manifestTopicLimit", "memory.manifestRelatedLimit", "memory.manifestDuplicateLimit", "memory.applyMaxOps", "memory.consolidation.completionTimeoutMs"] },
          { id: "quality-window", title: "质量报告：统计窗口与取样", desc: "质量报告只读、只告警；窗口与取样只影响统计口径，不自动清理、合并或改状态。", fields: ["memory.quality.periodDays", "memory.quality.duplicateSeedLimit", "memory.quality.duplicateListLimit"] },
          { id: "quality-thresholds", title: "质量报告：告警阈值", desc: "指标超过阈值才告警；计数类阈值设为 0 表示不告警。比例阈值是 0–1 的占比。", fields: ["memory.quality.warnNearDuplicateStrong", "memory.quality.warnNearDuplicateWeak", "memory.quality.warnNewTopics", "memory.quality.warnSameTopicRejected", "memory.quality.warnConflicts", "memory.quality.warnOverdueOpenLoops", "memory.quality.warnMissingReviewAt", "memory.quality.warnActiveEntryRatio", "memory.quality.warnActiveCharRatio", "memory.quality.warnReviewDue", "memory.quality.warnDormant", "memory.quality.warnPending"] },
        ],
      },
      {
        id: "embedding",
        title: "向量模型",
        desc: "本地 ONNX 嵌入模型与运行时缓存目录；留空使用默认路径。",
        sections: [
          { id: "embedding-main", title: "向量模型与缓存目录", fields: ["embedding.runtimeDir", "embedding.modelDir"] },
        ],
      },
    ];
    const CONFIG_GROUP_BY_ID = Object.fromEntries(CONFIG_GROUPS.map((group) => [group.id, group]));

    // 工作页（独立顶层页签）承载 work 全量：8 个派工/会话参数 + work.models 默认 quick/deep 的 6 个属性。
    const WORK_PAGE_SECTIONS = [
      {
        id: "work-main",
        title: "派工与会话",
        desc: "控制工作会话的启用、预设、目录、并行数、结果长度、等待上限、通知与默认模型。",
        fields: ["work.enabled", "work.preset", "work.defaultCwd", "work.maxActive", "work.resultMaxChars", "work.waitMaxMs", "work.notifyOwner", "work.defaultModel"],
      },
      {
        id: "work-models",
        title: "模型档位（work.models）",
        desc: CONFIG_WORK_MODELS.desc,
        fields: [],
        models: true,
      },
    ];
    const WORK_FIELDS = CONFIG_FIELDS.filter((field) => field.path.startsWith("work."));

    function configGroupStaticCount(group) {
      let count = 0;
      for (const section of group.sections || []) {
        count += (section.fields || []).length;
        for (const mapPath of section.maps || []) count += (CONFIG_MAP_BY_PATH[mapPath]?.keys.length || 0);
      }
      return count;
    }
    const CONFIG_GROUP_COUNTS = Object.fromEntries(CONFIG_GROUPS.map((group) => [group.id, configGroupStaticCount(group)]));
    const CONFIG_CENTER_FIELD_COUNT = Object.values(CONFIG_GROUP_COUNTS).reduce((sum, count) => sum + count, 0);
    const WORK_FIELD_COUNT = WORK_FIELDS.length;
    const IDLE_FIELD_COUNT = 7;

    // 服务端 applied.live / applied.restart 返回的是顶层 key，这里换成中文。
    const CONFIG_TOP_LEVEL_LABELS = {
      timestamp: "时间戳",
      recall: "每轮召回",
      bootMemory: "开机包",
      writePreflight: "写前候选",
      embedding: "向量模型",
      idleClock: "空闲钟",
      components: "组件",
      memory: "记忆（memory）",
      work: "工作会话",
    };

    // ── 配置编辑纯函数（数组草稿 / 模型档位 / 保存补丁） ─────────────
    function parseListInput(text) {
      const raw = text === undefined || text === null ? "" : String(text);
      return raw.split(/[,，\r\n]+/).map((item) => item.trim()).filter((item) => item.length > 0);
    }

    function formatListInput(value) {
      if (!Array.isArray(value)) return "";
      return value.map((item) => String(item ?? "")).filter((text) => text.trim().length > 0).join(", ");
    }

    function updateListDraft(drafts, path, raw) {
      const base = isPlainObject(drafts) ? drafts : {};
      return { ...base, [path]: raw === undefined || raw === null ? "" : String(raw) };
    }

    function clearListDraft(drafts, path) {
      if (!isPlainObject(drafts) || !Object.prototype.hasOwnProperty.call(drafts, path)) return isPlainObject(drafts) ? drafts : {};
      const next = { ...drafts };
      delete next[path];
      return next;
    }

    function getListInputValue(drafts, path, value) {
      if (isPlainObject(drafts) && Object.prototype.hasOwnProperty.call(drafts, path)) return String(drafts[path] ?? "");
      return formatListInput(value);
    }

    /** 对应 normalizeWorkModels：档位名 trim、重名/空名/超过 8 个不添加；新档位从空 provider/model 开始。 */
    function addWorkModel(models, rawName, max = 8) {
      const current = isPlainObject(models) ? models : {};
      const name = String(rawName ?? "").trim();
      if (!name) return { ok: false, reason: "empty", models: current };
      if (Object.prototype.hasOwnProperty.call(current, name)) return { ok: false, reason: "duplicate", models: current };
      if (Object.keys(current).length >= max) return { ok: false, reason: "limit", models: current };
      return { ok: true, reason: "", models: { ...current, [name]: { provider: "", model: "" } } };
    }

    function removeWorkModel(models, name) {
      const current = isPlainObject(models) ? models : {};
      if (!Object.prototype.hasOwnProperty.call(current, name)) return current;
      const next = { ...current };
      delete next[name];
      return next;
    }

    /** 空/纯空白的 reasoningEffort 直接删掉 key，和服务端 normalizeWorkModels 的“空 effort 省略”一致。 */
    function setWorkModelField(models, name, prop, raw) {
      const current = isPlainObject(models) ? models : {};
      if (!Object.prototype.hasOwnProperty.call(current, name)) return current;
      if (prop !== "provider" && prop !== "model" && prop !== "reasoningEffort") return current;
      const entry = { ...(isPlainObject(current[name]) ? current[name] : {}) };
      if (prop === "reasoningEffort") {
        if (String(raw ?? "").trim() === "") delete entry.reasoningEffort;
        else entry.reasoningEffort = raw;
      } else {
        entry[prop] = raw;
      }
      return { ...current, [name]: entry };
    }

    /** 保存一次仍是一个动作；POST body 只带顶层有变化的段，服务端按补丁归一化并回报 applied/warnings。 */
    function buildConfigPatch(saved, draft) {
      const before = isPlainObject(saved) ? saved : {};
      const after = isPlainObject(draft) ? draft : {};
      const patch = {};
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const key of keys) {
        if (!deepEqual(before[key], after[key])) patch[key] = after[key];
      }
      return patch;
    }

    function isConfigDirty(saved, draft) {
      return !deepEqual(saved, draft);
    }

    function formatWarningValue(value) {
      if (value === undefined) return "（未保留）";
      if (value === null) return "null";
      if (Array.isArray(value)) return value.length ? `[${value.map((item) => String(item)).join("、")}]` : "（空数组）";
      if (typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) return parsed.length ? `[${parsed.map((item) => String(item)).join("、")}]` : "（空数组）";
            if (parsed && typeof parsed === "object") return trimmed;
          } catch {}
        }
        return `“${value}”`;
      }
      if (typeof value === "boolean") return value ? "开" : "关";
      return String(value);
    }

    function configPathLabel(path) {
      const key = String(path ?? "");
      if (CONFIG_FIELD_BY_PATH[key]) return CONFIG_FIELD_BY_PATH[key].label;
      const modelMatch = key.match(/^work\.models\.(.+)\.(provider|model|reasoningEffort)$/);
      if (modelMatch) {
        const prop = WORK_MODEL_PROPS.find((item) => item.prop === modelMatch[2]);
        return `工作档位 ${modelMatch[1]} · ${prop ? prop.label : modelMatch[2]}`;
      }
      return "未识别的配置项";
    }

    function configTopLevelLabel(key) {
      if (CONFIG_TOP_LEVEL_LABELS[key]) return CONFIG_TOP_LEVEL_LABELS[key];
      if (CONFIG_FIELD_BY_PATH[key]) return CONFIG_FIELD_BY_PATH[key].label;
      return String(key);
    }

    /** 把服务端 applied 的顶层 key 数组变中文提示；live 与 restart 分开，不把需重启的写成即时生效。 */
    function describeConfigApplied(applied) {
      const live = Array.from(new Set((Array.isArray(applied?.live) ? applied.live : []).map(configTopLevelLabel)));
      const restart = Array.from(new Set((Array.isArray(applied?.restart) ? applied.restart : []).map(configTopLevelLabel)));
      const parts = [];
      if (live.length) parts.push(`已立即生效：${live.join("、")}`);
      if (restart.length) parts.push(`需重启插件后生效：${restart.join("、")}`);
      return { live, restart, text: parts.join("；") };
    }

    function configFieldMetaText(field) {
      const def = field.type === "bool"
        ? `默认 ${field.default === false ? "关" : "开"}`
        : field.type === "list"
          ? (field.default.length ? `默认 ${field.default.length} 项` : "默认空")
          : field.type === "string"
            ? (field.default === "" ? "默认留空" : `默认 “${field.default}”`)
            : `默认 ${field.default}${field.unit ? ` ${field.unit}` : ""}`;
      if (field.type === "list") return `最多 ${field.list.maxItems} 项，每项 ≤${field.list.maxChars} 字 · ${def}`;
      if (field.type === "select") return `${def} · 可选 ${field.options.map((item) => item.value).join(" / ")}`;
      if (field.type === "int" || field.type === "number") {
        const range = field.rangeText || (field.min !== undefined && field.max !== undefined
          ? `范围 ${field.min}–${field.max}${field.unit ? ` ${field.unit}` : ""}（${field.type === "int" ? "整数" : "小数"}）`
          : "");
        return `${range ? `${range} · ` : ""}${def}`;
      }
      return def;
    }

    // ── 独立草稿与工作模型目录纯函数 ───────────────────────────────
    const CONFIG_CENTER_IGNORED_KEYS = new Set(["work", "idleClock"]);

    /** 配置中心只拥有非 work / 非 idleClock 的段；保存时只提交这些真正变化的顶层段。 */
    function buildConfigCenterPatch(saved, draft) {
      const before = isPlainObject(saved) ? saved : {};
      const after = isPlainObject(draft) ? draft : {};
      const patch = {};
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const key of keys) {
        if (CONFIG_CENTER_IGNORED_KEYS.has(key)) continue;
        if (!deepEqual(before[key], after[key])) patch[key] = after[key];
      }
      return patch;
    }

    function isConfigCenterDirty(saved, draft) {
      return Object.keys(buildConfigCenterPatch(saved, draft)).length > 0;
    }

    function isWorkDirty(savedConfig, workDraft) {
      const savedWork = isPlainObject(savedConfig?.work) ? savedConfig.work : {};
      return !deepEqual(savedWork, isPlainObject(workDraft) ? workDraft : {});
    }

    function workCatalogEfforts(model) {
      const raw = isPlainObject(model?.reasoning) && Array.isArray(model.reasoning.efforts) ? model.reasoning.efforts : [];
      const out = [];
      const seen = new Set();
      for (const item of raw) {
        const source = typeof item === "string" ? { id: item, name: item } : item;
        const id = String(source?.id ?? "").trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        out.push({
          id,
          name: String(source?.name ?? id).trim() || id,
          description: typeof source?.description === "string" ? source.description : "",
        });
      }
      return out;
    }

    /** 把 GET /work/model-catalog 的结果整理成 UI 用的安全结构；null 表示尚未读取。 */
    function workCatalogInfo(catalog) {
      if (!isPlainObject(catalog)) {
        return { loaded: false, unavailable: true, error: "模型目录尚未加载", groups: [], failures: [], providerCount: 0, modelCount: 0 };
      }
      const unavailable = catalog.unavailable === true || catalog.ok === false;
      const groups = [];
      if (!unavailable) {
        const seenGroups = new Set();
        for (const rawGroup of Array.isArray(catalog.groups) ? catalog.groups : []) {
          if (!isPlainObject(rawGroup)) continue;
          const id = String(rawGroup.id ?? "").trim();
          if (!id || seenGroups.has(id)) continue;
          const models = [];
          const seenModels = new Set();
          for (const rawModel of Array.isArray(rawGroup.models) ? rawGroup.models : []) {
            if (!isPlainObject(rawModel)) continue;
            const modelId = String(rawModel.id ?? "").trim();
            if (!modelId || seenModels.has(modelId)) continue;
            seenModels.add(modelId);
            const model = { id: modelId, name: String(rawModel.name ?? modelId).trim() || modelId };
            const efforts = workCatalogEfforts(rawModel);
            if (efforts.length > 0) {
              const defaultEffort = String(rawModel.reasoning?.defaultEffort ?? "").trim();
              model.reasoning = { efforts, ...(defaultEffort ? { defaultEffort } : {}) };
            }
            models.push(model);
          }
          if (models.length > 0) {
            groups.push({ id, name: String(rawGroup.name ?? id).trim() || id, models });
            seenGroups.add(id);
          }
        }
      }
      const failures = (Array.isArray(catalog.failures) ? catalog.failures : []).filter(isPlainObject).map((failure) => ({
        id: String(failure.id ?? ""),
        name: String(failure.name ?? failure.id ?? ""),
        message: String(failure.message ?? ""),
      }));
      return {
        loaded: true,
        unavailable,
        error: unavailable ? String(catalog.error || "DSH 模型目录不可用") : "",
        groups,
        failures,
        providerCount: groups.length,
        modelCount: groups.reduce((sum, group) => sum + group.models.length, 0),
      };
    }

    function workCatalogUsable(catalog) {
      const info = workCatalogInfo(catalog);
      return !info.unavailable && info.groups.length > 0;
    }

    function workLegacyProviderLabel(info, provider) {
      if (info.unavailable) return `当前配置：${provider}（DSH 模型目录不可用）`;
      if (info.failures.some((failure) => failure.id === provider || failure.name === provider)) {
        return `当前配置：${provider}（该 provider 当前不可用）`;
      }
      return `当前配置：${provider}（不在 DSH 目录）`;
    }

    function workLegacyModelLabel(info, provider, model) {
      if (info.unavailable) return `当前配置：${model}（DSH 模型目录不可用）`;
      if (info.groups.some((group) => group.id === provider)) return `当前配置：${model}（不在该 provider 的 DSH 目录）`;
      if (info.failures.some((failure) => failure.id === provider || failure.name === provider)) {
        return `当前配置：${model}（该 provider 当前不可用）`;
      }
      return `当前配置：${model}（不在 DSH 目录）`;
    }

    function workLegacyEffortLabel(info, effort) {
      if (info.unavailable) return `当前配置：${effort}（DSH 模型目录不可用）`;
      return `当前配置：${effort}（不在 DSH 当前目录的思考档位中）`;
    }

    /**
     * 下拉级联：改 provider 时 model 能保留同 id 就保留，否则清空待选；effort 不在新模型支持列表就删掉。
     * 改 model 时同理校验 effort。空 effort 直接删除 key（与 normalizeWorkModels 的口径一致）。
     */
    function changeWorkTierSelection(models, name, prop, nextValue, catalog) {
      const current = isPlainObject(models) ? models : {};
      if (!Object.prototype.hasOwnProperty.call(current, name)) return current;
      if (prop !== "provider" && prop !== "model" && prop !== "reasoningEffort") return current;
      const entry = { ...(isPlainObject(current[name]) ? current[name] : {}) };
      const info = workCatalogInfo(catalog);
      const value = String(nextValue ?? "").trim();
      if (prop === "provider") {
        entry.provider = value;
        const group = info.groups.find((item) => item.id === value);
        const modelDef = group ? group.models.find((item) => item.id === String(entry.model ?? "")) : null;
        if (!modelDef) {
          entry.model = "";
          delete entry.reasoningEffort;
        } else {
          const effortIds = workCatalogEfforts(modelDef).map((item) => item.id);
          if (!entry.reasoningEffort || !effortIds.includes(String(entry.reasoningEffort))) delete entry.reasoningEffort;
        }
      } else if (prop === "model") {
        entry.model = value;
        const group = info.groups.find((item) => item.id === String(entry.provider ?? ""));
        const modelDef = group ? group.models.find((item) => item.id === value) : null;
        const effortIds = modelDef ? workCatalogEfforts(modelDef).map((item) => item.id) : [];
        if (!entry.reasoningEffort || !effortIds.includes(String(entry.reasoningEffort))) delete entry.reasoningEffort;
      } else if (value === "") {
        delete entry.reasoningEffort;
      } else {
        entry.reasoningEffort = value;
      }
      return { ...current, [name]: entry };
    }

    /**
     * 保存前校验可保存档位：provider + model 必须选全，且都在 DSH 目录（或模型不支持思考时 effort 为空）。
     * 兼容兜底：某个档位保持与已保存配置完全相同的旧 provider/model/effort 时允许保留（目录下架/临时失败
     * 不硬拒保存）；目录不可用时只能保留旧值或清空 effort，不能新增未校验的值。
     */
    function workModelSelectionIssues(models, savedModels, catalog) {
      const issues = [];
      const current = isPlainObject(models) ? models : {};
      const saved = isPlainObject(savedModels) ? savedModels : {};
      const info = workCatalogInfo(catalog);
      for (const [name, rawEntry] of Object.entries(current)) {
        const entry = isPlainObject(rawEntry) ? rawEntry : {};
        const provider = String(entry.provider ?? "").trim();
        const model = String(entry.model ?? "").trim();
        const effort = String(entry.reasoningEffort ?? "").trim();
        const savedRaw = saved[name];
        const savedEntry = isPlainObject(savedRaw) ? savedRaw : null;
        const sameSavedModel = Boolean(savedEntry)
          && String(savedEntry.provider ?? "").trim() === provider
          && String(savedEntry.model ?? "").trim() === model;
        const sameSavedEffort = sameSavedModel && String(savedEntry?.reasoningEffort ?? "").trim() === effort;
        if (!provider || !model) {
          issues.push(`档位 ${name} 还没有选全提供方和模型`);
          continue;
        }
        if (info.unavailable) {
          if (!sameSavedModel) issues.push(`档位 ${name} 在模型目录不可用时不能选择目录外的模型`);
          else if (effort && !sameSavedEffort) issues.push(`档位 ${name} 的思考档位 ${effort} 在模型目录不可用时无法校验`);
          continue;
        }
        const group = info.groups.find((item) => item.id === provider);
        if (!group) {
          if (!sameSavedModel) issues.push(`档位 ${name} 的提供方 ${provider} 不在 DSH 目录中`);
          else if (effort && !sameSavedEffort) issues.push(`档位 ${name} 的思考档位 ${effort} 无法在 DSH 目录中校验`);
          continue;
        }
        const modelDef = group.models.find((item) => item.id === model);
        if (!modelDef) {
          if (!sameSavedModel) issues.push(`档位 ${name} 的模型 ${model} 不在提供方 ${provider} 的 DSH 目录中`);
          else if (effort && !sameSavedEffort) issues.push(`档位 ${name} 的思考档位 ${effort} 无法在 DSH 目录中校验`);
          continue;
        }
        if (effort) {
          const effortIds = workCatalogEfforts(modelDef).map((item) => item.id);
          if (!effortIds.includes(effort) && !sameSavedEffort) {
            issues.push(`档位 ${name} 的思考档位 ${effort} 不被模型 ${model} 支持`);
          }
        }
      }
      return issues;
    }

    function workDefaultModelIssue(workDraft) {
      const value = String(workDraft?.defaultModel ?? "").trim();
      if (!value) return "";
      const models = isPlainObject(workDraft?.models) ? workDraft.models : {};
      if (Object.prototype.hasOwnProperty.call(models, value)) return "";
      return `默认模型指向「${value}」，但当前 work.models 里没有这个档位；保存会保留原值，work_start 用到它时可能报错。`;
    }

    const CFG_STYLE = {
      field: { display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px", minWidth: 0 },
      code: { fontSize: "10.5px", color: "var(--dsw-alias-label-tertiary)", fontFamily: "ui-monospace, SFMono-Regular, Consolas, monospace", wordBreak: "break-all" },
      hint: { color: "var(--dsw-alias-label-tertiary)", fontSize: "11px", lineHeight: "16px", wordBreak: "break-word" },
    };

    /** 服务端修正告警卡：配置页与工作页共用，带中文标签、路径、原值与实际值。 */
    function renderConfigWarningsCard(warnings, position) {
      if (!Array.isArray(warnings) || warnings.length === 0) return null;
      return h("div", { style: { ...C.card, borderColor: "#c98a1b", background: "rgba(201,138,27,.06)", marginBottom: "10px" }, "data-config-warnings": position },
        h("div", { style: { fontWeight: 600, fontSize: "12.5px", marginBottom: "4px" } }, `保存结果：服务端修正了 ${warnings.length} 项`),
        h("div", { style: { ...CFG_STYLE.hint, marginBottom: "6px" } },
          "下面这些值没有按你填的原样保存，已按服务端归一化结果写回；配置文件里的值以返回结果为准。"),
        h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
          warnings.map((item, index) => {
            if (typeof item === "string") return h("div", { key: `${position}:${index}`, style: C.warn }, item);
            const pathText = String(item?.path ?? "");
            const label = configPathLabel(pathText);
            const reason = item?.reason ? `；${item.reason}` : "";
            return h("div", { key: `${position}:${pathText}:${index}`, style: { fontSize: "12px", lineHeight: "18px", wordBreak: "break-word" }, "data-warning-path": pathText },
              h("div", null,
                h("span", { style: { fontWeight: 600 } }, label),
                h("code", { style: { ...CFG_STYLE.code, marginLeft: "6px" } }, pathText)),
              h("div", { style: { color: "#c98a1b" } },
                `填 ${formatWarningValue(item?.requested)} → 实际 ${formatWarningValue(item?.applied)}${reason}`));
          })));
    }

    /**
     * 纯函数视图：配置中心。主组件只负责状态与 API，测试可以直接传 view 渲染每个分组。
     * view = { draft, saved, file, busy, warnings, activeGroup, search, listDrafts, mapNew, handlers }
     */
    function buildConfigPage(view = {}) {
      const v = isPlainObject(view) ? view : {};
      const draft = isPlainObject(v.draft) ? v.draft : {};
      const saved = isPlainObject(v.saved) ? v.saved : {};
      const handlers = isPlainObject(v.handlers) ? v.handlers : {};
      const call = (name) => (typeof handlers[name] === "function" ? handlers[name] : () => {});
      const onSetValue = call("onSetValue");
      const onListInput = call("onListInput");
      const onListCommit = call("onListCommit");
      const onMapNewInput = call("onMapNewInput");
      const onMapAdd = call("onMapAdd");
      const onSelectGroup = call("onSelectGroup");
      const onSearch = call("onSearch");
      const onSave = call("onSave");
      const onReset = call("onReset");
      const onGoIdle = call("onGoIdle");
      const onGoWork = call("onGoWork");

      const busy = String(v.busy || "");
      const warnings = Array.isArray(v.warnings) ? v.warnings : [];
      const listDrafts = isPlainObject(v.listDrafts) ? v.listDrafts : {};
      const mapNew = isPlainObject(v.mapNew) ? v.mapNew : {};
      const activeGroupId = CONFIG_GROUP_BY_ID[v.activeGroup] ? v.activeGroup : CONFIG_GROUPS[0].id;
      const searchRaw = String(v.search ?? "");
      const query = searchRaw.trim().toLowerCase();
      const searching = query.length > 0;
      // work / idleClock 有各自独立草稿与保存路径，不参与配置中心的 dirty 判断。
      const dirty = typeof v.dirty === "boolean" ? v.dirty : isConfigCenterDirty(saved, draft);

      function textHit(values) {
        return values.some((value) => String(value ?? "").toLowerCase().includes(query));
      }

      function fieldMatches(field) {
        return Boolean(field) && textHit([field.label, field.path, field.hint]);
      }

      function mapMatches(map) {
        if (!map) return false;
        const values = [map.title, map.desc, map.path, ...map.keys.flatMap((item) => [item.key, item.label])];
        const raw = getPath(draft, map.path);
        if (isPlainObject(raw)) values.push(...Object.keys(raw));
        return textHit(values);
      }

      function groupMatches(group) {
        return textHit([group.title, group.desc]);
      }

      function sectionMatches(section) {
        return textHit([section.title, section.desc]);
      }

      function sectionsForGroup(group) {
        const out = [];
        const groupHit = searching && groupMatches(group);
        for (const section of group.sections || []) {
          if (!searching || groupHit || sectionMatches(section)) {
            out.push({ group, section, fields: section.fields || [], maps: section.maps || [] });
            continue;
          }
          const fields = (section.fields || []).filter((path) => fieldMatches(CONFIG_FIELD_BY_PATH[path]));
          const maps = (section.maps || []).filter((path) => mapMatches(CONFIG_MAP_BY_PATH[path]));
          if (fields.length || maps.length) out.push({ group, section, fields, maps });
        }
        return out;
      }

      function renderFieldHeading(field) {
        return h("div", { style: { display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap", minWidth: 0 } },
          h("span", { style: { fontWeight: 500, fontSize: "12.5px" } }, field.label),
          h("code", { style: CFG_STYLE.code }, field.path));
      }

      function renderFieldFooter(field) {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: "2px" } },
          h("div", { style: CFG_STYLE.hint }, field.hint),
          h("div", { style: { ...CFG_STYLE.hint, opacity: 0.9 } }, configFieldMetaText(field)),
          field.type === "list" && Array.isArray(field.default) && field.default.length > 0
            ? h("details", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } },
              h("summary", { style: { cursor: "pointer" } }, `默认值（${field.default.length} 项）`),
              h("div", { style: { marginTop: "3px", lineHeight: "16px", wordBreak: "break-word" } }, formatListInput(field.default)))
            : null);
      }

      function renderConfigField(field) {
        const raw = getPath(draft, field.path);
        const value = raw === undefined || raw === null ? field.default : raw;
        const wrapperStyle = { ...CFG_STYLE.field, ...(field.wide ? { gridColumn: "1 / -1" } : {}) };

        if (field.type === "bool") {
          const checked = raw === undefined || raw === null ? field.default === true : raw !== false;
          return h("div", { key: field.path, "data-config-field": field.path, style: wrapperStyle },
            h("label", { style: { display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap", cursor: "pointer", fontSize: "12.5px", fontWeight: 500 } },
              h("input", {
                type: "checkbox", checked, "data-config-path": field.path, "aria-label": field.label,
                onChange: (e) => onSetValue(field.path, e.target.checked),
              }),
              h("span", null, field.label),
              h("code", { style: CFG_STYLE.code }, field.path)),
            renderFieldFooter(field));
        }

        let control = null;
        if (field.type === "select") {
          const options = field.options || [];
          const current = options.some((item) => item.value === value) ? value : field.default;
          control = h("select", {
            style: { ...C.input, width: "100%" }, value: current, "data-config-path": field.path, "aria-label": field.label,
            onChange: (e) => onSetValue(field.path, e.target.value),
          }, options.map((item) => h("option", { key: item.value, value: item.value }, item.label)));
        } else if (field.type === "int" || field.type === "number") {
          let shown = "";
          if (typeof value === "number") shown = Number.isFinite(value) ? value : "";
          else if (typeof value === "string" && value !== "") shown = value;
          const numberProps = {
            style: C.input, type: "number", value: shown,
            step: field.step === undefined ? 1 : field.step,
            "data-config-path": field.path, "aria-label": field.label,
            onChange: (e) => {
              const rawText = e.target.value;
              if (rawText === "") { onSetValue(field.path, ""); return; }
              const n = Number(rawText);
              onSetValue(field.path, Number.isFinite(n) ? n : rawText);
            },
          };
          if (field.min !== undefined) numberProps.min = field.min;
          if (field.max !== undefined) numberProps.max = field.max;
          control = h("input", numberProps);
        } else if (field.type === "list") {
          const arrayValue = Array.isArray(value) ? value : Array.isArray(field.default) ? field.default : [];
          const shown = getListInputValue(listDrafts, field.path, arrayValue);
          control = h("textarea", {
            style: { ...C.input, minHeight: "44px", lineHeight: "18px", resize: "vertical" },
            rows: 2, value: shown,
            placeholder: field.placeholder || "用逗号或换行分隔",
            "data-config-path": field.path, "aria-label": field.label,
            onChange: (e) => onListInput(field.path, e.target.value),
            onBlur: () => onListCommit(field.path),
          });
        } else {
          const shown = value === undefined || value === null ? "" : String(value);
          control = h("input", {
            style: C.input, type: "text", value: shown, placeholder: field.placeholder || "",
            "data-config-path": field.path, "aria-label": field.label,
            onChange: (e) => onSetValue(field.path, e.target.value),
          });
        }
        return h("div", { key: field.path, "data-config-field": field.path, style: wrapperStyle },
          renderFieldHeading(field), control, renderFieldFooter(field));
      }

      function renderConfigMap(map) {
        const rawMap = getPath(draft, map.path);
        const mapObj = isPlainObject(rawMap) ? rawMap : {};
        const fixedKeys = map.keys.map((item) => item.key);
        const fixedSet = new Set(fixedKeys);
        const customKeys = Object.keys(mapObj).filter((key) => !fixedSet.has(key));
        const rows = [
          ...map.keys.map((item) => ({
            key: item.key, label: item.label, defaultValue: item.default,
            value: mapObj[item.key] !== undefined ? mapObj[item.key] : item.default, fixed: true,
          })),
          ...customKeys.map((key) => ({ key, label: "", defaultValue: null, value: mapObj[key], fixed: false })),
        ];
        const newRaw = String(mapNew[map.path] ?? "");
        const newKey = newRaw.trim();
        const duplicate = Boolean(newKey) && (fixedSet.has(newKey) || Object.prototype.hasOwnProperty.call(mapObj, newKey));
        const addDisabled = !newKey || duplicate;

        return h("div", { key: map.path, style: { marginTop: "10px", paddingTop: "10px", borderTop: "1px solid var(--dsw-alias-border-l2)" }, "data-config-map": map.path },
          h("div", { style: { display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap" } },
            h("span", { style: { fontWeight: 600, fontSize: "12.5px" } }, map.title),
            h("code", { style: CFG_STYLE.code }, map.path)),
          h("div", { style: { ...CFG_STYLE.hint, marginTop: "3px" } }, map.desc),
          h("div", { style: { display: "flex", flexDirection: "column", gap: "4px", marginTop: "8px" } },
            rows.map((row) => h("div", { key: `${map.path}.${row.key}`, style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", padding: "2px 0" } },
              h("span", { style: { minWidth: "150px", fontSize: "12px", display: "inline-flex", alignItems: "baseline", gap: "5px", flexWrap: "wrap" } },
                h("span", null, row.fixed ? row.label : "自定义键"),
                h("code", { style: CFG_STYLE.code }, `${map.path}.${row.key}`)),
              h("input", {
                type: "number", min: map.min, max: map.max, step: map.step,
                style: { ...C.input, width: "110px" },
                value: row.value === undefined || row.value === null ? "" : row.value,
                "data-config-path": `${map.path}.${row.key}`,
                "aria-label": `${map.title} ${row.key}`,
                onChange: (e) => {
                  const rawText = e.target.value;
                  let nextValue = "";
                  if (rawText !== "") { const n = Number(rawText); nextValue = Number.isFinite(n) ? n : rawText; }
                  onSetValue(map.path, { ...mapObj, [row.key]: nextValue });
                },
              }),
              h("span", { style: CFG_STYLE.hint }, row.fixed ? `默认 ${row.defaultValue}` : "自定义键"),
              !row.fixed
                ? h("button", { type: "button", style: C.btnDanger, onClick: () => { const next = { ...mapObj }; delete next[row.key]; onSetValue(map.path, next); } }, "删除")
                : null)),
          ),
          h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "8px" } },
            h("input", {
              type: "text", style: { ...C.input, width: "220px" }, value: newRaw,
              placeholder: map.addPlaceholder || "新键名", "aria-label": `${map.title} 新键名`,
              onChange: (e) => onMapNewInput(map.path, e.target.value),
            }),
            h("button", { type: "button", style: C.btn2, disabled: addDisabled, onClick: () => onMapAdd(map.path) }, "添加键"),
            h("span", { style: CFG_STYLE.hint }, duplicate
              ? "该键已存在，直接改对应行的值即可。"
              : `新增键的初始权重为 ${map.newValue}，添加后还能再改。`))
        );
      }

      function renderConfigSection(entry) {
        const { section, fields, maps } = entry;
        if (!fields.length && !maps.length) return null;
        return h("div", { key: section.id, style: { ...C.card, padding: "12px 14px", marginBottom: "10px" }, "data-config-section": section.id },
          h("div", { style: { fontWeight: 600, fontSize: "13px" } }, section.title),
          section.desc ? h("div", { style: { ...CFG_STYLE.hint, marginTop: "3px", lineHeight: "17px" } }, section.desc) : null,
          fields.length > 0
            ? h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))", gap: "12px 16px", alignItems: "start", marginTop: "10px" } },
              fields.map((path) => (CONFIG_FIELD_BY_PATH[path] ? renderConfigField(CONFIG_FIELD_BY_PATH[path]) : null)))
            : null,
          (maps || []).map((mapPath) => (CONFIG_MAP_BY_PATH[mapPath] ? renderConfigMap(CONFIG_MAP_BY_PATH[mapPath]) : null))
        );
      }

      function renderWarnings(position) {
        return renderConfigWarningsCard(warnings, position);
      }

      function renderActionBar(position) {
        const saving = busy === "config";
        return h("div", { style: { ...C.card, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "6px" }, "data-config-actions": position },
          h("button", { type: "button", style: C.btn, disabled: saving || !dirty, onClick: () => onSave() }, saving ? "保存中…" : "保存配置"),
          h("button", { type: "button", style: C.btn2, disabled: saving || !dirty, onClick: () => onReset() }, "撤销改动"),
          h("span", { style: { fontSize: "12px", color: dirty ? "#c98a1b" : "var(--dsw-alias-label-tertiary)" } }, dirty ? "有未保存的改动" : "已与磁盘一致"),
          h("span", { style: { flex: "1 1 20px" } }),
          h("span", { style: CFG_STYLE.hint }, position === "top" ? "一次保存所有主题" : "本页配置保存后需重启插件"));
      }

      function renderGroupPill(group) {
        const active = !searching && group.id === activeGroupId;
        return h("button", {
          key: group.id, type: "button", "aria-pressed": active, onClick: () => onSelectGroup(group.id),
          style: {
            display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer", fontSize: "12px",
            padding: "4px 10px", borderRadius: "999px",
            border: active ? "1px solid #2f6fed" : "1px solid var(--dsw-alias-border-l2)",
            background: active ? "rgba(47,111,237,.12)" : "transparent",
            color: "var(--dsw-alias-label-primary)",
          },
        }, h("span", null, group.title), h("span", { style: { fontSize: "10.5px", color: "var(--dsw-alias-label-tertiary)" } }, String(CONFIG_GROUP_COUNTS[group.id] ?? "")));
      }

      const groupEntries = [];
      if (searching) {
        for (const group of CONFIG_GROUPS) {
          const sections = sectionsForGroup(group);
          if (sections.length) groupEntries.push({ group, sections });
        }
      } else {
        const activeGroup = CONFIG_GROUP_BY_ID[activeGroupId] || CONFIG_GROUPS[0];
        groupEntries.push({ group: activeGroup, sections: sectionsForGroup(activeGroup) });
      }

      const groupBlocks = groupEntries.map(({ group, sections }) => h("div", { key: group.id, "data-config-group": group.id, style: { marginBottom: "4px" } },
        h("div", { style: { display: "flex", alignItems: "baseline", gap: "8px", flexWrap: "wrap", marginBottom: "6px" } },
          h("div", { style: { fontWeight: 600, fontSize: "15px" } }, group.title),
          searching ? null : h("span", { style: CFG_STYLE.hint }, group.desc || ""),
          h("span", { style: { flex: "1 1 20px" } }),
          h("span", { style: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" } }, `共 ${CONFIG_GROUP_COUNTS[group.id] ?? 0} 项`)),
        sections.map((entry) => renderConfigSection(entry))));

      return h("div", { style: { display: "flex", flexDirection: "column" }, "data-config-page": "1" },
        h("div", { style: { display: "flex", alignItems: "baseline", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
          h("div", { style: { fontSize: "15px", fontWeight: 600 } }, "配置中心"),
          h("span", { style: { ...CFG_STYLE.hint, wordBreak: "break-all" } }, `配置文件：${v.file ? String(v.file) : "（默认值，还没落盘）"}`)),
        renderActionBar("top"),
        renderWarnings("top"),
        h("div", { style: { ...CFG_STYLE.hint, marginTop: "-2px", marginBottom: "10px" } },
          "保存会一次提交本页所有改过的主题（不包含空闲钟、工作页）。本页配置保存后需重启插件；只有「空闲钟」立即生效，「工作」页保存后也需重启。"),
        h("div", { style: { ...C.card, display: "flex", alignItems: "flex-start", gap: "10px", flexWrap: "wrap", marginBottom: "10px" } },
          h("div", { style: { flex: "1 1 320px", minWidth: 0 } },
            h("div", { style: { fontWeight: 600, fontSize: "12.5px", marginBottom: "3px" } }, "配置范围"),
            h("div", { style: { ...CFG_STYLE.hint, lineHeight: "17px" } },
              `本页按主题分组管理 config.json 的 ${CONFIG_CENTER_FIELD_COUNT} 项配置（${CONFIG_GROUPS.map((group) => `${group.title} ${CONFIG_GROUP_COUNTS[group.id]}`).join(" + ")}）；空闲钟 ${IDLE_FIELD_COUNT} 项在「空闲钟」页签单独编辑（保存即生效），工作 ${WORK_FIELD_COUNT} 项在「工作」页签单独编辑（保存后需重启），都不在本页重复；三处合计 ${CONFIG_CENTER_FIELD_COUNT + IDLE_FIELD_COUNT + WORK_FIELD_COUNT} 项固定配置。components 是动态组件配置，没有固定叶子，仍在「组件」页签只读展示。`)),
          h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
            h("button", { type: "button", style: C.btn2, onClick: () => onGoIdle() }, "去空闲钟页签"),
            h("button", { type: "button", style: C.btn2, onClick: () => onGoWork() }, "去工作页签"))),
        h("div", { style: { ...C.card, display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" } },
          h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" } },
            h("input", {
              type: "search", style: { ...C.input, flex: "1 1 240px" }, value: searchRaw,
              placeholder: `按中文名、key 或说明搜索 ${CONFIG_CENTER_FIELD_COUNT} 项配置`,
              "aria-label": "搜索配置项", onChange: (e) => onSearch(e.target.value),
            }),
            searching ? h("button", { type: "button", style: C.btn2, onClick: () => onSearch("") }, "清空搜索") : null),
          h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } }, CONFIG_GROUPS.map(renderGroupPill)),
          searching ? h("div", { style: CFG_STYLE.hint }, `搜索“${searchRaw}” · 仅显示匹配项`) : null),
        groupBlocks.length > 0
          ? groupBlocks
          : h("div", { style: { ...C.card, textAlign: "center", padding: "20px 12px", color: "var(--dsw-alias-label-tertiary)", fontSize: "12px" } },
            `没有匹配“${searchRaw}”的配置项。换一个中文名、key 片段或说明里的词试试。`),
        renderActionBar("bottom"),
        renderWarnings("bottom")
      );
    }

    /**
     * 纯函数视图：「工作」独立页签。
     * view = { draft: workDraft, saved: config.work, catalog: workCatalog, file, busy, warnings, modelName, handlers }
     * 档位三项（provider/model/reasoningEffort）全部是 select，选项只来自 DSH 实时目录；旧值作为“当前配置”选项保留。
     */
    function buildWorkPage(view = {}) {
      const v = isPlainObject(view) ? view : {};
      const draft = isPlainObject(v.draft) ? v.draft : {};
      const saved = isPlainObject(v.saved) ? v.saved : {};
      const catalog = v.catalog;
      const catalogInfo = workCatalogInfo(catalog);
      const handlers = isPlainObject(v.handlers) ? v.handlers : {};
      const call = (name) => (typeof handlers[name] === "function" ? handlers[name] : () => {});
      const onSetValue = call("onSetValue");
      const onModelNameInput = call("onModelNameInput");
      const onModelAdd = call("onModelAdd");
      const onRefreshCatalog = call("onRefreshCatalog");
      const onSave = call("onSave");
      const onReset = call("onReset");

      const busy = String(v.busy || "");
      const warnings = Array.isArray(v.warnings) ? v.warnings : [];
      const modelName = String(v.modelName ?? "");
      const dirty = !deepEqual(saved, draft);
      const models = isPlainObject(draft.models) ? draft.models : {};
      const savedModels = isPlainObject(saved.models) ? saved.models : {};
      const issues = workModelSelectionIssues(models, savedModels, catalog);
      const defaultModelIssue = workDefaultModelIssue(draft);
      const catalogUsable = !catalogInfo.unavailable && catalogInfo.groups.length > 0;

      function renderFieldHeading(field) {
        return h("div", { style: { display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap", minWidth: 0 } },
          h("span", { style: { fontWeight: 500, fontSize: "12.5px" } }, field.label),
          h("code", { style: CFG_STYLE.code }, field.path));
      }

      function renderFieldFooter(field) {
        return h("div", { style: { display: "flex", flexDirection: "column", gap: "2px" } },
          h("div", { style: CFG_STYLE.hint }, field.hint),
          h("div", { style: { ...CFG_STYLE.hint, opacity: 0.9 } }, configFieldMetaText(field)));
      }

      function selectNode(dataPath, ariaLabel, value, options, onChange, extraProps = {}) {
        return h("select", {
          style: { ...C.input, width: "100%" }, value,
          "data-config-path": dataPath, "aria-label": ariaLabel,
          onChange: (e) => onChange(e.target.value),
          ...extraProps,
        }, options.map((item) => h("option", {
          key: `${dataPath}:${item.value}`,
          value: item.value,
          disabled: item.disabled === true,
          ...(item.extra || {}),
        }, item.label)));
      }

      function renderDefaultModelField(field) {
        const raw = getPath(draft, "defaultModel");
        const current = raw === undefined || raw === null ? "" : String(raw);
        const tierNames = Object.keys(models);
        const options = [{ value: "", label: "跟随全局默认模型（留空）" }, ...tierNames.map((name) => ({ value: name, label: `档位 ${name}` }))];
        if (current && !tierNames.includes(current)) options.push({ value: current, label: `当前配置：${current}（不在当前档位中）` });
        return h("div", { key: field.path, "data-config-field": field.path, style: CFG_STYLE.field },
          renderFieldHeading(field),
          selectNode(field.path, field.label, current, options, (next) => onSetValue("defaultModel", next)),
          renderFieldFooter(field),
          defaultModelIssue ? h("div", { style: { ...CFG_STYLE.hint, color: "#c98a1b" } }, defaultModelIssue) : null);
      }

      function renderWorkScalarField(field) {
        if (field.path === "work.defaultModel") return renderDefaultModelField(field);
        const relative = field.path.startsWith("work.") ? field.path.slice(5) : field.path;
        const raw = getPath(draft, relative);
        const value = raw === undefined || raw === null ? field.default : raw;
        const wrapperStyle = { ...CFG_STYLE.field, ...(field.wide ? { gridColumn: "1 / -1" } : {}) };

        if (field.type === "bool") {
          const checked = raw === undefined || raw === null ? field.default === true : raw !== false;
          return h("div", { key: field.path, "data-config-field": field.path, style: wrapperStyle },
            h("label", { style: { display: "flex", alignItems: "center", gap: "7px", flexWrap: "wrap", cursor: "pointer", fontSize: "12.5px", fontWeight: 500 } },
              h("input", {
                type: "checkbox", checked, "data-config-path": field.path, "aria-label": field.label,
                onChange: (e) => onSetValue(relative, e.target.checked),
              }),
              h("span", null, field.label),
              h("code", { style: CFG_STYLE.code }, field.path)),
            renderFieldFooter(field));
        }

        let control = null;
        if (field.type === "select") {
          const options = field.options || [];
          const current = options.some((item) => item.value === value) ? value : field.default;
          control = selectNode(field.path, field.label, current, options, (next) => onSetValue(relative, next));
        } else if (field.type === "int" || field.type === "number") {
          let shown = "";
          if (typeof value === "number") shown = Number.isFinite(value) ? value : "";
          else if (typeof value === "string" && value !== "") shown = value;
          const numberProps = {
            style: C.input, type: "number", value: shown,
            step: field.step === undefined ? 1 : field.step,
            "data-config-path": field.path, "aria-label": field.label,
            onChange: (e) => {
              const rawText = e.target.value;
              if (rawText === "") { onSetValue(relative, ""); return; }
              const n = Number(rawText);
              onSetValue(relative, Number.isFinite(n) ? n : rawText);
            },
          };
          if (field.min !== undefined) numberProps.min = field.min;
          if (field.max !== undefined) numberProps.max = field.max;
          control = h("input", numberProps);
        } else {
          const shown = value === undefined || value === null ? "" : String(value);
          control = h("input", {
            style: C.input, type: "text", value: shown, placeholder: field.placeholder || "",
            "data-config-path": field.path, "aria-label": field.label,
            onChange: (e) => onSetValue(relative, e.target.value),
          });
        }
        return h("div", { key: field.path, "data-config-field": field.path, style: wrapperStyle },
          renderFieldHeading(field), control, renderFieldFooter(field));
      }

      function renderCatalogCard() {
        let summary = "";
        let tone = "";
        if (!catalogInfo.loaded) {
          summary = "模型目录尚未读取。点「刷新目录」从 DSH 读取当前实际配置过的模型。";
        } else if (catalogInfo.unavailable) {
          summary = `DSH 模型目录不可用：${catalogInfo.error || "未知错误"}`;
          tone = "#c98a1b";
        } else if (catalogInfo.groups.length === 0) {
          summary = "DSH 当前没有可用模型（0 个提供方、0 个模型）。";
          tone = "#c98a1b";
        } else {
          summary = `目录来源：DSH 当前可用 ${catalogInfo.providerCount} 个提供方、${catalogInfo.modelCount} 个模型。`;
        }
        const failureText = catalogInfo.failures.map((failure) => {
          const name = failure.name || failure.id || "未知 provider";
          const idText = failure.name && failure.id && failure.name !== failure.id ? `（${failure.id}）` : "";
          return `${name}${idText}：${failure.message || "未知错误"}`;
        }).join("；");
        const catalogBusy = busy === "work-catalog";
        return h("div", { style: { ...C.card, marginBottom: "10px" }, "data-work-catalog": "1" },
          h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", flexWrap: "wrap" } },
            h("div", { style: { flex: "1 1 280px", minWidth: 0 } },
              h("div", { style: { fontWeight: 600, fontSize: "12.5px" } }, "模型目录（DSH 实时）"),
              h("div", { style: { ...CFG_STYLE.hint, marginTop: "3px", color: tone || undefined } }, summary)),
            h("button", { type: "button", style: C.btn2, disabled: catalogBusy, onClick: () => onRefreshCatalog() }, catalogBusy ? "读取目录中…" : "刷新目录")),
          catalogInfo.failures.length > 0
            ? h("div", { style: { ...CFG_STYLE.hint, marginTop: "6px", color: "#c98a1b" } }, `读取失败的 provider：${failureText}。它们不在可选目录里，旧配置值仍会保留并标注。`)
            : null,
          h("div", { style: { ...CFG_STYLE.hint, marginTop: "6px" } },
            "档位的提供方、模型、思考档位只从这份目录下拉选择，不能手输目录外的值。旧配置值不在目录里时会标成「当前配置」，不会自动改值或丢失；目录不可用时不会退回自由文本输入。"));
      }

      function renderWorkModels() {
        const meta = CONFIG_WORK_MODELS;
        const entries = Object.entries(models);
        const defaultNames = new Set(meta.defaultTiers.map((tier) => tier.name));
        const trimmedName = modelName.trim();
        const duplicateName = Boolean(trimmedName) && Object.prototype.hasOwnProperty.call(models, trimmedName);
        const atLimit = entries.length >= meta.max;
        let addReason = "";
        if (duplicateName) addReason = "该档位名已存在，直接改对应行即可。";
        else if (atLimit) addReason = `已达到 ${meta.max} 个档位上限，先删一个再加。`;
        else if (!catalogUsable) {
          addReason = catalogInfo.loaded && !catalogInfo.unavailable && catalogInfo.groups.length === 0
            ? "DSH 目录里没有可用模型，暂时不能新增档位。"
            : "DSH 模型目录不可用或尚未读取，刷新目录后才能新增档位。";
        }
        const addDisabled = !trimmedName || Boolean(addReason);
        const addHint = addReason || `最多 ${meta.max} 个档位；填档位名后添加，新增后从 DSH 目录选择提供方、模型与思考档位。`;

        return h("div", { style: { marginTop: "10px" }, "data-work-models": "1" },
          h("div", { style: { display: "flex", alignItems: "baseline", gap: "6px", flexWrap: "wrap" } },
            h("span", { style: { fontWeight: 600, fontSize: "12.5px" } }, "work.models"),
            h("span", { style: CFG_STYLE.hint }, `当前 ${entries.length} / ${meta.max} 个档位`)),
          entries.length === 0
            ? h("div", { style: { ...CFG_STYLE.hint, marginTop: "6px" } }, "还没有模型档位。添加一个后，work_start 就能按档位名（如 quick / deep）选模型。")
            : h("div", { style: { display: "flex", flexDirection: "column", gap: "8px", marginTop: "8px" } },
              entries.map(([name, rawEntry]) => {
                const entry = isPlainObject(rawEntry) ? rawEntry : {};
                const provider = String(entry.provider ?? "").trim();
                const model = String(entry.model ?? "").trim();
                const effort = String(entry.reasoningEffort ?? "").trim();
                const providerGroup = catalogInfo.groups.find((group) => group.id === provider);
                const modelDef = providerGroup ? providerGroup.models.find((item) => item.id === model) : null;
                const efforts = modelDef ? workCatalogEfforts(modelDef) : [];

                const providerOptions = [{ value: "", label: "请选择提供方", disabled: true }];
                for (const group of catalogInfo.groups) {
                  providerOptions.push({
                    value: group.id,
                    label: group.name && group.name !== group.id ? `${group.name}（${group.id}）` : group.id,
                  });
                }
                if (provider && !providerGroup) providerOptions.push({ value: provider, label: workLegacyProviderLabel(catalogInfo, provider) });

                const modelOptions = [{ value: "", label: "请选择模型", disabled: true }];
                if (providerGroup) {
                  for (const item of providerGroup.models) {
                    modelOptions.push({
                      value: item.id,
                      label: item.name && item.name !== item.id ? `${item.name}（${item.id}）` : item.id,
                    });
                  }
                }
                if (model && !modelDef) modelOptions.push({ value: model, label: workLegacyModelLabel(catalogInfo, provider, model) });

                const effortOptions = [{ value: "", label: "不指定（不写 reasoningEffort）" }];
                for (const item of efforts) {
                  effortOptions.push({
                    value: item.id,
                    label: item.name && item.name !== item.id ? `${item.name}（${item.id}）` : item.id,
                    ...(item.description ? { extra: { title: item.description } } : {}),
                  });
                }
                if (effort && !efforts.some((item) => item.id === effort)) {
                  effortOptions.push({ value: effort, label: workLegacyEffortLabel(catalogInfo, effort) });
                }

                const legacyNotes = [];
                if (provider && !providerGroup) legacyNotes.push(workLegacyProviderLabel(catalogInfo, provider));
                if (model && !modelDef) legacyNotes.push(workLegacyModelLabel(catalogInfo, provider, model));
                if (effort && !efforts.some((item) => item.id === effort)) legacyNotes.push(workLegacyEffortLabel(catalogInfo, effort));

                const providerPath = `${meta.path}.${name}.provider`;
                const modelPath = `${meta.path}.${name}.model`;
                const effortPath = `${meta.path}.${name}.reasoningEffort`;

                return h("div", { key: name, style: { border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "8px", padding: "8px 10px" }, "data-work-model": name },
                  h("div", { style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "6px" } },
                    h("span", { style: { fontWeight: 600, fontSize: "12.5px" } }, name || "（未命名档位）"),
                    h("code", { style: CFG_STYLE.code }, `${meta.path}.${name}`),
                    h("span", { style: { fontSize: "10.5px", color: "var(--dsw-alias-label-tertiary)", border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "999px", padding: "0 6px" } },
                      defaultNames.has(name) ? "默认档位" : "自定义档位"),
                    h("span", { style: { flex: "1 1 20px" } }),
                    h("button", {
                      type: "button", style: C.btnDanger, "data-remove-model": name,
                      onClick: () => onSetValue("models", removeWorkModel(models, name)),
                    }, "删除档位")),
                  h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(190px,1fr))", gap: "8px 10px" } },
                    h("label", { style: { display: "flex", flexDirection: "column", gap: "3px", fontSize: "12px", minWidth: 0 } },
                      h("span", { style: { display: "flex", alignItems: "baseline", gap: "5px", flexWrap: "wrap" } },
                        h("span", { style: { fontWeight: 500 } }, meta.props[0].label),
                        h("code", { style: CFG_STYLE.code }, providerPath)),
                      selectNode(providerPath, `${name} 提供方`, provider, providerOptions, (next) => onSetValue("models", changeWorkTierSelection(models, name, "provider", next, catalog)), { title: meta.props[0].hint })),
                    h("label", { style: { display: "flex", flexDirection: "column", gap: "3px", fontSize: "12px", minWidth: 0 } },
                      h("span", { style: { display: "flex", alignItems: "baseline", gap: "5px", flexWrap: "wrap" } },
                        h("span", { style: { fontWeight: 500 } }, meta.props[1].label),
                        h("code", { style: CFG_STYLE.code }, modelPath)),
                      selectNode(modelPath, `${name} 模型`, model, modelOptions, (next) => onSetValue("models", changeWorkTierSelection(models, name, "model", next, catalog)), { title: meta.props[1].hint })),
                    h("label", { style: { display: "flex", flexDirection: "column", gap: "3px", fontSize: "12px", minWidth: 0 } },
                      h("span", { style: { display: "flex", alignItems: "baseline", gap: "5px", flexWrap: "wrap" } },
                        h("span", { style: { fontWeight: 500 } }, meta.props[2].label),
                        h("code", { style: CFG_STYLE.code }, effortPath)),
                      selectNode(effortPath, `${name} 思考档位`, effort, effortOptions, (next) => onSetValue("models", changeWorkTierSelection(models, name, "reasoningEffort", next, catalog)), { title: meta.props[2].hint }))),
                  legacyNotes.length > 0
                    ? h("div", { style: { ...CFG_STYLE.hint, marginTop: "6px", color: "#c98a1b" } },
                      `兼容保留：${legacyNotes.join("；")}。保存时服务端按原归一化处理，不会因目录临时失败硬拒。`)
                    : null
                );
              })),
          h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "10px" } },
            h("input", {
              type: "text", style: { ...C.input, width: "220px" }, value: modelName,
              placeholder: meta.newNamePlaceholder, "aria-label": "新档位名",
              onChange: (e) => onModelNameInput(e.target.value),
            }),
            h("button", { type: "button", style: C.btn2, disabled: addDisabled, onClick: () => onModelAdd() }, "添加档位"),
            h("span", { style: CFG_STYLE.hint }, addHint)),
          h("div", { style: { ...CFG_STYLE.hint, marginTop: "8px" } },
            `默认档位：${meta.defaultTiers.map((tier) => `${tier.name} → ${tier.provider} / ${tier.model} / ${tier.reasoningEffort}`).join("；")}。`),
          h("div", { style: { ...CFG_STYLE.hint, marginTop: "4px" } },
            "提供方、模型、思考档位都从 DSH 目录下拉选择；provider 与 model 必填，思考档位选「不指定」时配置里省略 reasoningEffort。改提供方 / 模型后，不在新目录里的模型 / 思考档位会自动清空（同 id 能保留则保留）。provider 或 model 没选全的档位不能保存。"),
          issues.length > 0
            ? h("div", { style: { ...C.card, borderColor: "var(--dsw-alias-state-error-primary)", marginTop: "8px" }, "data-work-validation": "1" },
              h("div", { style: { fontWeight: 600, fontSize: "12px", color: "var(--dsw-alias-state-error-primary)" } }, `还不能保存：${issues.length} 个档位需要处理`),
              h("div", { style: { ...CFG_STYLE.hint, marginTop: "3px" } }, issues.join("；")))
            : null
        );
      }

      function renderActionBar(position) {
        const saving = busy === "work";
        const blocked = issues.length > 0;
        return h("div", { style: { ...C.card, display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "6px" }, "data-work-actions": position },
          h("button", { type: "button", style: C.btn, disabled: saving || !dirty || blocked, onClick: () => onSave() }, saving ? "保存中…" : "保存工作配置"),
          h("button", { type: "button", style: C.btn2, disabled: saving || !dirty, onClick: () => onReset() }, "撤销改动"),
          h("span", { style: { fontSize: "12px", color: dirty ? "#c98a1b" : "var(--dsw-alias-label-tertiary)" } }, dirty ? "有未保存的改动" : "已与磁盘一致"),
          blocked ? h("span", { style: { ...CFG_STYLE.hint, color: "var(--dsw-alias-state-error-primary)" } }, "有档位还没选全/合法，修好才能保存") : null,
          h("span", { style: { flex: "1 1 20px" } }),
          h("span", { style: CFG_STYLE.hint }, position === "top" ? "只提交 work 段" : "保存后需重启插件"));
      }

      const mainSection = WORK_PAGE_SECTIONS.find((section) => section.id === "work-main");
      const mainFields = (mainSection?.fields || []).map((path) => CONFIG_FIELD_BY_PATH[path]).filter(Boolean);
      const modelsSection = WORK_PAGE_SECTIONS.find((section) => section.id === "work-models");

      return h("div", { style: { display: "flex", flexDirection: "column" }, "data-work-page": "1" },
        h("div", { style: { display: "flex", alignItems: "baseline", gap: "8px", flexWrap: "wrap", marginBottom: "8px" } },
          h("div", { style: { fontSize: "15px", fontWeight: 600 } }, "工作会话"),
          h("span", { style: { ...CFG_STYLE.hint, wordBreak: "break-all" } }, `配置文件：${v.file ? String(v.file) : "（默认值，还没落盘）"}`)),
        renderActionBar("top"),
        renderConfigWarningsCard(warnings, "work-top"),
        h("div", { style: { ...CFG_STYLE.hint, marginTop: "-2px", marginBottom: "10px" } },
          "保存只提交 work 段，成功后回读同步；保存后需重启插件生效。工作页草稿与「配置」页、空闲钟的草稿互不干扰。"),
        h("div", { style: { ...C.card, marginBottom: "10px" } },
          h("div", { style: { fontWeight: 600, fontSize: "12.5px", marginBottom: "3px" } }, "工作范围"),
          h("div", { style: { ...CFG_STYLE.hint, lineHeight: "17px" } },
            `本页管理 work 全量 ${WORK_FIELD_COUNT} 项：8 个派工 / 会话参数 + work.models 默认 quick/deep 的 6 个档位属性；「配置」页的 ${CONFIG_CENTER_FIELD_COUNT} 项与「空闲钟」的 ${IDLE_FIELD_COUNT} 项不在本页。模型相关项只能从 DSH 实时目录下拉选择。`)),
        renderCatalogCard(),
        h("div", { style: { ...C.card, padding: "12px 14px", marginBottom: "10px" }, "data-work-section": "work-main" },
          h("div", { style: { fontWeight: 600, fontSize: "13px" } }, mainSection?.title || "派工与会话"),
          mainSection?.desc ? h("div", { style: { ...CFG_STYLE.hint, marginTop: "3px", lineHeight: "17px" } }, mainSection.desc) : null,
          h("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(280px,1fr))", gap: "12px 16px", alignItems: "start", marginTop: "10px" } },
            mainFields.map((field) => renderWorkScalarField(field)))),
        h("div", { style: { ...C.card, padding: "12px 14px", marginBottom: "10px" }, "data-work-section": "work-models" },
          h("div", { style: { fontWeight: 600, fontSize: "13px" } }, modelsSection?.title || "模型档位（work.models）"),
          modelsSection?.desc ? h("div", { style: { ...CFG_STYLE.hint, marginTop: "3px", lineHeight: "17px" } }, modelsSection.desc) : null,
          renderWorkModels()),
        renderActionBar("bottom"),
        renderConfigWarningsCard(warnings, "work-bottom")
      );
    }

    const STATUS = {
      pass: { color: "#2fbf71", text: "正常" },
      warn: { color: "#c98a1b", text: "注意" },
      fail: { color: "var(--dsw-alias-state-error-primary)", text: "异常" },
    };

    function OneFishCoreSection() {
      const [tab, setTab] = useState("overview");
      const [busy, setBusy] = useState("");
      const [error, setError] = useState("");
      const [notice, setNotice] = useState("");
      const [warnings, setWarnings] = useState([]);

      const [overview, setOverview] = useState(null);
      const [diagnostics, setDiagnostics] = useState(null);

      const [persona, setPersona] = useState(null);
      const [personaDraft, setPersonaDraft] = useState("");
      const [characters, setCharacters] = useState({ current: "", items: [] });
      const [newCharId, setNewCharId] = useState("");
      const [newCharName, setNewCharName] = useState("");

      const [memories, setMemories] = useState([]);
      const [memoryStats, setMemoryStats] = useState(null);
      const [memoryQuery, setMemoryQuery] = useState("");
      const [memoryTier, setMemoryTier] = useState("");
      const [newText, setNewText] = useState("");
      const [newTier, setNewTier] = useState("active");
      const [newHalfLife, setNewHalfLife] = useState("");
      const [newCategory, setNewCategory] = useState("other");
      const [newTopic, setNewTopic] = useState("");

      const [config, setConfig] = useState(null);
      const [configDraft, setConfigDraft] = useState(null);
      const [configFile, setConfigFile] = useState("");

      const [idle, setIdle] = useState(null);
      const [idlePreview, setIdlePreview] = useState("");

      const [sessions, setSessions] = useState(null);
      const [bootPreview, setBootPreview] = useState("");
      const [bootYesterday, setBootYesterday] = useState(null);
      const [consolidateDay, setConsolidateDay] = useState("");
      const [bootstrapActions, setBootstrapActions] = useState([]);

      // 配置中心草稿状态。新增 hook 只追加在这里，保持前面既有 useState 序号不变
      // （test/client-render.test.mjs 的 seed 顺序依赖它，新增后已同步注释）。
      const [configGroup, setConfigGroup] = useState("basic");
      const [configSearch, setConfigSearch] = useState("");
      const [configListDrafts, setConfigListDrafts] = useState({});
      const [configMapNew, setConfigMapNew] = useState({});
      // 独立草稿：work 页、idleClock 各自一份；与 configDraft 互不覆盖（35-39）。
      const [workDraft, setWorkDraft] = useState(null);
      const [workCatalog, setWorkCatalog] = useState(null);
      const [workModelName, setWorkModelName] = useState("");
      const [workWarnings, setWorkWarnings] = useState([]);
      const [idleDraft, setIdleDraft] = useState(null);

      function flash(label) {
        setNotice(label);
        setWarnings([]);
        setWorkWarnings([]);
      }

      function clearFlash() {
        setError("");
        setNotice("");
      }

      const loadCore = useCallback(async () => {
        const [o, p] = await Promise.all([api("/overview"), api("/persona")]);
        setOverview(o);
        setPersona(p);
        setPersonaDraft((prev) => (prev && prev !== p.text ? prev : p.text || ""));
        try {
          const cs = await api("/characters");
          setCharacters({ current: cs.current || "", items: cs.items || [] });
        } catch {
          // 老版本宿主没有 /characters：页签照常能用，只是没有角色切换。
          setCharacters({ current: "", items: [] });
        }
      }, []);

      const loadMemory = useCallback(async (query, tier) => {
        const params = new URLSearchParams({ limit: "60" });
        if (query) params.set("q", query);
        if (tier) params.set("tier", tier);
        const data = await api(`/memory?${params.toString()}`);
        const entries = data.entries || [];
        setMemories(entries);
        setMemoryStats(data.stats || null);
        return entries;
      }, []);

      const loadConfig = useCallback(async () => {
        const data = await api("/config");
        const next = isPlainObject(data.config) ? data.config : null;
        setConfig(next);
        setConfigDraft(next);
        setConfigFile(data.file || "");
        // 冷加载 / 手动「刷新全部」才重置全部草稿；各页保存走局部同步，不调用这里。
        setIdleDraft(next && isPlainObject(next.idleClock) ? next.idleClock : null);
        setWorkDraft(next && isPlainObject(next.work) ? next.work : null);
        setConfigListDrafts({});
        setConfigMapNew({});
        setWorkModelName("");
      }, []);

      const loadWorkCatalog = useCallback(async () => {
        try {
          const data = await api("/work/model-catalog");
          if (!isPlainObject(data) || !Array.isArray(data.groups)) {
            const broken = {
              ok: false, unavailable: true, error: "模型目录接口返回格式异常",
              groups: [], routableProviders: [], failures: [], providerCount: 0, modelCount: 0,
            };
            setWorkCatalog(broken);
            return broken;
          }
          setWorkCatalog(data);
          return data;
        } catch (e) {
          const unavailable = {
            ok: false, unavailable: true, error: String(e?.message || e),
            groups: [], routableProviders: [], failures: [], providerCount: 0, modelCount: 0,
          };
          setWorkCatalog(unavailable);
          return unavailable;
        }
      }, []);

      const loadIdle = useCallback(async () => {
        setIdle(await api("/idle/status"));
      }, []);

      const loadSessions = useCallback(async () => {
        setSessions(await api("/sessions"));
      }, []);

      const loadDiagnostics = useCallback(async () => {
        setDiagnostics(await api("/diagnostics"));
      }, []);

      const load = useCallback(async () => {
        clearFlash();
        const jobs = [
          ["概览", loadCore()],
          ["记忆", loadMemory("", "")],
          ["配置", loadConfig()],
          ["空闲钟", loadIdle()],
          ["工作模型目录", loadWorkCatalog()],
          ["会话", loadSessions()],
        ];
        const results = await Promise.allSettled(jobs.map(([, job]) => job));
        const failed = results.map((item, index) => (item.status === "rejected" ? jobs[index][0] : "")).filter(Boolean);
        if (failed.length) {
          setError(`这些没加载成功：${failed.join("、")}。多半是插件和宿主版本对不上，重启 DSH 再试；还不行就看「自检」。`);
        }
      }, [loadCore, loadMemory, loadConfig, loadIdle, loadWorkCatalog, loadSessions]);

      useEffect(() => { void load(); }, [load]);

      // ── 人格 ────────────────────────────────────────────────────
      async function savePersona() {
        setBusy("persona"); clearFlash();
        try {
          const saved = await api("/persona", { method: "POST", body: JSON.stringify({ text: personaDraft }) });
          setPersona(saved);
          setPersonaDraft(saved.text || "");
          flash("人格卡已保存，下一轮对话生效");
          await loadCore();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      // ── 记忆 ────────────────────────────────────────────────────
      async function searchMemory() {
        setBusy("memory-search"); clearFlash();
        try {
          const entries = await loadMemory(memoryQuery, memoryTier);
          setNotice(`筛出 ${entries.length} 条`);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function resetMemoryFilter() {
        setMemoryQuery(""); setMemoryTier("");
        setBusy("memory-search"); clearFlash();
        try {
          await loadMemory("", "");
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function addMemory() {
        if (!newText.trim()) return;
        const halfLifeDays = Number(newHalfLife);
        if (!Number.isInteger(halfLifeDays) || (halfLifeDays !== -1 && halfLifeDays <= 0)) {
          setError("halfLifeDays 必须填正整数或 -1（永不衰减）");
          return;
        }
        const stable = ["canon", "preference", "commitment", "open_loop", "decision"].includes(newCategory);
        if (stable && !newTopic.trim()) {
          setError("五类稳定事实（canon/preference/commitment/open_loop/decision）必须填 topic");
          return;
        }
        setBusy("memory"); clearFlash();
        try {
          const payload = {
            text: newText.trim(),
            tier: newTier,
            halfLifeDays,
            topicCategory: newCategory,
            by: "owner",
          };
          if (newTopic.trim()) payload.topic = newTopic.trim();
          await api("/memory", { method: "POST", body: JSON.stringify(payload) });
          setNewText("");
          setNewTopic("");
          flash("记忆已写入");
          await loadMemory(memoryQuery, memoryTier);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function deleteMemory(id) {
        if (!window.confirm("删除这条记忆？设置页可以恢复（软删除）。")) return;
        setBusy(id); clearFlash();
        try {
          await api("/memory/delete", { method: "POST", body: JSON.stringify({ id }) });
          flash("已删除");
          await loadMemory(memoryQuery, memoryTier);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function maintainMemory() {
        setBusy("memory-maintain"); clearFlash();
        try {
          const result = await api("/memory/maintain", { method: "POST", body: JSON.stringify({}) });
          const decayed = Number(result?.decayed?.changed ?? result?.decayed?.count ?? 0);
          const deduped = Number(result?.deduped?.merged ?? result?.deduped?.count ?? 0);
          flash(`维护完成：衰减 ${decayed} 条，去重 ${deduped} 条`);
          await loadMemory(memoryQuery, memoryTier);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      // ── 配置 ────────────────────────────────────────────────────
      function setConfigValue(path, value) {
        setConfigDraft((prev) => setPath(prev || {}, path, value));
      }

      // 词表 / 数组：输入框里保留用户的原始分隔输入（独立草稿），同时把解析后的数组写进配置草稿。
      // 失焦或回车时丢弃原始草稿，显示回规范化的 “a, b”；dirty 按解析后的数组比较。
      function setConfigListInput(path, raw) {
        setConfigListDrafts((prev) => updateListDraft(prev, path, raw));
        setConfigValue(path, parseListInput(raw));
      }

      function commitConfigListInput(path) {
        setConfigListDrafts((prev) => clearListDraft(prev, path));
      }

      function setConfigMapNewKey(mapPath, raw) {
        setConfigMapNew((prev) => ({ ...(isPlainObject(prev) ? prev : {}), [mapPath]: raw }));
      }

      function addConfigMapNewKey(mapPath) {
        const map = CONFIG_MAP_BY_PATH[mapPath];
        if (!map) return;
        const typed = isPlainObject(configMapNew) ? configMapNew[mapPath] : "";
        const key = String(typed ?? "").trim();
        if (!key) return;
        const currentRaw = getPath(configDraft, mapPath);
        const current = isPlainObject(currentRaw) ? currentRaw : {};
        if (map.defaultKeys.includes(key) || Object.prototype.hasOwnProperty.call(current, key)) return;
        setConfigValue(mapPath, { ...current, [key]: map.newValue });
        setConfigMapNew((prev) => ({ ...(isPlainObject(prev) ? prev : {}), [mapPath]: "" }));
      }

      function selectConfigGroup(id) {
        setConfigGroup(id);
        setConfigSearch("");
      }

      async function saveConfig() {
        if (!configDraft) return;
        // 一次保存仍是一个动作；配置中心只提交自己的段（work / idleClock 有各自独立草稿与保存入口）。
        // 这样服务端 applied.live / restart 只会列这次真正动过的段，warnings 也不会混入旧值。
        const patch = buildConfigCenterPatch(config, configDraft);
        if (Object.keys(patch).length === 0) {
          flash("没有未保存的改动");
          return;
        }
        setBusy("config"); clearFlash(); setWarnings([]);
        try {
          const result = await api("/config", { method: "POST", body: JSON.stringify({ config: patch }) });
          const saved = isPlainObject(result.config) ? result.config : configDraft;
          setConfig(saved);
          setConfigDraft(saved);
          setConfigListDrafts({});
          setConfigMapNew({});
          // idleDraft / workDraft 保持不动：其他页签未保存的改动不被配置中心保存冲掉。
          const serverWarnings = Array.isArray(result.warnings) ? result.warnings : [];
          setWarnings(serverWarnings);
          const applied = describeConfigApplied(result.applied);
          const bits = [];
          if (applied.text) bits.push(applied.text);
          if (serverWarnings.length) bits.push(`服务端修正了 ${serverWarnings.length} 项，详见配置页`);
          setNotice(`配置已保存${bits.length ? `；${bits.join("；")}` : ""}`);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      function resetConfigDraft() {
        setConfigDraft(config);
        setConfigListDrafts({});
        setConfigMapNew({});
        setWarnings([]);
        flash("已恢复为当前生效值");
      }

      // ── 工作（独立页签） ────────────────────────────────────────
      function setWorkValue(path, value) {
        setWorkDraft((prev) => setPath(isPlainObject(prev) ? prev : {}, path, value));
      }

      function addWorkTier() {
        if (!workCatalogUsable(workCatalog)) return;
        const currentRaw = getPath(workDraft, "models");
        const result = addWorkModel(isPlainObject(currentRaw) ? currentRaw : {}, workModelName, CONFIG_WORK_MODELS.max);
        if (!result.ok) return;
        setWorkValue("models", result.models);
        setWorkModelName("");
      }

      async function refreshWorkCatalog() {
        setBusy("work-catalog"); clearFlash();
        try {
          const data = await loadWorkCatalog();
          if (data?.unavailable || !Array.isArray(data?.groups)) setError(`模型目录不可用：${data?.error || "未知错误"}`);
          else flash(`模型目录已刷新：${data.providerCount ?? data.groups.length} 个提供方，${data.modelCount ?? 0} 个模型`);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function saveWork() {
        if (!workDraft) return;
        if (!isWorkDirty(config, workDraft)) {
          flash("没有未保存的工作改动");
          return;
        }
        // 保险丝：UI 已经禁用了不合法的保存按钮；这里再校验一遍，防止目录竞态/程序化调用绕过。
        const issues = workModelSelectionIssues(workDraft.models, config?.work?.models, workCatalog);
        if (issues.length) {
          setError(`工作配置还不能保存：${issues.join("；")}`);
          return;
        }
        setBusy("work"); clearFlash(); setWorkWarnings([]);
        try {
          // 只提交 work 段；配置中心与空闲钟的未保存草稿不在 payload 里。
          const result = await api("/config", { method: "POST", body: JSON.stringify({ config: { work: workDraft } }) });
          const savedConfig = isPlainObject(result.config)
            ? result.config
            : { ...(isPlainObject(config) ? config : {}), work: workDraft };
          const savedWork = isPlainObject(savedConfig.work) ? savedConfig.work : workDraft;
          setConfig(savedConfig);
          // 只把 work 合回配置中心草稿，保留配置中心尚未保存的其他字段改动。
          setConfigDraft((prev) => (isPlainObject(prev) ? { ...prev, work: savedWork } : savedConfig));
          setWorkDraft(savedWork);
          setWorkModelName("");
          const serverWarnings = Array.isArray(result.warnings) ? result.warnings : [];
          setWorkWarnings(serverWarnings);
          const applied = describeConfigApplied(result.applied || { live: [], restart: ["work"] });
          const bits = [];
          if (applied.text) bits.push(applied.text);
          if (serverWarnings.length) bits.push(`服务端修正了 ${serverWarnings.length} 项，详见工作页`);
          setNotice(`工作配置已保存${bits.length ? `；${bits.join("；")}` : ""}`);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      function resetWorkDraft() {
        setWorkDraft(isPlainObject(config?.work) ? config.work : null);
        setWorkWarnings([]);
        setWorkModelName("");
        flash("已恢复为当前生效的工作配置");
      }

      // ── 空闲钟（独立草稿） ──────────────────────────────────────
      function setIdleValue(path, value) {
        setIdleDraft((prev) => setPath(isPlainObject(prev) ? prev : {}, path, value));
      }

      async function saveIdle() {
        if (!isPlainObject(idleDraft)) return;
        setBusy("idle"); clearFlash(); setWarnings([]);
        try {
          // 只提交 idleClock；不再调用 loadConfig()（那会冲掉配置中心 / 工作页的未保存草稿）。
          const result = await api("/idle/config", { method: "POST", body: JSON.stringify({ idleClock: idleDraft }) });
          setIdle(result);
          const latest = await api("/idle/config").catch(() => null);
          const savedIdle = isPlainObject(latest?.idleClock) ? latest.idleClock : idleDraft;
          setConfig((prev) => (isPlainObject(prev) ? { ...prev, idleClock: savedIdle } : prev));
          setConfigDraft((prev) => (isPlainObject(prev) ? { ...prev, idleClock: savedIdle } : prev));
          setIdleDraft(savedIdle);
          flash("空闲钟配置已保存，立即生效");
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function previewIdle() {
        setBusy("idle-preview"); clearFlash();
        try {
          const data = await api("/idle/preview");
          setIdlePreview(String(data.text || "(空)"));
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function runIdle() {
        setBusy("idle-run"); clearFlash();
        try {
          const data = await api("/idle/run", { method: "POST" });
          flash(data.fired ? "空闲 prompt 已触发" : `未触发：${data.reason || "未知原因"}`);
          await loadIdle();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      // ── 会话 ────────────────────────────────────────────────────
      function yesterdaySummaryLabel(y) {
        if (!y) return "—";
        const s = y.summary || {};
        if (s.status === "done") return `${y.yesterday} 压缩稿已生成（${s.chars} 字）`;
        if (s.status === "failed") return `${y.yesterday} 压缩失败：${s.error || "原因未知"}`;
        return `${y.yesterday} 压缩稿未生成`;
      }

      function yesterdaySourceLabel(y) {
        if (!y) return "";
        const map = {
          summary: "昨天这段来自压缩稿",
          distill: "压缩稿没有，昨天这段是规则提炼的兜底",
          digest: "压缩稿和档案都没有，昨天这段是日摘要原文",
          none: "昨天没有可用内容",
        };
        return `${y.yesterday}：${map[y.source] || "未知来源"}`;
      }

      async function loadBootPreview() {
        setBusy("bootpack"); clearFlash();
        try {
          const data = await api("/session/bootpack");
          setBootPreview(String(data.text || ""));
          setBootYesterday(data.yesterday || null);
          flash(`开机包 ${data.chars || 0} 字`);
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function ensureSession() {
        setBusy("session-ensure"); clearFlash();
        try {
          const result = await api("/session/ensure", { method: "POST" });
          flash(result.created === false ? "今天的日会话已经在了" : "已新建今日会话");
          await loadSessions();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function consolidate() {
        const day = consolidateDay.trim();
        if (!day) { setError("先填要整理的日期（YYYY-MM-DD）"); return; }
        setBusy("session-consolidate"); clearFlash();
        try {
          const result = await api("/session/consolidate", { method: "POST", body: JSON.stringify({ day }) });
          flash(result.skipped ? `跳过：${result.reason || "已整理过"}` : `已整理 ${day}`);
          await loadSessions();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function retire(sessionId) {
        if (!window.confirm(`让会话 ${sessionId} 退役？这不会删档案。`)) return;
        setBusy("session-retire"); clearFlash();
        try {
          await api("/session/retire", { method: "POST", body: JSON.stringify({ sessionId }) });
          flash("会话已退役");
          await loadSessions();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      // ── 首次使用：一键补齐 ──────────────────────────────────────
      async function runBootstrap() {
        setBusy("bootstrap"); clearFlash();
        try {
          const result = await api("/bootstrap", { method: "POST" });
          setBootstrapActions(result.actions || []);
          const done = result.actions?.filter((item) => item.status === "done").length || 0;
          flash(done ? `已自动补齐 ${done} 项` : "能自动做的都做过了");
          await load();
          await loadDiagnostics().catch(() => {});
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      // ── 角色 ────────────────────────────────────────────────────
      async function switchCharacter(id) {
        if (!id || id === characters.current) return;
        setBusy("character"); clearFlash();
        try {
          await api("/characters/switch", { method: "POST", body: JSON.stringify({ id }) });
          setPersonaDraft("");
          flash(`已切到角色 ${id}`);
          await loadCore();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      async function createCharacter() {
        const id = newCharId.trim();
        if (!id) { setError("新角色 id 不能为空（字母/数字/._-）"); return; }
        setBusy("character-create"); clearFlash();
        try {
          await api("/characters", { method: "POST", body: JSON.stringify({ id, name: newCharName.trim() || id }) });
          setNewCharId("");
          setNewCharName("");
          flash(`已新建角色 ${id}，可以切过去开始写人格`);
          await loadCore();
        } catch (e) {
          setError(String(e?.message || e));
        } finally {
          setBusy("");
        }
      }

      // ── 渲染：概览 ──────────────────────────────────────────────
      function renderOverview() {
        if (!overview) return h(Empty, null, "加载中…");
        const components = overview.components || [];
        const needsSetup = overview.persona?.configured === false || !overview.session?.active;
        return h("div", null,
          needsSetup
            ? h("div", { style: { ...C.card, borderColor: "#2f6fed", marginBottom: "10px" } },
              h("div", { style: { fontWeight: 600, marginBottom: "4px" } }, "这台还没配好"),
              h("div", { style: C.hint },
                overview.persona?.configured === false ? "人格卡还是空的 · " : "",
                !overview.session?.active ? "今天还没有日会话 · " : "",
                "点一下，能自动补的我来补，补不了的会写清楚缺什么。"),
              h("div", { style: { ...C.paste, marginTop: "8px" } },
                h("button", { style: C.btn, disabled: busy === "bootstrap", onClick: runBootstrap }, busy === "bootstrap" ? "处理中…" : "一键初始化"),
                h("span", { style: C.label }, "不会覆盖已有人格卡和配置文件")))
            : null,
          h("div", { style: C.grid },
            h("div", { style: C.card },
              h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "核心"),
              h(Row, { name: "数据目录", value: overview.home }),
              h(Row, { name: "人格", value: overview.persona?.name }),
              h(Row, { name: "人格字数", value: overview.persona?.chars }),
              h(Row, { name: "档案天数", value: overview.archive?.days ?? 0 })),
            h("div", { style: C.card },
              h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "会话"),
              h(Row, { name: "今日", value: overview.session?.currentDay }),
              h(Row, { name: "工作区", value: overview.session?.workspaceTitle }),
              h(Row, { name: "开机包", value: overview.session?.bootPackAt ? "已注入" : "未注入" }),
              h(Row, { name: "状态", value: overview.session?.active ? "active" : "未建立" })),
            h("div", { style: C.card },
              h("div", { style: { fontWeight: 600, marginBottom: "6px" } }, "记忆"),
              h(Row, { name: "总数", value: overview.memory?.total ?? 0 }),
              h(Row, { name: "core", value: overview.memory?.core ?? 0 }),
              h(Row, { name: "active", value: overview.memory?.active ?? 0 }),
              h(Row, { name: "knowledge", value: overview.memory?.knowledge ?? 0 }))),
          h("div", { style: { ...C.card, marginTop: "10px" } },
            h("div", { style: { fontWeight: 600, marginBottom: "4px" } }, "频道组件"),
            components.length === 0
              ? h(Empty, null, "还没有组件登记。装好组件并重启后，这里会列出来。")
              : h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
                components.map((item) => h("div", { key: item.id || item.name, style: { display: "flex", justifyContent: "space-between", gap: "10px", fontSize: "12.5px", padding: "4px 0", borderBottom: ".5px solid var(--dsw-alias-border-l2)" } },
                  h("span", null, `${item.name || item.id || "未命名"}${item.version ? ` · v${item.version}` : ""}`),
                  h("span", { style: C.label }, item.kind || item.type || ""))))),
          h("div", { style: { ...C.hint, marginTop: "10px" } },
            "这是核心面板：只含人格 / 记忆 / 日会话；频道组件是可选件，装了什么这里就显示什么。"));
      }

      // ── 渲染：人格 ──────────────────────────────────────────────
      function renderPersona() {
        if (!persona) return h(Empty, null, "加载中…");
        const dirty = personaDraft !== (persona.text || "");
        const items = characters.items || [];
        return h("div", null,
          h("div", { style: { ...C.card, marginBottom: "10px" } },
            h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" } },
              h("span", { style: C.label }, "当前角色"),
              h("select", {
                style: { ...C.input, width: "220px" },
                value: characters.current || "",
                disabled: busy === "character",
                onChange: (e) => switchCharacter(e.target.value),
              },
              items.length === 0
                ? h("option", { value: "" }, "（还没有角色，用的是内置人格）")
                : null,
              items.map((item) => h("option", { key: item.id, value: item.id }, `${item.name || item.id} · ${item.id}`))),
              h("span", { style: C.label }, `共 ${items.length} 个`)),
            h("div", { style: { ...C.paste, marginTop: "8px" } },
              h("input", { style: { ...C.input, width: "170px" }, placeholder: "新角色 id", value: newCharId, onChange: (e) => setNewCharId(e.target.value) }),
              h("input", { style: { ...C.input, width: "170px" }, placeholder: "显示名（可空）", value: newCharName, onChange: (e) => setNewCharName(e.target.value) }),
              h("button", { style: C.btn2, disabled: busy === "character-create" || !newCharId.trim(), onClick: createCharacter }, busy === "character-create" ? "创建中…" : "新建角色")),
            h("div", { style: { ...C.hint, marginTop: "6px" } },
              "切换角色只改「当前角色」，不动人格正文；记忆按角色分空间，不会串。")),
          h("div", { style: { ...C.label, marginBottom: "6px" } }, `当前人格：${persona.name || "—"} · ${persona.source || "—"}`),
          h("textarea", {
            value: personaDraft,
            onChange: (e) => setPersonaDraft(e.target.value),
            style: { ...C.input, minHeight: "320px", lineHeight: "19px", resize: "vertical" },
          }),
          h("div", { style: { ...C.paste, marginTop: "10px" } },
            h("button", { style: C.btn, disabled: busy === "persona" || !personaDraft.trim(), onClick: savePersona }, busy === "persona" ? "保存中…" : "保存人格卡"),
            h("button", { style: C.btn2, disabled: !dirty, onClick: () => setPersonaDraft(persona.text || "") }, "撤销改动"),
            h("span", { style: C.label }, dirty ? "有未保存的改动" : "已与磁盘一致")),
          h("div", { style: { ...C.hint, marginTop: "6px" } },
            `人格卡上限由配置 personaMaxChars 决定，当前 ${overview?.persona?.chars ?? personaDraft.length} 字。保存后下一轮对话生效。`));
      }

      // ── 渲染：记忆 ──────────────────────────────────────────────
      function renderMemory() {
        const stats = memoryStats || overview?.memory || {};
        return h("div", null,
          h("div", { style: { ...C.paste, marginBottom: "10px" } },
            h("input", {
              style: { ...C.input, flex: "1 1 260px" },
              placeholder: "搜索记忆内容 / 标签",
              value: memoryQuery,
              onChange: (e) => setMemoryQuery(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") void searchMemory(); },
            }),
            h("select", { style: { ...C.input, width: "140px" }, value: memoryTier, onChange: (e) => setMemoryTier(e.target.value) },
              h("option", { value: "" }, "全部层级"),
              h("option", { value: "core" }, "core"),
              h("option", { value: "active" }, "active"),
              h("option", { value: "knowledge" }, "knowledge")),
            h("button", { style: C.btn2, disabled: busy === "memory-search", onClick: searchMemory }, "搜索"),
            h("button", { style: C.btn2, disabled: busy === "memory-search", onClick: resetMemoryFilter }, "重置"),
            h("button", { style: C.btn2, disabled: busy === "memory-maintain", onClick: maintainMemory }, busy === "memory-maintain" ? "维护中…" : "跑一次维护")),
          h("div", { style: { ...C.paste, marginBottom: "10px" } },
            h("input", {
              style: { ...C.input, flex: "1 1 300px" },
              placeholder: "写一条记忆，例如：主人最近在重做设置页",
              value: newText,
              onChange: (e) => setNewText(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") void addMemory(); },
            }),
            h("select", { style: { ...C.input, width: "120px" }, value: newTier, onChange: (e) => setNewTier(e.target.value) },
              h("option", { value: "active" }, "active"),
              h("option", { value: "core" }, "core"),
              h("option", { value: "knowledge" }, "knowledge")),
            h("input", {
              style: { ...C.input, width: "120px" },
              placeholder: "半衰期天数 / -1",
              value: newHalfLife,
              onChange: (e) => setNewHalfLife(e.target.value),
            }),
            h("select", { style: { ...C.input, width: "130px" }, value: newCategory, onChange: (e) => setNewCategory(e.target.value) },
              h("option", { value: "other" }, "other"),
              h("option", { value: "canon" }, "canon"),
              h("option", { value: "preference" }, "preference"),
              h("option", { value: "commitment" }, "commitment"),
              h("option", { value: "open_loop" }, "open_loop"),
              h("option", { value: "decision" }, "decision")),
            h("input", {
              style: { ...C.input, width: "150px" },
              placeholder: "topic（五类必填）",
              value: newTopic,
              onChange: (e) => setNewTopic(e.target.value),
            }),
            h("button", { style: C.btn, disabled: busy === "memory" || !newText.trim(), onClick: addMemory }, "写入")),
          h("div", { style: { ...C.label, marginBottom: "8px" } },
            `共 ${stats.total ?? memories.length} 条 · core ${stats.core ?? 0} · active ${stats.active ?? 0} · knowledge ${stats.knowledge ?? 0}`),
          memories.length === 0
            ? h(Empty, null, memoryQuery || memoryTier ? "这个筛选下没有记忆。" : "还没有记忆。先写一条，召回才有东西可挑。")
            : h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
              memories.map((item) => h("div", { key: item.id, style: { ...C.card, padding: "8px 10px" } },
                h("div", { style: { display: "flex", justifyContent: "space-between", gap: "10px", alignItems: "flex-start" } },
                  h("div", null,
                    h("span", { style: { fontSize: "10.5px", color: "var(--dsw-alias-label-tertiary)", marginRight: "6px" } },
                      `${item.tier}/${item.kind || "fact"}${item.importance ? ` · 重要度 ${item.importance}` : ""}`),
                    h("span", { style: { fontSize: "12.5px" } }, item.text)),
                  h("button", { style: C.btnDanger, disabled: busy === item.id, onClick: () => deleteMemory(item.id) }, "删除"))))));
      }

      // ── 渲染：配置 ──────────────────────────────────────────────
      function renderConfig() {
        if (!configDraft) return h(Empty, null, "加载中…");
        return buildConfigPage({
          draft: configDraft,
          saved: config,
          file: configFile,
          busy,
          warnings,
          activeGroup: configGroup,
          search: configSearch,
          listDrafts: configListDrafts,
          mapNew: configMapNew,
          handlers: {
            onSetValue: setConfigValue,
            onListInput: setConfigListInput,
            onListCommit: commitConfigListInput,
            onMapNewInput: setConfigMapNewKey,
            onMapAdd: addConfigMapNewKey,
            onSelectGroup: selectConfigGroup,
            onSearch: setConfigSearch,
            onSave: saveConfig,
            onReset: resetConfigDraft,
            onGoIdle: () => setTab("idle"),
            onGoWork: () => setTab("work"),
          },
        });
      }

      // ── 渲染：工作 ──────────────────────────────────────────────
      function renderWork() {
        if (!workDraft) return h(Empty, null, "加载中…");
        return buildWorkPage({
          draft: workDraft,
          saved: isPlainObject(config?.work) ? config.work : {},
          catalog: workCatalog,
          file: configFile,
          busy,
          warnings: workWarnings,
          modelName: workModelName,
          handlers: {
            onSetValue: setWorkValue,
            onModelNameInput: setWorkModelName,
            onModelAdd: addWorkTier,
            onRefreshCatalog: refreshWorkCatalog,
            onSave: saveWork,
            onReset: resetWorkDraft,
          },
        });
      }

      // ── 渲染：空闲钟 ────────────────────────────────────────────
      function renderIdle() {
        if (!idleDraft) return h(Empty, null, "加载中…");
        const c = idleDraft;
        const idleMinutes = Math.round(Number(idle?.idleMs || 0) / 60000);
        return h("div", null,
          h("div", { style: { ...C.card, marginBottom: "10px" } },
            h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px" } },
              h("div", null,
                h("div", { style: { fontWeight: 600, marginBottom: "3px" } }, "空闲钟"),
                h("div", { style: C.label }, `已空闲 ${idleMinutes} 分钟 · 会话 ${idle?.active ? "active" : "无"} · ${idle?.enabled ? "已启用" : "已关闭"} · 今日触发 ${idle?.firedToday ?? 0} 次`)),
              toggle(c.enabled === true, (v) => setIdleValue("enabled", v), "启用")),
            h("div", { style: { ...C.hint, marginTop: "6px" } }, "空闲 prompt 是主动开口，不是任务；默认关闭，避免突然打扰。")),
          h(Section, { title: "时间尺度", desc: "空闲越久越可能开口，冷却期管住频率。" },
            h(Field, { text: "最小空闲（分钟）" }, numInput(Math.round(Number(c.minIdleMs || 0) / 60000), (v) => setIdleValue("minIdleMs", Number(v) * 60000), { min: 0, step: 1 })),
            h(Field, { text: "概率尺度（小时）" }, numInput(c.scaleHours, (v) => setIdleValue("scaleHours", v), { min: 0.25, step: 0.25 })),
            h(Field, { text: "曲线形状" }, numInput(c.shape, (v) => setIdleValue("shape", v), { min: 0.25, step: 0.25 })),
            h(Field, { text: "冷却最短（分钟）" }, numInput(Math.round(Number(c.cooldownMinMs || 0) / 60000), (v) => setIdleValue("cooldownMinMs", Number(v) * 60000), { min: 0, step: 1 })),
            h(Field, { text: "冷却最长（分钟）" }, numInput(Math.round(Number(c.cooldownMaxMs || 0) / 60000), (v) => setIdleValue("cooldownMaxMs", Number(v) * 60000), { min: 0, step: 1 })),
            h(Field, { text: "检查间隔（分钟）", hint: "最小 1 分钟" }, numInput(Math.round(Number(c.checkIntervalMs || 60000) / 60000), (v) => setIdleValue("checkIntervalMs", Number(v) * 60000), { min: 1, step: 1 }))),
          h("div", { style: C.paste },
            h("button", { style: C.btn, disabled: busy === "idle", onClick: saveIdle }, busy === "idle" ? "保存中…" : "保存空闲钟配置"),
            h("button", { style: C.btn2, disabled: busy === "idle-preview", onClick: previewIdle }, busy === "idle-preview" ? "读取中…" : "预览 prompt"),
            h("button", { style: C.btn2, disabled: busy === "idle-run", onClick: runIdle }, busy === "idle-run" ? "触发中…" : "立即想一次")),
          h("div", { style: { ...C.hint, marginTop: "6px" } },
            "「立即想一次」是调试用的：只发一条 prompt，不吃今天的额度、也不进冷却，连点几次都行。"),
          idlePreview
            ? h("pre", { style: { ...C.card, whiteSpace: "pre-wrap", wordBreak: "break-word", marginTop: "10px", fontSize: "12px", lineHeight: "18px" } }, idlePreview)
            : h("div", { style: { ...C.hint, marginTop: "8px" } }, "点「预览 prompt」看看真触发时会说什么。"));
      }

      // ── 渲染：会话 ──────────────────────────────────────────────
      function renderSession() {
        if (!sessions) return h(Empty, null, "加载中…");
        const rows = sessions.recent || [];
        const stats = sessions.stats || {};
        return h("div", null,
          h("div", { style: { ...C.card, marginBottom: "10px" } },
            h(Row, { name: "今日", value: stats.currentDay }),
            h(Row, { name: "工作区", value: stats.workspaceTitle }),
            h(Row, { name: "当前会话", value: sessions.active ? `${sessions.active.sessionId}` : "还没有" }),
            h(Row, { name: "开机包", value: sessions.active?.bootPackAt ? "已注入" : "未注入" }),
            h(Row, { name: "昨天压缩稿", value: yesterdaySummaryLabel(sessions.bootYesterday) }),
            h(Row, { name: "待整理", value: stats.pending ?? 0 })),
          h("div", { style: C.paste },
            h("button", { style: C.btn2, disabled: busy === "bootpack", onClick: loadBootPreview }, busy === "bootpack" ? "读取中…" : "预览开机包"),
            h("button", { style: C.btn2, disabled: busy === "session-ensure", onClick: ensureSession }, "新建今日会话"),
            h("input", { style: { ...C.input, width: "150px" }, placeholder: "YYYY-MM-DD", value: consolidateDay, onChange: (e) => setConsolidateDay(e.target.value) }),
            h("button", { style: C.btn2, disabled: busy === "session-consolidate", onClick: consolidate }, "整理指定日期")),
          bootPreview
            ? h("div", { style: { marginTop: "10px" } },
              bootYesterday ? h("div", { style: { ...C.hint, marginBottom: "6px" } }, yesterdaySourceLabel(bootYesterday)) : null,
              h("pre", { style: { ...C.card, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "360px", overflow: "auto", fontSize: "12px", lineHeight: "18px" } }, bootPreview))
            : h("div", { style: { ...C.hint, marginTop: "8px" } }, "开机包是每轮注入的开场上下文，看一眼就知道模型开局拿到什么。"),
          h("div", { style: { ...C.label, margin: "12px 0 6px" } }, "最近的日会话"),
          rows.length === 0
            ? h(Empty, null, "还没有日会话。在 DSH 里发一条消息，或点上面的「新建今日会话」。")
            : h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
              rows.map((item) => h("div", { key: `${item.day}:${item.sessionId}`, style: { ...C.card, padding: "8px 10px" } },
                h("div", { style: { display: "flex", justifyContent: "space-between", gap: "10px", alignItems: "center" } },
                  h("span", { style: { fontSize: "12.5px" } }, `${item.day} · ${item.state || item.status || "—"}`),
                  h("button", { style: C.btn2, disabled: busy === "session-retire", onClick: () => retire(item.sessionId) }, "退役")),
                h("div", { style: { ...C.label, marginTop: "3px", wordBreak: "break-all" } }, item.sessionId),
                h("div", { style: { ...C.label, marginTop: "3px" } },
                  `${item.archivePath ? "档案已写" : "未整理"}${item.consolidatedAt ? ` · ${new Date(item.consolidatedAt).toLocaleString()}` : ""}`)))));
      }

      // ── 渲染：组件 ──────────────────────────────────────────────
      function renderComponents() {
        if (!overview) return h(Empty, null, "加载中…");
        const components = overview.components || [];
        const color = { running: "#2fbf71", starting: "#c98a1b", failed: "var(--dsw-alias-state-error-primary)", stopped: "var(--dsw-alias-label-tertiary)" };
        return h("div", null,
          h("div", { style: { ...C.hint, marginBottom: "10px" } },
            "组件是可选件：装了什么、跑没跑起来，这里看得见。启停归 DSH 插件加载流程，这个面板只读。"),
          components.length === 0
            ? h(Empty, null, "还没有组件登记。装好组件并在 DSH 里重启后，它们会出现在这里。")
            : h("div", { style: { display: "flex", flexDirection: "column", gap: "8px" } },
              components.map((item) => h("div", { key: item.id, style: { ...C.card, padding: "10px 12px" } },
                h("div", { style: { display: "flex", gap: "8px", alignItems: "baseline", flexWrap: "wrap" } },
                  h("span", { style: { fontSize: "13px", fontWeight: 600 } }, item.name || item.id),
                  h("span", { style: { ...C.label, fontSize: "11px" } }, `${item.id}${item.version ? ` · v${item.version}` : ""}`),
                  h("span", { style: { flex: 1 } }),
                  h("span", { style: { color: color[item.status] || "inherit", fontSize: "12px", fontWeight: 600 } }, item.status || "unknown")),
                item.error ? h("div", { style: { ...C.err, marginTop: "4px", wordBreak: "break-all" } }, `启动失败：${item.error}`) : null,
                Array.isArray(item.capabilities) && item.capabilities.length > 0
                  ? h("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "6px" } },
                    item.capabilities.map((cap, index) => h("span", { key: `${item.id}:${cap}:${index}`, style: { ...C.label, border: "1px solid var(--dsw-alias-border-l2)", borderRadius: "999px", padding: "1px 8px", fontSize: "10.5px" } }, String(cap))))
                  : h("div", { style: { ...C.hint, marginTop: "4px" } }, "没有声明能力")))));
      }

      // ── 渲染：自检 ──────────────────────────────────────────────
      function renderDiagnostics() {
        if (!diagnostics) return h(Empty, null, "还没跑自检。");
        const checks = diagnostics.checks || [];
        const summary = diagnostics.summary || {};
        return h("div", null,
          h("div", { style: { ...C.paste, marginBottom: "10px" } },
            h("button", { style: C.btn2, disabled: busy === "diag", onClick: async () => {
              setBusy("diag"); clearFlash();
              try { await loadDiagnostics(); flash("自检已完成"); } catch (e) { setError(String(e?.message || e)); } finally { setBusy(""); }
            } }, busy === "diag" ? "检查中…" : "重新检查"),
            h("button", { style: C.btn2, disabled: busy === "bootstrap", onClick: runBootstrap }, busy === "bootstrap" ? "处理中…" : "一键初始化"),
            h("span", { style: C.label }, `正常 ${summary.pass ?? 0} · 注意 ${summary.warn ?? 0} · 异常 ${summary.fail ?? 0}`)),
          bootstrapActions.length > 0
            ? h("div", { style: { ...C.card, marginBottom: "10px" } },
              h("div", { style: { fontWeight: 600, marginBottom: "6px", fontSize: "12.5px" } }, "初始化结果"),
              h("div", { style: { display: "flex", flexDirection: "column", gap: "4px" } },
                bootstrapActions.map((item) => {
                  const mark = item.status === "done" ? "已完成" : item.status === "failed" ? "失败" : "跳过";
                  const color = item.status === "done" ? "#2fbf71" : item.status === "failed" ? "var(--dsw-alias-state-error-primary)" : "var(--dsw-alias-label-tertiary)";
                  return h("div", { key: item.id, style: { fontSize: "12px" } },
                    h("span", { style: { color, marginRight: "6px" } }, `[${mark}]`),
                    h("span", { style: { fontWeight: 600 } }, item.title),
                    h("span", { style: { ...C.label, marginLeft: "6px" } }, item.detail || ""),
                    item.hint ? h("div", { style: { ...C.hint, marginLeft: "54px" } }, item.hint) : null);
                })))
            : null,
          h("div", { style: { ...C.card, marginBottom: "10px" } },
            h(Row, { name: "版本", value: diagnostics.version }),
            h(Row, { name: "Node", value: diagnostics.node }),
            h(Row, { name: "平台", value: diagnostics.platform }),
            h(Row, { name: "数据目录", value: diagnostics.home }),
            h(Row, { name: "配置文件", value: diagnostics.configFile })),
          h("div", { style: { display: "flex", flexDirection: "column", gap: "6px" } },
            checks.map((item) => {
              const style = STATUS[item.status] || STATUS.warn;
              return h("div", { key: item.id, style: { ...C.card, padding: "8px 10px" } },
                h("div", { style: { display: "flex", gap: "8px", alignItems: "baseline" } },
                  h("span", { style: { color: style.color, fontSize: "12px", fontWeight: 600, flex: "0 0 auto" } }, `● ${style.text}`),
                  h("span", { style: { fontSize: "12.5px", fontWeight: 600 } }, item.title)),
                h("div", { style: { ...C.label, marginTop: "3px", wordBreak: "break-all" } }, item.detail || "—"),
                item.hint ? h("div", { style: { ...C.hint, marginTop: "3px" } }, item.hint) : null);
            })));
      }

      const tabs = [
        ["overview", "概览"],
        ["persona", "人格"],
        ["memory", "记忆"],
        ["idle", "空闲钟"],
        ["work", "工作"],
        ["config", "配置"],
        ["session", "会话"],
        ["components", "组件"],
        ["diag", "自检"],
      ];

      return h("div", { style: { maxWidth: "1020px", margin: "0 auto", color: "var(--dsw-alias-label-primary)", fontSize: "13px", lineHeight: "20px" } },
        h("div", { style: { display: "flex", alignItems: "baseline", gap: "10px", flexWrap: "wrap" } },
          h("h3", { style: { margin: 0, fontSize: "18px" } }, "OneFish"),
          h("span", { style: { ...C.label, fontSize: "11px" } }, "Core v0.2.1 · 人格 / 记忆 / 日会话"),
          h("span", { style: { flex: 1 } }),
          h("button", { style: C.btn2, onClick: () => void load(), disabled: !!busy }, "刷新全部")),
        h("div", { style: { display: "flex", gap: "2px", margin: "12px 0", borderBottom: "1px solid var(--dsw-alias-border-l2)", flexWrap: "wrap" } },
          tabs.map(([id, text]) => h("button", {
            key: id,
            onClick: () => {
              setTab(id);
              if (id === "diag") void loadDiagnostics().catch((e) => setError(String(e?.message || e)));
              if (id === "work" && !workCatalog) void loadWorkCatalog();
            },
            style: {
              border: "none",
              background: "transparent",
              color: tab === id ? "var(--dsw-alias-label-primary)" : "var(--dsw-alias-label-secondary)",
              padding: "7px 10px",
              cursor: "pointer",
              borderBottom: tab === id ? "2px solid #2f6fed" : "2px solid transparent",
              fontSize: "12.5px",
            },
          }, text))),
        error ? h("div", { style: { ...C.err, marginBottom: "8px" } }, `出错：${error}`) : null,
        notice ? h("div", { style: { ...C.ok, marginBottom: "8px" } }, notice) : null,
        h("div", { style: { marginTop: "12px" } },
          tab === "overview" ? renderOverview()
            : tab === "persona" ? renderPersona()
              : tab === "memory" ? renderMemory()
                : tab === "idle" ? renderIdle()
                  : tab === "work" ? renderWork()
                    : tab === "config" ? renderConfig()
                      : tab === "session" ? renderSession()
                        : tab === "components" ? renderComponents()
                          : renderDiagnostics()));
    }

    const NAMES = { nav: "OneFish" };

    function apply(ctx) {
      ctx.effect(
        () => ctx.slots.inject("settings.section", () =>
          ctx.slots.register(
            { name: "settings.section", id: "onefish-core", order: 8, label: () => NAMES.nav },
            OneFishCoreSection,
          ),
          "onefish-core: settings section"),
        "onefish-core: settings section",
      );
    }

    exports.apply = apply;
    exports.inject = ["slots"];
    exports.OneFishCoreSection = OneFishCoreSection;
    // 测试钩子：不改页面行为，只是让回归测试能直接验证写请求的头部和 body。
    exports.__api = api;
    // 配置中心测试钩子：字段元数据 / 分组 / 纯视图 / 纯编辑函数，供测试逐叶核对 DEFAULT_CONFIG。
    exports.__configFields = CONFIG_FIELDS;
    exports.__configCenterFields = CONFIG_FIELDS.filter((field) => !field.path.startsWith("work."));
    exports.__workFields = WORK_FIELDS;
    exports.__configGroups = CONFIG_GROUPS;
    exports.__configMaps = CONFIG_MAPS;
    exports.__configWorkModels = CONFIG_WORK_MODELS;
    exports.__configGroupCounts = CONFIG_GROUP_COUNTS;
    exports.__configCenterCount = CONFIG_CENTER_FIELD_COUNT;
    exports.__workCount = WORK_FIELD_COUNT;
    exports.__workSections = WORK_PAGE_SECTIONS;
    exports.__buildConfigPage = buildConfigPage;
    exports.__buildWorkPage = buildWorkPage;
    exports.__configHelpers = {
      deepEqual,
      getPath,
      isPlainObject,
      parseListInput,
      formatListInput,
      updateListDraft,
      clearListDraft,
      getListInputValue,
      addWorkModel,
      removeWorkModel,
      setWorkModelField,
      buildConfigPatch,
      buildConfigCenterPatch,
      isConfigDirty,
      isConfigCenterDirty,
      isWorkDirty,
      workCatalogInfo,
      workCatalogEfforts,
      workCatalogUsable,
      changeWorkTierSelection,
      workModelSelectionIssues,
      workDefaultModelIssue,
      workLegacyProviderLabel,
      workLegacyModelLabel,
      workLegacyEffortLabel,
      formatWarningValue,
      configPathLabel,
      configTopLevelLabel,
      describeConfigApplied,
      configFieldMetaText,
      configGroupStaticCount,
    };
    exports.__config = {
      fields: CONFIG_FIELDS,
      centerFields: exports.__configCenterFields,
      workFields: WORK_FIELDS,
      groups: CONFIG_GROUPS,
      maps: CONFIG_MAPS,
      workModels: CONFIG_WORK_MODELS,
      workSections: WORK_PAGE_SECTIONS,
      groupCounts: CONFIG_GROUP_COUNTS,
      centerCount: CONFIG_CENTER_FIELD_COUNT,
      workCount: WORK_FIELD_COUNT,
      buildPage: buildConfigPage,
      buildWorkPage,
      helpers: exports.__configHelpers,
    };
    return module.exports;
  },
});
