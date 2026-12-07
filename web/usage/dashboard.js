(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const state = { summary: null, events: null, catalog: null, balances: null, at: null, timer: null, busy: false, authorized: true, failures: 0, revision: 0, exporting: false, closed: false };
  const controllers = new Set();
  const text = (id, value) => { $(id).textContent = value; };
  const node = (tag, value, cls) => { const n = document.createElement(tag); if (value !== undefined) n.textContent = value; if (cls) n.className = cls; return n; };
  const n = value => Number.isFinite(value) ? value : 0;
  const num = value => n(value).toLocaleString('zh-CN', { maximumFractionDigits: 4 });
  const money = value => '¥ ' + n(value).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 5 });
  const date = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '时间未知';
  const providers = { deepseek: 'DeepSeek', doubao: '豆包', ark: '火山方舟', aliyun: '阿里云', cosyvoice: 'CosyVoice', breeze: 'Breeze' };
  const triggers = { consolidation: '全库记忆整理', dream: '梦境记忆', instant: '即时记忆', explicit: '明确记忆', manual: '手动记忆任务', startup: '启动记忆任务' };
  function category(g) {
    if (g.service === 'search') return '搜索请求';
    if (g.service === 'fetch') return '网页读取';
    if (/^search\.(reasoning|obligation)/.test(g.stage || '')) return g.stage.startsWith('search.obligation') ? '搜索义务判断' : '搜索推理';
    if (/tts/i.test(g.service)) return '语音合成';
    if (/asr/i.test(g.service)) return '语音识别';
    if (/embedding/i.test(g.service)) return '向量服务';
    if (triggers[g.trigger]) return triggers[g.trigger];
    if (g.stage === 'conversation.obligations') return '回忆与搜索判断';
    if (g.stage === 'conversation.memory-obligation') return '回忆判断';
    if (/^conversation\./.test(g.stage || '')) return '聊天生成';
    if (/^memory\./.test(g.stage || '')) return '其他记忆处理';
    return ({ greeting: '主动问候', voice: '语音处理' })[g.trigger] || g.stage || g.service || '未归因';
  }
  function cost(a) {
    if (!a || !a.calls) return '尚无记录';
    if (!a.knownEstimateCalls) return '费用未知';
    const lo = n(a.estimatedMin), hi = n(a.estimatedMax);
    return Math.abs(lo - hi) < 1e-9 ? money(lo) : money(lo) + ' ～ ' + money(hi);
  }
  function query() {
    const to = new Date(), from = new Date(to);
    if ($('period').value === 'today') from.setHours(0, 0, 0, 0); else from.setTime(to.getTime() - Number($('period').value) * 86400000);
    const q = new URLSearchParams({ from: from.toISOString(), to: to.toISOString(), environment: $('environment').value });
    if ($('provider').value) q.set('provider', $('provider').value);
    const focus = $('focus').value;
    if (focus) { const i = focus.indexOf(':'); q.set(focus.slice(0, i), focus.slice(i + 1)); }
    return q;
  }
  function stop() { clearTimeout(state.timer); state.timer = null; }
  function unauthorized() { state.authorized = false; stop(); for (const c of controllers) c.abort(); $('login').hidden = false; text('connection', '需要连接'); text('update', state.at ? '连接已失效；下方保留上次成功数据：' + date(state.at) : '请先连接以读取账本'); $('export').disabled = true; }
  async function request(path, options = {}) {
    const controller = new AbortController(); controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const r = await fetch(path, { ...options, credentials: 'same-origin', cache: 'no-store', signal: controller.signal });
      if (r.status === 401) { unauthorized(); throw new Error('unauthorized'); }
      if (!r.ok) throw new Error('request-failed');
      return await r.json();
    } finally { clearTimeout(timeout); controllers.delete(controller); }
  }
  function addOptions(summary) {
    const seen = new Set([...$('provider').options].map(o => o.value));
    const stages = new Set([...$('stage-options').children].map(o => o.value));
    for (const g of summary.groups || []) {
      if (g.provider && !seen.has(g.provider)) { const o = node('option', providers[g.provider] || g.provider); o.value = g.provider; $('provider').append(o); seen.add(g.provider); }
      if (g.stage && !stages.has('stage:' + g.stage)) { const o = node('option', category(g) + ' / ' + g.stage); o.value = 'stage:' + g.stage; $('stage-options').append(o); stages.add(o.value); }
    }
  }
  function render() {
    const s = state.summary, t = s.totals;
    addOptions(s); text('cost', cost(t)); text('cost-note', `${num(t.calls)} 次调用；${num(t.knownEstimateCalls)} 次有已知估算。金额不是供应商账单。`);
    $('unknown').hidden = !t.unknownCostCalls; text('unknown', `另有 ${num(t.unknownCostCalls)} 次调用费用未知，未包含在上述金额中。`);
    const buckets = new Map();
    for (const g of s.groups || []) { const k = category(g); const b = buckets.get(k) || { label: k, calls: 0, knownEstimateCalls: 0, unknownCostCalls: 0, estimatedMin: 0, estimatedMax: 0 }; for (const key of ['calls', 'knownEstimateCalls', 'unknownCostCalls', 'estimatedMin', 'estimatedMax']) b[key] += n(g[key]); buckets.set(k, b); }
    const groups = [...buckets.values()].sort((a,b) => b.estimatedMax - a.estimatedMax || b.calls - a.calls);
    const best = groups.find(g => g.knownEstimateCalls);
    text('largest', best ? best.label : t.calls ? '费用待核对' : '尚无记录'); text('largest-note', best ? cost(best) + (t.unknownCostCalls ? '；未知费用可能影响排序' : '；按已知费用上限比较') : '没有可用于比较的已知费用');
    const breakdown = $('breakdown'); breakdown.replaceChildren(); breakdown.className = t.calls ? '' : 'empty';
    if (!t.calls) breakdown.textContent = '当前筛选范围尚无记录。';
    for (const g of groups) { const row = node('div', undefined, 'barrow'), line = node('div', undefined, 'barline'); line.append(node('span', g.label), node('span', cost(g), 'amount')); const track = node('div', undefined, 'track'), bar = node('div', undefined, 'bar'); bar.style.width = (best && best.estimatedMax > 0 ? Math.min(100, g.estimatedMax / best.estimatedMax * 100) : 0) + '%'; track.append(bar); row.append(line, track, node('div', `${num(g.calls)} 次调用${g.unknownCostCalls ? ' · ' + num(g.unknownCostCalls) + ' 次费用未知' : ''}`, 'note')); breakdown.append(row); }
    const anomalies = $('anomalies'); anomalies.replaceChildren(); anomalies.className = '';
    for (const [label, value, desc] of [['请求失败', t.error, '保留失败记录，不代表没有收费'], ['已中断', t.interrupted, '未完成请求可能缺少最终用量'], ['已取消', t.cancelled, '取消前可能已经产生消耗'], ['仍在进行', t.started, '最终用量和费用尚未确定'], ['缺少部分用量', t.unknownUsageCalls, '展开逐次详情可检查缺少的计量单位']]) if (value) { const row = node('div', undefined, 'task'); row.append(node('strong', `${label} · ${num(value)} 次`), node('span', desc)); anomalies.append(row); }
    if (!anomalies.children.length) anomalies.append(node('p', t.calls ? '当前范围没有记录到失败、中断、取消或缺失用量。' : '尚无记录。'));
    const consolidation = state.runtime?.consolidation;
    if (consolidation) { const row = node('div', undefined, 'task'); row.append(node('strong', '全库记忆整理' + (consolidation.paused ? ' · 已暂停' : ''))); if (consolidation.error) row.append(node('span', '暂时无法读取整理进度，不能据此判断已完成数量。')); else row.append(node('span', `总记录 ${num(consolidation.totalRecords)} · 待处理 ${num(consolidation.pendingRecords)} · 已深度复核 ${num(consolidation.deepReviewedRecords)}`), node('span', `错误 ${num(consolidation.errorRecords)} · 保留 ${num(consolidation.heldRecords)}；运行观测：${date(state.runtime.observedAt)}`)); anomalies.prepend(row); }
    if (state.runtime?.balanceMonitor?.error) anomalies.append(node('p', '账户余额最近刷新失败；下方金额仍取最近可用快照。'));
    const snapshot = (state.balances?.snapshots || []).filter(x => String(x.provider).toLowerCase() === 'deepseek').sort((a,b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))[0];
    const balance = snapshot?.isAvailable ? snapshot.balances?.find(x => x.currency === 'CNY') : null;
    text('balance', balance && Number.isFinite(balance.totalBalance) ? money(balance.totalBalance) : '未知');
    text('balance-note', snapshot ? `${Date.now() - Date.parse(snapshot.observedAt) > 600000 ? '快照已陈旧 · ' : ''}观测时间：${date(snapshot.observedAt)}（${snapshot.observedAt}）；范围：${snapshot.scope || state.balances.scope || 'account'}（账户级），不等于本项目消费${balance ? '' : '；暂无可用 CNY 余额'}` : '尚无余额快照；账户余额未知，不等于本项目消费。');
    const events = $('events'); events.replaceChildren(); events.className = state.events.events.length ? '' : 'empty';
    if (!state.events.events.length) events.textContent = '当前筛选范围尚无记录。';
    const status = { success:'成功', error:'失败', cancelled:'已取消', interrupted:'已中断', started:'进行中' };
    for (const e of state.events.events) {
      const row = node('article', undefined, 'event'), head = node('div', undefined, 'event-head'), service = node('div', providers[e.provider] || e.provider); service.append(node('span', category(e) + ' / ' + (e.model || e.service), 'stage'));
      const u = e.usage || {}, units = [];
      if (u.inputTokens !== undefined) units.push('输入 ' + num(u.inputTokens)); if (u.outputTokens !== undefined) units.push('输出 ' + num(u.outputTokens) + ' token'); if (u.inputAudioMs !== undefined) units.push('输入音频 ' + num(u.inputAudioMs / 1000) + ' 秒'); if (u.outputAudioMs !== undefined) units.push('输出音频 ' + num(u.outputAudioMs / 1000) + ' 秒'); if (u.inputCharacters !== undefined) units.push(num(u.inputCharacters) + ' 字符'); if (u.requests !== undefined) units.push(num(u.requests) + ' 次请求');
      const p = e.price; const price = p && p.min !== null && p.max !== null && Number.isFinite(p.min) && Number.isFinite(p.max) ? cost({ calls:1, knownEstimateCalls:1, estimatedMin:p.min, estimatedMax:p.max }) : '费用未知';
      head.append(node('div', date(e.startedAt)), service, node('div', units.join(' · ') || '用量未记录'), node('div', status[e.status] || e.status), node('div', price));
      const details = node('details'), summary = node('summary', '查看调用详情与计费依据'); details.append(summary, node('pre', JSON.stringify(e, null, 2))); row.append(head, details); events.append(row);
    }
    text('event-count', `${state.events.events.length} 条${state.events.hasMore ? ' · 还有更早记录' : ''}`);
    text('coverage', `旧版没有历史用量账本，记录开始之前的消耗无法还原为精确账单。${state.catalog?.coverage?.recordingStartedAt ? '本账本开始记录：' + date(state.catalog.coverage.recordingStartedAt) + '。' : '记录开始时间暂未知。'}`);
    const unhealthy = [s.health, state.events.health, state.balances?.health, state.catalog?.coverage].some(h => h?.writeCoverageComplete === false);
    $('notice').hidden = !unhealthy; text('notice', unhealthy ? '账本发生过写入失败，当前记录覆盖可能不完整；金额与次数只能代表已成功记录的部分。' : '');
    text('api-info', JSON.stringify({ range:s.range, recordingStartedAt:state.catalog?.coverage?.recordingStartedAt, health:s.health, costNotice:s.costNotice, pricing:state.catalog?.pricing }, null, 2));
  }
  function schedule(delay = 5000) { stop(); if (!document.hidden && !state.closed && state.authorized && state.failures < 6) state.timer = setTimeout(load, delay); }
  async function load() {
    if (state.busy || document.hidden || state.closed || !state.authorized) return;
    stop(); state.busy = true; const revision = state.revision; const q = query();
    text('connection', state.at ? '正在更新…' : '正在连接…');
    try {
      const [summary, events, catalog, balances, runtime] = await Promise.all([request('/api/usage/summary?' + q), request('/api/usage/events?' + q + '&order=desc&limit=100'), request('/api/usage/catalog'), request('/api/usage/balances'), request('/api/usage/runtime')]);
      if (revision !== state.revision || !state.authorized) return;
      Object.assign(state, { summary, events, catalog, balances, runtime, at:new Date().toISOString(), failures:0 }); render(); $('login').hidden = true; $('export').disabled = state.exporting; text('connection', '实时更新'); text('update', '上次成功更新：' + date(state.at) + ' · 当前时区 ' + Intl.DateTimeFormat().resolvedOptions().timeZone);
    } catch (err) {
      if (state.authorized && revision === state.revision && !state.closed) { state.failures++; text('connection', state.at ? '数据已陈旧' : '读取失败'); text('update', `${state.at ? '保留上次成功数据：' + date(state.at) : '尚未取得账本数据'}。${state.failures >= 6 ? '自动重试已暂停，请点击刷新。' : '连接失败，稍后重试。'}`); }
    } finally { state.busy = false; schedule(revision !== state.revision ? 0 : Math.min(60000, 5000 * 2 ** state.failures)); }
  }
  $('connect-form').addEventListener('submit', async event => {
    event.preventDefault(); let token = $('credential').value.trim();
    try {
      if (token.startsWith('{')) { const c = JSON.parse(token); if (c.origin !== location.origin) { text('login-message', '凭据属于另一台服务器，请打开凭据中的正确服务器链接后连接。'); return; } token = c.token; }
      if (typeof token !== 'string' || !token.trim()) throw new Error('invalid');
      const result = await request('/api/access', { method:'POST', headers:{ 'Content-Type':'application/json' }, body:JSON.stringify({ token:token.trim() }) });
      if (result.ok === false) throw new Error('invalid');
      $('credential').value = ''; token = ''; state.authorized = true; state.failures = 0; text('login-message', ''); await load();
    } catch { text('login-message', '无法连接，请检查凭据和服务器地址后重试。'); }
  });
  $('refresh').addEventListener('click', () => { state.failures = 0; if (state.authorized) load(); else $('credential').focus(); });
  for (const id of ['period', 'provider', 'environment', 'focus']) $(id).addEventListener('change', () => { state.revision++; state.failures = 0; if (state.at) text('update', '筛选已更改，正在读取；下方暂为上次成功数据。'); load(); });
  $('export').addEventListener('click', async () => {
    if (state.exporting || !state.authorized) return; state.exporting = true; $('export').disabled = true;
    const q = query(), revision = state.revision, events = new Map(); let cursor = 0, complete = false;
    text('update', '正在分页导出当前范围…');
    try {
      const summary = await request('/api/usage/summary?' + q);
      for (let page = 0; page < 200; page++) {
        if (revision !== state.revision || !state.authorized) throw new Error('changed');
        const batch = await request('/api/usage/events?' + q + '&order=asc&limit=200&afterSeq=' + cursor);
        for (const e of batch.events) events.set(e.id, e);
        if (batch.hasMore && (!Number.isFinite(batch.cursor) || batch.cursor <= cursor)) throw new Error('cursor');
        if (Number.isFinite(batch.cursor)) cursor = batch.cursor;
        if (!batch.hasMore) { complete = true; break; }
      }
      if (revision !== state.revision || !state.authorized) throw new Error('changed');
      const data = { schema:'sumoer.usage-export.v1', exportedAt:new Date().toISOString(), range:summary.range, filters:Object.fromEntries(q), summary, events:[...events.values()].sort((a,b) => a.seq-b.seq), provenance:{ source:'authenticated-local-ledger', complete, latestCursor:cursor, maxPages:200, maxRows:40000, note:complete ? '按 id 合并分页记录；导出期间仍可能有正在完成的调用。' : '达到 200 页上限，此文件不完整。请缩小时间范围重新导出。', coverage:state.catalog?.coverage, pricing:state.catalog?.pricing, balanceScope:'account; not project consumption' } };
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type:'application/json' })); const a = node('a'); a.href = url; a.download = '语音陪伴助手费用记录-' + new Date().toISOString().slice(0,10) + (complete ? '' : '-不完整') + '.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      text('update', complete ? `已导出 ${events.size} 条记录。` : '导出不完整：达到 200 页 / 40000 条上限，请缩小时间范围。');
    } catch { if (state.authorized) text('update', '导出未完成：连接失败或筛选已变化，请重试；未下载不完整文件。'); }
    finally { state.exporting = false; $('export').disabled = !state.authorized || !state.summary; }
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { stop(); for (const c of controllers) c.abort(); } else { state.failures = 0; load(); } });
  window.addEventListener('pagehide', () => { state.closed = true; stop(); for (const c of controllers) c.abort(); });
  window.addEventListener('pageshow', () => { if (state.closed) { state.closed = false; load(); } });
  load();
})();
