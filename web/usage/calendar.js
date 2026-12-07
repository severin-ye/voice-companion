// Remove the one-use fragment synchronously, before any network or DOM work.
(() => {
'use strict';
let openingTicket = new URLSearchParams(location.hash.slice(1)).get('ticket');
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
document.addEventListener('DOMContentLoaded', () => {

      "use strict";
      const $ = (s) => document.querySelector(s),
        esc = (s) =>
          String(s ?? "").replace(
            /[&<>"']/g,
            (c) =>
              ({
                "&": "&amp;",
                "<": "&lt;",
                ">": "&gt;",
                '"': "&quot;",
                "'": "&#39;",
              })[c],
          );
      let days = [], first = new Date(Date.now()+9*3600000).toISOString().slice(0,10), last = first;
      let providers = [];
      const names = {
        deepseek: "DeepSeek",
        bailian: "阿里云百炼",
        dashscope: "阿里云百炼",
        aliyun: "阿里云百炼",
        siliconflow: "硅基流动",
        openai: "OpenAI",
        volcengine: "火山引擎",
        doubao: "豆包语音",
        ark: "火山方舟",
      };
      const name = (p) => names[p] || p;
      const businessNames = {
        dream: "梦境整理",
        startup: "启动与恢复",
        consolidation: "记忆整合",
        greeting: "主动问候",
        voice: "语音输入",
        conversation: "日常对话",
        instant: "即时记忆",
        未归类: "未归因业务",
      };
      const moduleNames = {
        "memory.recall": "记忆检索",
        "memory.source-extract": "原文记忆提取",
        "memory.source-verify": "原文记忆核验",
        "memory.source-repair": "原文记忆修复",
        "memory.related": "关联记忆查询",
        "memory.group": "记忆分组",
        "memory.group-verify": "记忆分组核验",
        "memory.rule-check": "记忆规则检查",
        "memory.consolidation": "记忆整合写入",
        "conversation.reply": "对话回复",
        "conversation.preflight": "回答前资料判断",
        "conversation.reply-check": "回答内容核对",
        "conversation.question-check": "可选问句来源核查",
        "conversation.reply-constraint-repair": "回答长度调整",
        "tts.greeting": "问候语音合成",
        "asr.primary": "首次语音识别",
        "asr.risk-review": "识别风险复核",
        "asr.second-pass": "二次语音识别",
        "conversation.memory-obligation": "判断要不要回忆",
        "conversation.obligations": "判断回忆与搜索",
        "search.obligation": "判断要不要搜索",
        "tts.reply": "回复语音合成",
        "asr.confirmation-learning": "语音确认学习",
        "memory.dream": "梦境记忆处理",
        "memory.reconcile": "记忆冲突核对",
        "tool.search": "联网搜索调用",
        "search.reasoning": "搜索结果推理",
        "memory.recovery": "记忆恢复",
        "memory.merge-verify": "记忆合并核验",
        "memory.instant": "即时记忆写入",
        "conversation.memory-claim-check": "记忆陈述核验",
        unattributed: "未归因模块",
        "growth.assessment": "成长评估",
        "memory.dream-boundary": "梦境边界核验",
      };
      const business = (p) => businessNames[p] || p,
        moduleName = (p) => moduleNames[p] || p;
      const state = {
        api: "all",
        start: first,
        end: last,
        month: last.slice(0, 7),
        view: "pie",
        mode: "single",
        anchor: null,
        drill: null,
      };
      const colors = [
        "#2b7357",
        "#81a876",
        "#c3b778",
        "#5d8c8d",
        "#ad8e6e",
        "#a4b6a0",
        "#526c52",
        "#d2c7a6",
      ];
      function n(v) {
        return Number(v) || 0;
      }
      function fmt(v) {
        v = n(v);
        if (v === 0) return "0";
        if (v > 0 && v < 0.000001) return "＜0.000001";
        if (v < 0.01) return v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
        if (v < 1) return v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
        return v.toFixed(2);
      }
      function sum(groups) {
        return groups.reduce(
          (a, g) => {
            a.calls += n(g.calls);
            a.known += n(g.knownEstimateCalls);
            a.unknown += n(g.unknownCostCalls);
            a.min += n(g.estimatedMin);
            a.max += n(g.estimatedMax);
            for (const [k, v] of Object.entries(g.usage || {}))
              if (typeof v === "number") a.usage[k] = (a.usage[k] || 0) + v;
            return a;
          },
          { calls: 0, known: 0, unknown: 0, min: 0, max: 0, usage: {} },
        );
      }
      function money(a) {
        if (!a.calls) return "尚无记录";
        if (a.calls > 0 && a.known === 0 && a.unknown > 0) return "金额未知";
        return (
          "¥" +
          fmt(a.min) +
          (Math.abs(a.max - a.min) > 0.00000001 ? "–" + fmt(a.max) : "") +
          (a.unknown ? " + 未知" : "")
        );
      }
      function filteredGroups(day, api = state.api) {
        return day.groups.filter((g) => api === "all" || g.provider === api);
      }
      function selectedDays() {
        return days.filter((d) => d.date >= state.start && d.date <= state.end);
      }
      function groupsForRange(api = state.api) {
        return selectedDays().flatMap((d) => filteredGroups(d, api));
      }
      function labelRange() {
        return state.start === state.end
          ? state.start
          : state.start + " 至 " + state.end;
      }
      const usageLabels = {
        inputTokens: "输入 token",
        outputTokens: "输出 token",
        cachedInputTokens: "缓存输入",
        cacheHitTokens: "缓存命中",
        cacheMissTokens: "未命中",
        totalTokens: "token",
        characters: "字符",
        audioSeconds: "音频秒",
        durationSeconds: "秒",
        searchRequests: "搜索请求",
        requests: "请求",
        tokens: "token",
        textCharacters: "字符",
        reasoningTokens: "推理 token",
        inputAudioMs: "输入音频毫秒",
        outputAudioMs: "输出音频毫秒",
        outputBytes: "输出字节",
        billableRequests: "计费请求",
      };
      function usageText(a) {
        return (
          Object.entries(a.usage)
            .filter(([k, v]) => v > 0)
            .map(([k, v]) =>
              k === "inputAudioMs" || k === "outputAudioMs"
                ? `${k === "inputAudioMs" ? "输入音频" : "输出音频"} ${fmt(v / 1000)} 秒（${fmt(v / 60000)} 分钟）`
                : `${usageLabels[k] || k} ${Number.isInteger(v) ? v.toLocaleString() : fmt(v)}`,
            )
            .join(" / ") || "暂无用量明细"
        );
      }
      function groupBy(gs, key) {
        const m = new Map();
        for (const g of gs) {
          const k = g[key] || "未归类";
          if (!m.has(k)) m.set(k, []);
          m.get(k).push(g);
        }
        return [...m]
          .map(([label, groups]) => ({ label, groups, ...sum(groups) }))
          .sort((a, b) => b.max - a.max || b.calls - a.calls);
      }
      function updateInputs() {
        $("#startDate").value = state.start;
        $("#endDate").value = state.end;
        $("#apiFilter").value = state.api;
      }
      function setRange(start, end) {
        revision++;
        state.start = start;
        state.end = end;
        state.month = end.slice(0, 7);
        state.drill = null;
        state.anchor = null;
        status("筛选已更改，正在读取；当前为缓存数据。");
        $("#rangeError").hidden = true;
        updateInputs();
        render();
        load();
      }
      function renderCards() {
        const all = [
          { id: "all", label: "所有 API" },
          ...providers
            .map((p) => ({ id: p, label: name(p), ...sum(groupsForRange(p)) }))
            .sort(
              (a, b) =>
                (a.known === 0 && a.unknown > 0) -
                  (b.known === 0 && b.unknown > 0) || b.max - a.max,
            ),
        ];
        $("#apiCards").innerHTML = all
          .map((p) => {
            const a = sum(groupsForRange(p.id));
            return `<button class="api-card ${state.api === p.id ? "active" : ""}" data-api="${esc(p.id)}" aria-pressed="${state.api === p.id}"><span class="api-name">${esc(p.label)}</span><strong class="money">${esc(money(a).replace(" + 未知", ""))}</strong><small>${a.calls.toLocaleString()} 次调用${a.unknown ? " / " + a.unknown + " 次金额未知" : ""}</small></button>`;
          })
          .join("");
        $("#overviewRange").textContent = labelRange() + " · 人民币估算";
      }
      function renderCalendar() {
        const [y, m] = state.month.split("-").map(Number);
        $("#monthTitle").textContent = y + " 年 " + m + " 月";
        const offset = (new Date(y, m - 1, 1).getDay() + 6) % 7;
        const count = new Date(y, m, 0).getDate();
        let html = "<span></span>".repeat(offset);
        for (let day = 1; day <= count; day++) {
          const date = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
            record = days.find((d) => d.date === date),
            a = record ? sum(filteredGroups(record)) : null;
          const inRange = date >= state.start && date <= state.end,
            edge = date === state.start || date === state.end;
          html += `<button class="day ${inRange ? "range" : ""} ${edge ? "edge" : ""} ${record?.partial ? "partial" : ""}" data-date="${date}" ${date < first || date > last ? "disabled" : ""} aria-label="${date}，${record ? esc(money(a)) + (record.partial ? "，部分覆盖" : "") : "未采集"}" ${edge ? 'aria-pressed="true"' : ""}><span>${day}</span><span class="day-cost">${record ? esc(!a.calls ? "—" : a.known === 0 && a.unknown ? "未知" : a.max > 0 && a.max < 0.01 ? "<0.01" : a.max.toFixed(2)) : "—"}</span></button>`;
        }
        $("#calendar").innerHTML = html;
        $("#prevMonth").disabled = state.month <= first.slice(0, 7);
        $("#nextMonth").disabled = state.month >= last.slice(0, 7);
        $("#singleMode").classList.toggle("selected", state.mode === "single");
        $("#rangeMode").classList.toggle("selected", state.mode === "range");
        $("#singleMode").setAttribute("aria-pressed", state.mode === "single");
        $("#rangeMode").setAttribute("aria-pressed", state.mode === "range");
        $("#calendarHelp").textContent = state.anchor
          ? "已选 " + state.anchor + "；再点一个日期完成区间（可向前选）。"
          : state.mode === "range"
            ? "依次点两个日期选择区间；同一天点两次可查看单日。"
            : "点日期查看当天费用。切换“选择区间”可选择两个端点。";
      }
      function rowCost(a) {
        return `<span class="right">${esc(money(a))}<small>${a.calls} 次调用${a.unknown ? " · " + a.unknown + " 次未知" : ""}</small></span>`;
      }
      function renderTree(gs, total) {
        return `<div class="tree">${groupBy(gs, "provider")
          .map(
            (api) =>
              `<details open data-node="${esc(api.label)}"><summary><span class="label">${esc(name(api.label))}</span>${rowCost(api)}</summary><div class="children">${groupBy(
                api.groups,
                "trigger",
              )
                .map(
                  (b) =>
                    `<details data-node="${esc(api.label+'/'+b.label)}"><summary><span class="label">${esc(business(b.label))}</span>${rowCost(b)}</summary><div class="children">${groupBy(
                      b.groups,
                      "stage",
                    )
                      .map(
                        (mod) =>
                          `<div class="leaf"><div class="label">${esc(moduleName(mod.label))}<div class="bar"><i data-width="${total.max ? (mod.max ? Math.max(0.3, (mod.max / total.max) * 100) : 0) : 0}%"></i></div><details class="usage-details"><summary>查看用量</summary><p>${esc(usageText(mod))}</p></details></div>${rowCost(mod)}</div>`,
                      )
                      .join("")}</div></details>`,
                )
                .join("")}</div></details>`,
          )
          .join("")}</div>`;
      }
      function renderPie(gs, total) {
        let level = state.api === "all" ? "provider" : "trigger",
          source = gs,
          back = "";
        if (state.drill) {
          if (state.drill.provider) {
            source = source.filter((g) => g.provider === state.drill.provider);
            level = "trigger";
          }
          if (state.drill.trigger) {
            source = source.filter(
              (g) => (g.trigger || "未归类") === state.drill.trigger,
            );
            level = "stage";
          }
          back = `<button class="back" id="pieBack">‹ 返回上一层</button><p class="breadcrumb muted">${esc([state.drill.provider ? name(state.drill.provider) : name(state.api), state.drill.trigger ? business(state.drill.trigger) : null].filter(Boolean).join(" / "))}</p>`;
        }
        const buckets = groupBy(source, level),
          a = sum(source),
          known = buckets.filter((b) => b.max > 0);
        if (!known.length)
          return (
            back +
            '<div class="empty">' +
            (a.unknown
              ? "本层调用的费用未知，无法计算占比。"
              : "本层没有正额估算费用，暂不绘制饼图。") +
            "<br><small>可选择其他 API 或日期查看。</small></div>"
          );
        let angle = -Math.PI / 2;
        const slices = known
          .map((b, i) => {
            const size = (b.max / a.max) * Math.PI * 2,
              from = angle;
            angle += size;
            const x1 = 150 + 118 * Math.cos(from),
              y1 = 150 + 118 * Math.sin(from),
              x2 = 150 + 118 * Math.cos(angle),
              y2 = 150 + 118 * Math.sin(angle);
            return known.length === 1
              ? `<circle cx="150" cy="150" r="118" fill="${colors[i % colors.length]}"><title>${esc(b.label)} ${esc(money(b))}</title></circle>`
              : `<path d="M150,150 L${x1},${y1} A118,118 0 ${size > Math.PI ? 1 : 0},1 ${x2},${y2} Z" fill="${colors[i % colors.length]}" stroke="white" stroke-width="2"><title>${esc(b.label)} ${esc(money(b))}</title></path>`;
          })
          .join("");
        return (
          back +
          `<div class="pie-layout"><div class="pie-box"><svg viewBox="0 0 300 300" role="img" aria-label="${esc(level === "provider" ? "API" : level === "trigger" ? "业务" : "模块")}费用占比，基于已知估算上限">${slices}<circle cx="150" cy="150" r="78" fill="white"/></svg><div class="pie-center"><small>已知估算上限</small><b>¥${fmt(a.max)}</b><small>${level === "provider" ? "按 API" : level === "trigger" ? "按业务" : "按模块"}</small></div></div><div class="legend">${buckets
            .map((b) => {
              const idx = known.indexOf(b),
                percent = a.max > 0 ? (b.max / a.max) * 100 : 0;
              return `<button data-bucket="${esc(b.label)}" data-level="${level}" ${level === "stage" ? "disabled" : ""} aria-label="${esc(level === "provider" ? name(b.label) : level === "trigger" ? business(b.label) : moduleName(b.label))}，${b.max ? percent.toFixed(1) + "%" : "不计占比"}${level !== "stage" ? "，查看下一级" : ""}"><span class="swatch" data-color="${idx >= 0 ? colors[idx % colors.length] : "#e0e3dc"}"></span><span class="legend-text">${esc(level === "provider" ? name(b.label) : level === "trigger" ? business(b.label) : moduleName(b.label))}<small class="block">${b.calls} 次调用${level !== "stage" ? " · 点击展开" : ""}${b.unknown ? " · " + b.unknown + " 次未知" : ""}</small></span><span class="legend-value">${b.max ? (percent < 0.1 ? "＜0.1" : percent.toFixed(1)) + "%" : "不计占比"}<small>${esc(money(b))}</small></span></button>`;
            })
            .join("")}</div></div>`
        );
      }
      function render() {
        const expansion = new Map([...document.querySelectorAll('.tree details[data-node]')].map(el=>[el.dataset.node,el.open]));
        renderCards();
        renderCalendar();
        const gs = groupsForRange(),
          a = sum(gs),
          partial = selectedDays()
            .filter((d) => d.partial)
            .map((d) => d.date);
        $("#chartTitle").textContent =
          labelRange() +
          " · " +
          (state.api === "all" ? "所有 API" : name(state.api));
        $("#summary").innerHTML =
          `<div><small>估算花销</small><strong>${esc(money(a))}</strong></div><div><small>调用次数</small><strong>${a.calls.toLocaleString()}</strong></div><div><small>金额未知</small><strong>${a.unknown.toLocaleString()} <span class="small">次</span></strong></div>`;
        $("#notice").textContent =
          (a.unknown
            ? `${a.unknown} 次调用金额未知，未计入图形比例。`
            : "当前选择内，有记录的调用均有既有价目估算。") +
          (partial.length
            ? " " + partial.join("、") + " 仅覆盖已采集时段。"
            : "");
        $("#treeToggle").classList.toggle("selected", state.view === "tree");
        $("#pieToggle").classList.toggle("selected", state.view === "pie");
        $("#treeToggle").setAttribute("aria-pressed", state.view === "tree");
        $("#pieToggle").setAttribute("aria-pressed", state.view === "pie");
        $("#visualization").innerHTML = !a.calls
          ? '<div class="empty">该 API 在所选已采集时段没有调用记录。<br><small>切换“所有 API”或“所有记录”查看其他费用。</small></div>'
          : state.view === "tree"
            ? renderTree(gs, a)
            : renderPie(gs, a);
        document.querySelectorAll('.tree details[data-node]').forEach(el=>{if(expansion.has(el.dataset.node))el.open=expansion.get(el.dataset.node);});
        document.querySelectorAll('[data-width]').forEach(el => { el.style.width = el.dataset.width; });
        document.querySelectorAll('[data-color]').forEach(el => { el.style.backgroundColor = el.dataset.color; });
      }
      document.querySelectorAll('[data-width]').forEach(el => { el.style.width = el.dataset.width; });
      document.querySelectorAll('[data-color]').forEach(el => { el.style.backgroundColor = el.dataset.color; });
      $("#apiFilter").innerHTML =
        '<option value="all">所有 API</option>' +
        providers
          .map((p) => `<option value="${esc(p)}">${esc(name(p))}</option>`)
          .join("");
      for (const el of [$("#startDate"), $("#endDate")]) {
        el.min = first;
        el.max = last;
      }
      $("#apiFilter").addEventListener("change", (e) => {
        state.api = e.target.value;
        state.drill = null;
        render();
      });
      $("#apiCards").addEventListener("click", (e) => {
        const b = e.target.closest("[data-api]");
        if (b) {
          state.api = b.dataset.api;
          state.drill = null;
          updateInputs();
          render();
        }
      });
      $("#filters").addEventListener("submit", (e) => {
        e.preventDefault();
        const start = $("#startDate").value,
          end = $("#endDate").value;
        if (
          !start ||
          !end ||
          start > end ||
          start < first ||
          end > last ||
          false
        ) {
          $("#rangeError").textContent =
            "请选择采集范围内的有效日期，并确保开始日期不晚于结束日期。可点“所有记录”恢复。";
          $("#rangeError").hidden = false;
          return;
        }
        setRange(start, end);
      });
      document.querySelectorAll("[data-quick]").forEach((b) =>
        b.addEventListener("click", () => {
          let start = first;
          if (b.dataset.quick === "today") start = last;
          if (b.dataset.quick === "week") {
            const d = new Date(last + "T12:00:00Z");
            d.setUTCDate(d.getUTCDate() - 6);
            start = [first, d.toISOString().slice(0, 10)].sort().at(-1);
          }
          setRange(start, last);
        }),
      );
      $("#calendar").addEventListener("click", (e) => {
        const b = e.target.closest("[data-date]");
        if (!b || b.disabled) return;
        const date = b.dataset.date;
        if (state.mode === "single") {
          setRange(date, date);
        } else if (!state.anchor) {
          state.anchor = date;
          renderCalendar();
        } else {
          const [start, end] = [state.anchor, date].sort();
          setRange(start, end);
        }
      });
      function moveMonth(delta) {
        const [y, m] = state.month.split("-").map(Number);
        const date = new Date(Date.UTC(y, m - 1 + delta, 1));
        state.month = date.toISOString().slice(0, 7);
        revision++; renderCalendar(); load();
      }
      $("#prevMonth").onclick = () => moveMonth(-1);
      $("#nextMonth").onclick = () => moveMonth(1);
      $("#singleMode").onclick = () => {
        state.mode = "single";
        state.anchor = null;
        renderCalendar();
      };
      $("#rangeMode").onclick = () => {
        state.mode = "range";
        state.anchor = null;
        renderCalendar();
      };
      $("#treeToggle").onclick = () => {
        state.view = "tree";
        render();
      };
      $("#pieToggle").onclick = () => {
        state.view = "pie";
        render();
      };
      $("#visualization").addEventListener("click", (e) => {
        if (e.target.closest("#pieBack")) {
          if (state.drill?.trigger && state.api === "all")
            state.drill = { provider: state.drill.provider };
          else state.drill = null;
          render();
          return;
        }
        const b = e.target.closest("[data-bucket]");
        if (!b || b.disabled) return;
        if (b.dataset.level === "provider")
          state.drill = { provider: b.dataset.bucket };
        else if (b.dataset.level === "trigger")
          state.drill = { ...(state.drill || {}), trigger: b.dataset.bucket };
        render();
      });

      let revision = 0, busy = false, timer, closed = false, authorized = true, at = null, catalogReady = false, initializing = false;
      const controllers = new Set(), chunks = new Map();
      const status = message => { $('#liveStatus').textContent = message; };
      function stop() { clearTimeout(timer); for (const c of controllers) c.abort(); }
      async function request(path, options = {}) {
        const c = new AbortController(); controllers.add(c); const timeout = setTimeout(() => c.abort(), 15000);
        try {
          const response = await fetch(path, { ...options, credentials:'same-origin', cache:'no-store', signal:c.signal });
          if (response.status === 401) { authorized = false; $('#login').hidden = false; throw new Error('会话失效，请从应用重新打开费用看板'); }
          if (!response.ok) throw new Error('账本暂时不可用');
          return await response.json();
        } finally { clearTimeout(timeout); controllers.delete(c); }
      }
      function monthAfter(month) { const [y,m] = month.split('-').map(Number); return new Date(Date.UTC(y,m,1)).toISOString().slice(0,7); }
      function neededMonths() {
        const months = new Set([state.month]); let month = state.start.slice(0,7);
        while (month <= state.end.slice(0,7)) { months.add(month); month = monthAfter(month); if (months.size > 240) throw new Error('单次最多查看 20 年，请缩小日期范围'); }
        return [...months].sort();
      }
      function ensureLoaded() { return catalogReady ? load() : init(); }
      async function load() {
        if (!catalogReady) return init();
        clearTimeout(timer);
        if (busy || document.hidden || closed || !authorized) return;
        busy = true; const version = revision;
        try {
          const staged = new Map(chunks);
          const today = new Date(Date.now()+9*3600000).toISOString().slice(0,10);
          if (today !== last) { const following = state.end === last; last = today; if (following) state.end = today; for (const el of [$('#startDate'),$('#endDate')]) el.max = last; }
          for (const month of neededMonths()) {
            if (version !== revision || document.hidden) return;
            const from = month+'-01T00:00:00+09:00', to = new Date(Date.parse(monthAfter(month)+'-01T00:00:00+09:00')-1).toISOString();
            const previous = chunks.get(month), query = new URLSearchParams({from,to,environment:'production'});
            if (previous) query.set('afterSeq', previous.cursor);
            const result = await request('/api/usage/daily?'+query);
            const byDay = new Map(previous?.days || []);
            for (const date of result.replacementDays || []) byDay.delete(date);
            for (const group of result.groups) { let d = byDay.get(group.date); if (!d) { d = { date:group.date, groups:[], partial:group.date === first || group.date === last }; byDay.set(group.date,d); } else if (previous?.days?.get(group.date) === d) { d = {...d,groups:[]}; byDay.set(group.date,d); } d.groups.push(group); }
            staged.set(month, {cursor:String(result.cursor), days:byDay});
            if (result.health?.writeCoverageComplete === false) throw new Error('账本写入覆盖不完整，保留上次数据，请核对服务');
          }
          if (version !== revision || document.hidden || !authorized) return;
          chunks.clear(); for (const [month,value] of staged) chunks.set(month,value);
          while (chunks.size > 240) chunks.delete(chunks.keys().next().value);
          days = [...chunks.values()].flatMap(c => [...c.days.values()]).sort((a,b)=>a.date.localeCompare(b.date));
          providers = [...new Set(days.flatMap(d=>d.groups.map(g=>g.provider)))].sort();
          $('#apiFilter').innerHTML = '<option value="all">所有 API</option>'+providers.map(p=>`<option value="${esc(p)}">${esc(name(p))}</option>`).join('');
          at = new Date().toISOString(); updateInputs(); render();
          $('#snapshot').textContent = '实时账本 · 韩国时间';
          status('实时更新 · '+new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Seoul',hour12:false})+' · 每 10 秒刷新');
          $('#coverage').textContent = `账本始于 ${first}。灰色日期尚无调用记录，不代表零费用；首日和今日仅覆盖已记录时段。日期按 Asia/Seoul 计算。`;
          $('#footer').textContent = '读取语音陪伴助手服务的生产调用账本，不发起模型调用。金额为既有价目估算，未知费用不计入比例，实际扣费须核对供应商账单。';
          $('#login').hidden = true;
        } catch(error) { status((at ? '数据已陈旧，保留 '+new Date(at).toLocaleString('zh-CN',{timeZone:'Asia/Seoul'})+' 的数据。' : '尚未取得账本数据。') + (authorized ? ((error && error.message === '账本写入覆盖不完整，保留上次数据，请核对服务') ? error.message : '连接失败，10 秒后重试。') : '请从应用重新打开或使用连接凭据。')); }
        finally { busy = false; if (!closed && authorized && !document.hidden) timer = setTimeout(load,version !== revision ? 0 : 10000); }
      }
      async function init() {
        if (initializing || document.hidden || closed || !authorized) return;
        clearTimeout(timer); initializing = true;
        try {
          if (openingTicket) { const ticket = openingTicket; openingTicket = null; await request('/api/usage/session',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ticket})}); }
          const catalog = await request('/api/usage/catalog');
          first = new Date(Date.parse(catalog.coverage.recordingStartedAt)+9*3600000).toISOString().slice(0,10);
          last = new Date(Date.now()+9*3600000).toISOString().slice(0,10);
          state.end = last; const week = new Date(Date.parse(last+'T00:00:00Z')-6*86400000).toISOString().slice(0,10); state.start = first > week ? first : week; state.month = last.slice(0,7);
          for (const el of [$('#startDate'),$('#endDate')]) { el.min = first; el.max = last; }
          catalogReady = true; updateInputs(); render(); await load();
        } catch { status('连接已失效或服务暂不可用，请从应用重新打开费用看板。'); if(authorized && !document.hidden && !closed) timer=setTimeout(ensureLoaded,10000); }
        finally { initializing = false; }
      }
      $('#refresh').onclick = () => { if(authorized) ensureLoaded(); else $('#credential').focus(); };
      $('#connect-form').onsubmit = async event => {
        event.preventDefault(); let token = $('#credential').value.trim();
        try { if (token.startsWith('{')) { const parsed = JSON.parse(token); if(parsed.origin !== location.origin) throw new Error('origin'); token = parsed.token; }
          await request('/api/access',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})}); $('#credential').value=''; token=''; authorized=true; await init();
        } catch { $('#login-message').textContent='连接失败，请检查服务器与凭据。'; }
      };
      document.addEventListener('visibilitychange',()=> { if(document.hidden) { stop(); if(at) status('页面已暂停刷新，显示上次数据。'); } else if(authorized) ensureLoaded(); });
      window.addEventListener('pagehide',()=>{closed=true;stop();});
      window.addEventListener('pageshow',()=>{closed=false;if(authorized)ensureLoaded();});
      window.addEventListener('online',()=>{if(authorized)ensureLoaded();});
      updateInputs(); render(); init();

});
})();
