import {describe,expect,it} from 'vitest';
import {assessMemoryAdmission,isExplicitAdoption,type AdmissionClaim} from '../server/memory/admission.js';

const assess=(memory:string,evidence:string[],extra:Partial<AdmissionClaim>={})=>assessMemoryAdmission({memory,evidence,...extra});
describe('memory value is an asserted personal proposition, not a matching pronoun',()=>{
 it.each([
  ['用户长期在研究形式化验证方法。','我长期在研究形式化验证方法。','durable'],
  ['用户现在的研究方向是编译器优化。','我现在的研究方向是编译器优化。','durable'],
  ['用户每天白天也会睡觉。','每天白天也会睡觉。','durable'],
  ['用户每天白天也会睡觉。','我每天我每天白天我还睡呢。','durable'],
  ['用户喜欢打羽毛球。','喜欢打羽毛球。','durable'],
  ['用户通常晚上十点之后睡觉。','我通常晚上十点之后睡觉。','durable'],
  ['用户现在就读于海岸大学。','海岸大学是现在就读的学校。','durable'],
  ['用户的父亲在家中教书。','父亲在家中教书。','durable'],
  ['小槐是用户的宠物。','小槐是我的宠物。','durable'],
  ['用户最近一直失眠。','我最近一直失眠，应该怎么办？','active'],
  ['用户总感觉腰部闷闷的。','我总我我总感觉我的腰部闷闷的。','active'],
  ['用户打算明年学陶艺。','我打算明年学陶艺，你帮我找课程。','active'],
 ])('allows %s', (memory,evidence,retention)=>expect(assess(memory,[evidence])).toMatchObject({allow:true,retention}));
 it('supports elliptical personal content through a legitimate user subject without names',()=>{
  expect(assess('每天白天也会睡觉。',['每天白天也会睡觉。'],{semantics:{subject:'user',world:'real'}}).allow).toBe(true);
  expect(assess('喜欢打羽毛球。',['喜欢打羽毛球。'],{semantics:{subject:'user',world:'real'}}).allow).toBe(true);
 });
 it.each([
  ['用户玩某个游戏。','你记不记得我玩什么游戏？'],
  ['用户的生日是某天。','你知道我的生日是哪天吗？'],
  ['用户是研究人员。','你能猜出我是做什么的吗？'],
  ['用户喜欢打网球。','我喜欢什么运动？'],
  ['用户未来要学陶艺。','如果我要学陶艺，你能找课程吗？'],
  ['用户每天白天睡觉。','假如我每天白天都睡觉会怎样？'],
  ['用户长期关注分类算法。','我想知道分类算法是什么。'],
  ['用户喜欢简短回答。','你认为我喜欢简短回答吗？'],
  ['用户喜欢红茶。','我喜欢红茶吗？'],
  ['用户是研究人员。','我是在问你这个职业的收入。'],
  ['用户有一个问题。','我有个问题想问你。'],
 ])('does not infer a fact from %s', (memory,evidence)=>expect(assess(memory,[evidence]).allow).toBe(false));
 it.each([
  ['用户要求搜索改善失眠的方法。','我最近一直失眠，你搜索一下有什么办法。'],
  ['用户询问自己玩的游戏。','我喜欢玩象棋，你记不记得我玩什么？'],
  ['用户请求搜索课程。','我打算明年学陶艺，你查一下课程。'],
  ['用户刚才抱怨助手没回复。','你一直让我稍等但我没有看到回复。'],
  ['用户测试要求只回复成功。','请只回复：测试成功。'],
  ['用户知道分类是什么。','分类是监督学习的一种。'],
  ['用户和助手打招呼。','你好。'],
  ['用户要听古代故事。','我要听古时的。你讲一个故事。'],
  ['用户要确切数字。','我要确切的数字。'],
  ['用户没有收到回复。','我一直没有看到回复。'],
  ['用户要求把这些要求存进记忆里。','把这些要求存进记忆里。'],
 ])('does not save an incidental wrapper: %s',(memory,evidence)=>expect(assess(memory,[evidence]).allow).toBe(false));
 it.each([
  ['用户刚才有点累。','我刚才有点累。'],
  ['用户今天已经考完试。','我今天已经考完试了。'],
  ['用户刚才看了一眼时钟。','我刚才看了一眼时钟。'],
 ])('retains one-off events only in the session: %s',(memory,evidence)=>expect(assess(memory,[evidence])).toMatchObject({allow:false,retention:'session'}));
 it('does not make a temporary choice into a durable preference',()=>{
  expect(assess('用户这次想听详细解释。',['这次我想听详细解释。'])).toMatchObject({allow:false,retention:'session'});
  expect(assess('用户今天喜欢安静。',['今天我喜欢安静一点。'])).toMatchObject({allow:false,retention:'session'});
 });
});

describe('ongoing communication rules and explicit adoption',()=>{
 it.each([
  ['用户要求该查的时候查完再回答。','该查的时候查完再回答。'],
  ['用户希望以后回答简洁。','以后回答简洁一点，好吗？'],
  ['用户要求需要核实时先核实完再回答。','需要核实时先核实完再回答。'],
  ['用户要求以后说闲话要有逻辑。','你以后说闲话要有逻辑。'],
 ])('retains the policy: %s',(memory,evidence)=>expect(assess(memory,[evidence])).toMatchObject({allow:true,retention:'durable'}));
 it.each(['你搜索一下再回答我。','这次请查完再回答。','刚才没听清，再讲一下。'])('does not promote a one-off task: %s',evidence=>{
  expect(assess('用户要求搜索后回答。',[evidence]).allow).toBe(false);
 });
 it.each(['把这些要求存进记忆里。','挑着存在你记忆里。','存到记忆中。','把这条规则存入长期记录。'])('recognizes scoped save: %s',q=>expect(isExplicitAdoption(q)).toBe(true));
 it('keeps an explicit save separate from an unrelated negative instruction',()=>expect(isExplicitAdoption('不要公开这些要求，把它们存进记忆里。')).toBe(true));
 it.each(['不要存进记忆里。','别把这个存到记忆中。','无需存入长期记录。','这个要存到记忆里吗？','这个文件存到桌面。'])('does not infer adoption: %s',q=>expect(isExplicitAdoption(q)).toBe(false));
 it.each(['帮我确认一下明天的天气。','确认一下型号是否正确。','我想确认搜索结果。','帮我看看他是否同意这个方案。','请把结果保留两位小数。','请保留这个文件。','保存日志到桌面。','这个词的意思是的确如此。'])('distinguishes an adoption verb from a one-off task: %s',q=>{
  expect(isExplicitAdoption(q)).toBe(false);
  expect(assess(q,[q]).allow).toBe(false);
 });
 it.each(['我确认这些建议。','同意这些建议。','我同意，以后按这个方式回答。','是的。','对的。','就按这个设定记住。','请保留这个偏好。'])('keeps actual user adoption: %s',q=>expect(isExplicitAdoption(q)).toBe(true));
});
