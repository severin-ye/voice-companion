import type { DatabaseSync } from 'node:sqlite';
import { readGrowthActivity } from './activity.js';

/** Read saved decisions and explicit response links. No retrospective model inference. */
export function readGrowthStories(db: DatabaseSync, requestedKind?: 'growth'|'memory', before?: number, limit=12) {
  let kind = requestedKind ?? 'growth';
  function read(kind: 'growth'|'memory') {
    const selected: Array<ReturnType<typeof readGrowthActivity>['items'][number]> = [];
    let cursor = before;
    let next: number|null = null;
    for (let batch=0; batch<8; batch++) {
      const page = readGrowthActivity(db,kind,cursor,40);
      for (const item of page.items) {
        const eligible = kind === 'growth' ? item.stored.length > 0 : item.input.length > 0;
        if (eligible) selected.push(item);
        if (selected.length >= limit) return {items:selected,next:item.cursor};
      }
      next = page.next;
      if (!next) break;
      cursor = next;
    }
    return {items:selected,next};
  }
  let page = read(kind);
  if (!requestedKind && before === undefined && page.items.length === 0) {
    kind = 'memory';
    page = read(kind);
  }
  const hasUsage = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='growth_response_usage' AND type='table'").get();
  const visible = kind === 'growth' ? page.items.filter(item=>item.stored.length > 0) : page.items;
  const items = visible.map(item => {
    const saved = item.stored.length ? item.stored : item.after ? [item.after] : [];
    const user = item.input.filter(q => q.speaker === 'user');
    const assistant = item.input.filter(q => q.speaker === 'assistant');
    const revised = kind === 'growth' && item.before !== null;
    const steps = [];
    if (item.before) steps.push({title: revised ? '她以前的判断' : '原先保存的内容', detail: item.before.content, at: '', quotes: []});
    if (user.length) steps.push({title: '当时你说了什么', detail: user.map(q=>q.text).join('\n'), at:user[0].at, quotes:user});
    if (assistant.length) steps.push({title:'墨儿当时的回应', detail:kind === 'growth' ? (saved[0]?.content || '这轮回应已保存，评估尚未形成新的判断。') : '保留了与来源相邻的回应，可展开对照。', at:assistant[0].at, quotes:assistant});
    const limits: string[] = [];
    let linked = 0;
    if (kind === 'growth' && hasUsage) {
      for (const claim of saved) {
        const later = db.prepare(`SELECT t.id,t.role,t.content,t.created_at,t.playback_json FROM growth_response_usage u JOIN turns t ON t.id=u.turn_id
          WHERE u.claim_id=? AND t.id>? ORDER BY t.id LIMIT 3`).all(claim.id,item.cursor);
        for (const row of later) {
          linked++;
          steps.push({title:'后来的一次回应',detail:'生成这次回答时，系统实际提供了这条成长记录。回答是否体现它，可对照原话。',at:String(row.created_at),quotes:[{speaker:'assistant',text:String(row.content),at:String(row.created_at),turnId:String(row.id),evidence:true,recognitionStatus:'not_recorded'}]});
          if (row.playback_json) limits.push('这条后续回应含语音播放记录。保存正文不代表你已经完整听到。');
        }
      }
    }
    if (!linked) limits.push(kind === 'growth' ? '尚无后续回答携带这条成长记录的凭据，暂不能判断它是否影响了后来的相处。' : '这是历史记忆的保存回执。旧回执未记录后续回答调取了哪张卡。');
    if (!item.input.length) limits.push('此条记录缺少可展示的原话引用。');
    if (item.input.some(q=>q.recognitionStatus === 'pending' || q.recognitionStatus === 'unknown')) limits.push('其中的语音转写尚未核对确认。');
    const first = saved[0];
    const summary = kind === 'growth'
      ? revised ? '她修订了先前的判断。下面保留旧判断、当时回应和实际评估理由。' : first ? '这是她在一次交谈中留下的判断。来源、评估与后续回应分别保留。' : '这次交谈已进入成长评估，尚无新的判断写入。'
      : item.before && first && item.before.content === first.content ? '这次整理的正文没有变化，可展开核对状态和版本。' : '这次相处留下了下面的记忆。保存结果和对话来源可分别核对。';
    return {id:item.id,cursor:item.cursor,at:item.at,title:first?.content || item.title,summary,steps,saved,limits:[...new Set(limits)],reasons:item.reasons,before:item.before,after:item.after};
  });
  return {kind,items,next:page.next};
}
