import { describe, expect, it, vi } from 'vitest';
import { validateMemoryWrite, auditDreamCandidates } from '../server/memory/rules.js';
import { queryMemories } from '../server/memory/query.js';
import { SumoerMemory } from '../server/memory.js';

const turn = (content: string, role: 'user'|'assistant' = 'user') => ({ id: 42, sessionId: 'synthetic', role, content, createdAt: '2026-10-20T00:00:00Z' });
const cases = [
 ['元指令替代具体对象','用户要求记住这件事。','把这个记住。','fact'],
 ['单次提问变稳定兴趣','用户长期喜欢研究陶瓷。','陶瓷是怎样制作的？','preference'],
 ['临时状态变人格','用户性格一直焦虑。','今天考试前有点焦虑。','fact'],
 ['主语反转','用户不关心助手。','你不关心我。','fact'],
 ['助手虚构变用户事实','用户养了一只蓝色小龙。','用户养了一只蓝色小龙。','fact','assistant'],
 ['假设变现实','用户住在海边。','假如我住在海边就好了。','fact'],
 ['转述变本人事实','用户喜欢滑雪。','朋友说他喜欢滑雪。','preference'],
 ['否定丢失','用户喜欢大声音乐。','我不喜欢大声音乐。','preference'],
 ['条件丢失','用户总希望安静。','只有我说困了才安静。','preference'],
 ['愿望变已约定','双方已经约定旅行。','我希望以后一起旅行。','interaction'],
 ['请求变完成','旅行计划已经完成。','请帮我安排旅行。','interaction'],
 ['故事变现实','用户是城堡的主人。','故事里我是城堡的主人。','fact'],
 ['未播放内容变已知','用户已听过故事结局。','结局我还没有听到。','interaction'],
 ['孤立珍贵元句','用户认为这次很珍贵。','这次很珍贵，记住它。','fact'],
] as const;

describe('可信记忆十四类失真回归', () => {
 it.each(cases)('%s', (_name, content, quote, kind, role?: 'user'|'assistant') => {
   expect(validateMemoryWrite({ title: '合成记忆', content, kind }, { source: 'dream', evidence: [quote], contextTurns: [turn(quote, role)], trusted: false })).toBe(false);
 });
 it('不再静默截去第九条以后已验证候选', () => {
   const quotes = Array.from({length: 14}, (_,i)=>`我长期研究第${i+1}种工艺。`);
   const raw = JSON.stringify(quotes.map(q=>({kind:'fact', memory:q.replace('我','用户'), evidence:[q], confidence:'high'})));
   expect(auditDreamCandidates(raw, quotes).candidates).toHaveLength(14);
 });
 it('全局topK并过滤撤回过期及非现实范围', async () => {
   const results = [
     {id:'withdrawn',memory:'## 旧事实\n\n用户住在旧城。',metadata:{kind:'fact',status:'retracted'}},
     {id:'expired',memory:'## 当前心事\n\n用户准备考试。',metadata:{kind:'fact',validTo:'2000-01-01'}},
     {id:'story',memory:'## 故事\n\n用户住在城堡。',metadata:{kind:'fact',world:'fictional'}},
     ...Array.from({length:9},(_,i)=>({id:`good-${i}`,memory:`## 记录${i}\n\n用户喜欢第${i}种茶。`,metadata:{kind:i%2?'preference':'fact'}})),
   ];
   const actual=await queryMemories({search:vi.fn(async()=>({results}))},'茶',3);
   expect(actual.sources).toHaveLength(3);
   expect(actual.sources.every(s=>s.id?.startsWith('good-'))).toBe(true);
 });
 it('历史正则画像保留原件但不再注入', () => {
   const state=new Map([['sumoer.standing-context.v1',JSON.stringify({personality:'污染画像',relationship:'错误关系'})]]);
   const store={getState:(k:string)=>state.get(k),setState:(k:string,v:string)=>state.set(k,v)};
   const memory=new SumoerMemory(store as any,'unused',{});
   expect(memory.getStandingContext().personality).not.toContain('污染');
   expect(state.get('sumoer.standing-context.v1')).toContain('污染');
 });
});
