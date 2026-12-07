import {receiptPreferenceStatement} from '../memory-foreground.js';
import {namesConcreteBelonging} from '../../shared/memory-query-intent.js';
import type {DreamTurn} from './dream-evidence.js';
import {resolveContextualPreferenceCorrection} from '../../shared/memory-write.js';

export type AdmissionClaim={memory:string;evidence:string[];kind?:string;semantics?:Record<string,unknown>;contextEvidence?:Array<{turnId:number|string;role:'assistant';quote:string}>};
export type MemoryAdmission={allow:boolean;reason:string;classification:'save_object_missing'|'one_off_request'|'personal_disclosure'|'stable_preference'|'future_plan'|'adopted_content'|'supported_statement'|'unselected_candidate';retention:'none'|'session'|'active'|'durable'};
export function isExplicitAdoption(quote:string):boolean {
 // An exact affirmative clause can precede a question about the earlier error.
 // The question itself is never an adoption, nor is an interrogative “对呀？”.
 const affirmedBeforeQuestion=/^(?:是的|对的|对呀|对啊|没错|就是这样|是这样)[，,。；;！!]/u.test(quote.trim());
 if(!affirmedBeforeQuestion&&/[？?]\s*$|[吗么呢][。！!]*\s*$/u.test(quote)
  ||/(?:不|没|别|勿|无需|不能|不要|不必)[^，,。；;！!?？\n]{0,12}(?:记住|记下来|保存|保留|存(?:入|进|到|在)|采纳|确认|认同|同意)|(?:不对|不是这样|否认|不同意|不采纳)/u.test(quote))return false;
 const parts=quote.split(/[，,。；;！!\n]/u).map(s=>s.trim()).filter(Boolean);
 // Asking the assistant to verify a result is not the user confirming or adopting it.
 const affirmation=parts.some(s=>/^(?:我|本人)(?:已经|现在|正式|已)?(?:确认|认同|同意)(?!一下|下|是否)/u.test(s)
  ||/^(?:确认|认同|同意)(?:(?:这些|这个|上述|刚才|你(?:的|说的))?(?:建议|设定|偏好|要求|规则|方式|方案|背景|身世|内容)|$)/u.test(s)
  ||/^(?:是的|对的|对呀|对啊|没错|就是这样|是这样)$/u.test(s));
 const save=/(?:记住|记下来|存(?:入|进|到|在).{0,12}(?:记忆|长期记录))/u.test(quote)
  ||/(?:保存|保留)[^，,。；;！!?？\n]{0,16}(?:记忆|长期|偏好|要求|建议|设定|背景|身世|故事|经历|资料|原话|详细内容)/u.test(quote)
  ||/(?:把|将)(?:这个|这段|这些|它)[^，,。；;！!?？\n]{0,8}(?:保存|保留)/u.test(quote)&&!/(?:文件|日志|截图|图片|文档)/u.test(quote);
 const adoptSetting=parts.some(s=>/^(?:以后|今后)?(?:就按(?:这个|这些|上述|你说的)(?:.{0,12}(?:建议|设定|方案|方式|要求|规则)|$)|就这样$|以.{1,16}为准|设定为|设定成)/u.test(s));
 return affirmation||save||adoptSetting;
}

/** A local save may refer back to a concrete, user-authored naming assertion. */
export function concreteInlineNamingAssertion(text:string):boolean {
 const parts=text.split(/[，,。；;！!?？\n]/u).map(s=>s.trim()).filter(Boolean);
 // Resolve only an asserted naming clause before its local save instruction.
 // A conditional, quoted report, denial, or proposed name is not a current name.
 if(/(?:假如|假设|如果|要是|比如|例如|朋友说|他说|她说|你说|你建议|可能|也许|考虑|打算|准备|想把|想将|没有|没把|没将|并未|不是|不要|别|不曾)|[？?]/u.test(text))return false;
 return parts.some((part,i)=>/^(?:我|用户|用户)(?:把|将)(?:自己的|我的|其自己的)[^，,。；;！!?？\n]{1,24}(?:命名为|命名成|取名为|起名为)[^，,。；;！!?？\n]{2,40}$/u.test(part)
  &&!/(?:命名为|命名成|取名为|起名为)(?:这个|那个|这样|什么|某个|某某)$/u.test(part)
  &&parts.slice(i+1).some(s=>/(?:记住|记下|保存|保留)/u.test(s)));
}

/** A save instruction is not its referent. Preserve an actual policy or assertion. */
export function saveObjectShell(memory:string):boolean {
 if(!/(?:记住|记下|保存|保留|存(?:入|进|到|在).{0,12}(?:记忆|长期记录))/u.test(memory))return false;
 if(concreteInlineNamingAssertion(memory))return false;
 if(/(?:记住|保存)[：:].{4,}/u.test(memory)||/(?:我|用户|用户)(?:的.{1,8}(?:是|在)|喜欢|不喜欢|在.{1,20}(?:学习|工作|居住)|打算|计划)/u.test(memory))return false;
 if(/(?:这个|这段|这些|那段|该段|这件事|具体要求|详细内容|身世|背景|故事|经历|相关资料)/u.test(memory)) {
  // A deictic object can name a topic, but still fails to state the content.
  const objectOnly=/(?:要求|希望|嘱咐).{0,12}(?:记住|记下|保存|保留|存(?:入|进|到|在))|(?:把|将).{0,40}(?:记住|记下|保存|保留|存(?:入|进|到|在))/u.test(memory);
  if(objectOnly&&!/(?:应当|应该|必须|不要|不能|保持|先.{1,12}再|只有|除非)/u.test(memory))return true;
 }
 return false;
}

/** Only expression guidance may use assistant-authored adopted context in real user scope. */
export function communicationGuidance(text:string):boolean {
 text=text.normalize('NFKC').replace(/\s+/gu,'');
 return /(?:回答|回复|应答|该答|该说|要说|说话|聊天|交流|对话|描述|闲话|讲述|叙述|讲.{0,16}(?:先|要|不要|完整|结局|长|短|年份|年数|重点)|故事|语音|回应|年代|催(?:促|睡)|句子|词表|写作|报时间|音量|声音|表达|措辞|称呼|追问|打断|语气|解释|结论|理由|AI味|人工智能味)/u.test(text)
  && /(?:以后|今后|每次|应当|应该|应答|应说|应回答|应回复|该答|该说|要回答|要回复|要说|先|再|不要|不能|必须|逻辑|避免|尽量|保持|使用|简洁|简短|直接|自然|温柔|详细|希望|建议|改法|判别|该删|拆短|禁用|具体的人)/u.test(text)
  && !/(?:患有|确诊|诊断|病史|疾病|出生|生日|年龄|\d+岁|[一二两三四五六七八九十]+岁|身份|学历|职业|你是|用户是|用户是)/u.test(text);
}

/** Keep the concrete adopted wording. This intentionally fails closed on unsupported paraphrases. */
export function communicationContentSupported(content:string,quotes:string[]):boolean {
 const normalize=(s:string)=>s.replace(/(?:用户|用户)(?:希望|要求|偏好)?|(?:希望|要求|建议)(?:你)?|以后|今后|每次|必要的|给出|原因|简短/gu,m=>m==='必要的'?'必要':m==='给出'?'给':m==='原因'?'理由':m==='简短'?'简洁':'').replace(/[^\p{L}\p{N}]/gu,'');
 const proof=quotes.map(normalize);
 return content.split(/[，,。；;！!\n]/u).filter(s=>normalize(s).length>0).every(s=>proof.some(q=>q.includes(normalize(s))));
}

// Value/lifetime admission deliberately does not certify the subject or exact payload.
// The source compiler and evidence guard still validate every admitted proposition.
const personalPredicate=/^(?:(?:最近|目前|现在|一直|长期|平时|通常|一般|经常|每天|每晚|差不多|至少|主要|自己|都|也|还|很|比较|特别|最|尤其|非常|格外|正在|曾经|以前|之前|已经|未来|会|要|不|没|从小|白天|晚上|早上|中午|下午|也会|还会|也在|还在|也喜欢|还喜欢|[0-9零一二两三四五六七八九十]+点(?:半)?|以后|之后|后|才)*)(?:喜欢|不喜欢|偏好|讨厌|爱好|习惯|受不了|担心|害怕|焦虑|失眠|生病|患有|确诊|研究|从事|就读|主修|辅修|自我认同|专业是|毕业|学习|读书|工作|居住|住在|睡|打(?:羽毛球|网球|篮球|排球|乒乓球)|玩|养|喝|吃|练|出生|叫|姓|是|有|在.{0,24}(?:研究|学习|工作|居住|读书|读(?:本科|硕士|博士|研究生))|的.{1,16}(?:是|叫|在))/u;
const queryOrHypothesis=/(?:什么|哪个|哪些|哪里|哪儿|几岁|多少|何时|为何|怎么|如何|是否|是不是|有没有|能不能|要不要|可不可以|假如|假设|如果|比如|例如)/u;
const oneOff=/(?:本次|这次|刚才|今天|昨天|昨晚|今晚|当时|本会话|本轮|一次性|当次)/u;
const personalBody=(text:string)=>text.replace(/^\s*#+[^\n]*\n+/u,'').trim().replace(/[。.!！]+$/u,'');
const clauses=(quotes:string[])=>quotes.flatMap(q=>q.match(/[^，,。；;！？!?\n]+[！？!?]?/gu)??[]).map(s=>s.trim().replace(/^(?:(?:嗯|哦|啊|嘿|哎|然后|因为|其实|就是|但是|而且|所以说|所以)[，,\s]*)+/u,'')).filter(Boolean);

/** A direct constraint remains a directive when followed by “明白吗”. Capability
 * questions and local adjustments do not establish a persistent preference. */
export function explicitCommunicationDirective(quote:string):boolean {
 const text=quote.replace(/[，,。\s]*(?:你知道|你明白|明白|听清楚|听到|知道)了吗[？?]?\s*$/u,'')
  .replace(/[，,。\s]*(?:你知道|你明白|明白|听清楚|听到|知道)吗[？?]?\s*$/u,'');
 if(oneOff.test(text)||/(?:能不能|可不可以|能否|是否|可以.{0,12}[吗么]|朋友说|他说|她说|比如|例如)/u.test(text)||/[？?]/u.test(text))return false;
 return /(?:你|助手|墨儿)(?:和我|对我|跟我|给我)?(?:说话|聊天|交流|回答|回复|讲故事|讲述故事|声音|语气).{0,16}(?:不能|不要|不许|只许|必须|应当|应该|要用|只用|要说)/u.test(text);
}

function assertedPersonal(clause:string,userScope:boolean):boolean {
 // A pronoun inside a question, quotation, condition, or command is not a self disclosure.
 if(queryOrHypothesis.test(clause)||/[吗么呢][？?]$/u.test(clause)||/^(?:请|帮我|告诉我|你|你们|能否|我(?:想|只是想|就是想|要)(?:知道|了解|问|听)|我(?:记得|觉得|认为|说的是)|我(?:是|有|在).{0,6}(?:问|想问|让你))/u.test(clause))return false;
 if(/没(?:有)?(?:看|听|收)到.{0,8}(?:回复|回答|声音|提示音)/u.test(clause))return false;
 // Repeated first-person fillers in raw ASR do not change the asserted predicate.
 const own=clause.replace(/^(?:应该是)?我(?:我)*/u,'').replace(/(?<!自)我/gu,'');
 if(/^(?:应该是)?我/u.test(clause)){
  if(/^(?:总|总是|一直|最近|目前|现在|感觉)*(?:的)?.{1,12}(?:疼|痛|闷闷|不舒服)/u.test(own))return true;
  return personalPredicate.test(own);
 }
 if(/^(?:父亲|母亲|爸爸|妈妈|家人|大学|学校).{0,18}(?:是|在|叫)|(?:是|叫).{0,15}我的(?:宠物|朋友|前女友|前男友)/u.test(clause))return true;
 if(userScope&&/^.{1,30}是(?:我)?(?:现在|目前)?(?:就读|学习|工作|居住)的(?:学校|大学|地方|单位)/u.test(clause))return true;
 // Ellipsis must have a separately established user subject; arbitrary knowledge is not personal.
 return userScope&&personalPredicate.test(clause)&&!/^(?:是|有|在|的)/u.test(clause);
}

/** A literal candidate, never a synthetic user turn or a source certification.
 * Reuse the receipt grammar, then restrict this shortcut to concrete belongings
 * and their use. All generated/ambiguous statements keep the normal compiler. */
export function buildLiteralPreference(turns:DreamTurn[]=[],focus?:string):AdmissionClaim|undefined {
 const current=turns.filter(t=>t.role==='user').at(-1);
 if(!current||!current.sessionId||current.id===undefined||focus!==current.content||current.recognition?.status==='pending')return;
 const statement=receiptPreferenceStatement(current.content);
 if(!statement||!/^我(?:(?:[^，,。！？!?；;\n]{1,16})时)?(?:不?喜欢|更喜欢|偏好|习惯)/u.test(statement))return;
 if(/(?:你|您|助手|墨儿|回答|回复|称呼|语气|语言|格式|交流|沟通|说话|声音|对话|人设|角色|关系|年龄|亲密|未成年|性|owner|所有者|锁定|解锁|假如|假设|如果|要是|比如|例如|可能|也许|据说|他说|她说|引用|原话|命令|指令|设定|并|而且|同时|以及|但是|还要|顺便|然后|再给|增加|添加|属性)|['‘’`<>]/iu.test(statement))return;
 // Require a concrete personal object; a deictic shell or everyday fact is not
 // enough to determine a literal durable preference without model judgement.
 if(!/(?:书签|文件夹|笔记本|钢笔|铅笔|水杯|杯子|茶杯|背包|书包|衣服|外套|鞋子|耳机|键盘|鼠标|桌子|椅子|纸张|台灯|雨伞|手表|餐具|碗|盘子)/u.test(statement))return;
 return {memory:'用户'+statement.slice(1)+'。',kind:'preference',evidence:[current.content],
  semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}};
}

/** A narrow literal projection of an already parsed color preference update.
 * Admission grants retention only; independent source/semantic/fidelity gates still run. */
export function buildContextualColorPreference(turns:DreamTurn[]=[],focus?:string):AdmissionClaim|undefined {
 const users=turns.filter(t=>t.role==='user'),current=users.at(-1),prior=users.at(-2);
 if(!current||!prior||focus!==undefined&&focus!==current.content||prior.sessionId!==current.sessionId)return;
 const correction=resolveContextualPreferenceCorrection(current.content,turns);
 if(!correction||correction.previousUserStatement!==prior.content)return;
 // Preserve the entire object, predicate and polarity, replacing one color only.
 const colors=/红色|绿色|蓝色|黄色|黑色|白色|紫色|橙色|灰色|棕色|粉色|青色|褐色/gu;
 if(!new RegExp('^(?:'+colors.source+')$','u').test(correction.value))return;
 const original=personalBody(prior.content).replace(/^(?:以前|之前|上次|曾经)?我(?:以前|之前|上次)?(?:说过|提过)?(?:我)?/u,'');
 const oldColors=[...original.matchAll(colors)];
 if(oldColors.length!==1||oldColors[0][0]===correction.value)return;
 if(!/(?:用|穿|戴|选|拿|喜欢|偏好|习惯|的|是)$/u.test(original.slice(0,oldColors[0].index)))return;
 return {memory:'用户'+original.replace(colors,correction.value)+'。',kind:'preference',evidence:[prior.content,current.content],
  semantics:{subject:'user',world:'real',category:'stable_fact',priority:'P2',lifecycle:'durable'}};
}
function contextualColorPreference(claim:AdmissionClaim,turns:DreamTurn[]=[]):boolean|undefined {
 const current=turns.filter(t=>t.role==='user').at(-1);
 if(!current||!claim.evidence.includes(current.content))return;
 if(!resolveContextualPreferenceCorrection(current.content,turns))return;
 const canonical=buildContextualColorPreference(turns,current.content);
 if(!canonical||claim.kind!=='preference'||claim.semantics?.subject!=='user'||claim.semantics.world!=='real'
  ||claim.semantics.category!=='stable_fact'||claim.semantics.lifecycle!=='durable'
  ||!canonical.evidence.every(quote=>claim.evidence.includes(quote)))return false;
 const body=(value:string)=>personalBody(value).replace(/^(?:用户|用户|我)(?:现在|目前)?/u,'');
 return body(claim.memory)===body(canonical.memory);
}

/** Deterministic admission by proposition value and lifetime, not a performance estimate. */
export function assessMemoryAdmission(claim:AdmissionClaim,contextTurns?:DreamTurn[]):MemoryAdmission {
 contextTurns=contextTurns||(Array.isArray(claim.semantics?.contextTurns)?claim.semantics.contextTurns as DreamTurn[]:undefined);
 const result=(allow:boolean,classification:MemoryAdmission['classification'],retention:MemoryAdmission['retention'],reason:string):MemoryAdmission=>({allow,classification,retention,reason});
 if(saveObjectShell(claim.memory))return result(false,'save_object_missing','none','保存指令壳缺少具体内容，须绑定已采纳对象及来源');
 const contextual=contextualColorPreference(claim,contextTurns);
 if(contextual!==undefined)return contextual
  ? result(true,'stable_preference','durable','真实两轮原话明确更新同一对象的单一颜色偏好，完整保留对象与原偏好极性')
  : result(false,'supported_statement','none','当前更正缺少完整两轮原话，或候选超出已确认的单一颜色变化');
 const q=claim.evidence.join('\n');
 const memory=personalBody(claim.memory);
 const parts=clauses(claim.evidence);
 const adopted=claim.evidence.some(isExplicitAdoption);
 const ongoing=/(?:以后|今后|每次|每回|长期|平时|永远|该.{0,8}时候|(?:需要|要|该).{0,10}时(?:候)?)/u.test(q);
 const communication=communicationGuidance(memory);
 if(claim.semantics?.category==='communication_preference'&&claim.kind==='preference'
  &&communication&&claim.evidence.some(explicitCommunicationDirective))
  return result(true,'stable_preference','durable','原话直接约束与用户的交流方式；末尾确认语气不改变指令本身');
 const repeatedStory=contextTurns?.filter(t=>t.role==='user'&&t.recognition?.status!=='pending'
  &&/(?:故事)/u.test(t.content)&&/(?:长|讲完|完整)/u.test(t.content)
  &&/(?:我要|需要|希望|太短|讲.{0,12}(?:长|完整)|讲完|完整)/u.test(t.content)
  &&!/(?:不用|不要|不需要|不想).{0,12}(?:长|讲完|完整)/u.test(t.content))||[];
 if(claim.kind==='preference'&&claim.semantics?.category==='communication_preference'
  &&/(?:故事)/u.test(memory)&&/(?:长|讲完|完整)/u.test(memory)
  &&/(?:故事)/u.test(q)&&new Set(repeatedStory.map(t=>JSON.stringify([t.sessionId,t.id,t.content]))).size>=2
  &&repeatedStory.some(t=>claim.evidence.some(e=>t.content.includes(e))))
  return result(true,'stable_preference','durable','多条用户原话重复要求故事长度或完整性；只约束讲故事，不扩为所有回复');
 // Direct discomfort about a manner of speaking can express a lasting preference
 // without the word "以后". Bare volume adjustments remain local to this call.
 if(!oneOff.test(q)&&/(?:说话|声音|音量|语气|表达)/u.test(q)
  &&/(?:一惊一乍|突然激动|忽高忽低|突然提高|吓人|吓到|受不了|讨厌|不喜欢)/u.test(q)
  &&/(?:不喜欢|不要|避免|讨厌|吓人|吓到)/u.test(memory))
  return result(true,'stable_preference','durable','用户直接表达对沟通方式的不适；持续表达偏好，区别于当次音量调整');
 if(!ongoing&&/(?:功能|版本|安装版|网页版|标记|播放位置|先前设计|之前的设计)/u.test(memory+'\n'+q)
  &&/(?:添加|加了|已经|符合|不能|不行|但是|但|不一样)/u.test(q))
  return result(false,'supported_statement','session','功能变更、故障或设计确认仅保留带来源日期的会话历史，不作为当前能力或持续偏好');
 if(!ongoing&&/(?:声音|音量).{0,8}(?:太小|好小|太大|好大|听不清)/u.test(q))
  return result(false,'supported_statement','session','当次音量反馈保留会话，不推断固定音量偏好');
 // Context may establish a personal attitude only through an explicit user turn
 // linked to this evidence, never through an assistant's interpretation.
 const context=contextTurns||[];
 const anchor=context.findIndex(t=>t.role==='user'&&claim.evidence.some(e=>t.content.includes(e)));
 const local=anchor<0?[]:context.slice(Math.max(0,anchor-8),anchor).filter(t=>t.role==='user'
  &&(!context[anchor].sessionId||t.sessionId===context[anchor].sessionId)&&t.recognition?.status!=='pending');
 for(const turn of local){
  const match=turn.content.match(/我(?:很|非常|特别)?(?:不喜欢|讨厌|仇恨|喜欢|偏好)([^，,。；;！？!?\n]{2,24})/u);
  if(match&&q.includes(match[1])&&memory.includes(match[1])
   &&/(?:认为|觉得|喜欢|讨厌|偏好|外观|好看|仇恨)/u.test(memory))
   return result(true,'stable_preference','durable','同会话用户明确表达同一对象的个人偏好；仅保存个人观点，不认证对象的客观属性');
 }

 // Scope comes from the original instruction, not from a model-added "以后" in the card.
 if(communication&&ongoing&&!oneOff.test(memory))return result(true,'stable_preference','durable','原话约束持续的沟通方式，不是保存当次查询任务');
 // A request-only projection cannot inherit value from another personal clause in its evidence.
 if(/(?:要求|请求|询问|想知道|想了解|质疑|提问|搜索请求|核验请求|测试要求).{0,45}(?:搜索|查询|核实|查证|翻译|计算|解释|回答|是否|什么|原因|信息|说法|课程|游戏|回复|成功)/u.test(memory)&&!adopted)
  return result(false,'one_off_request','session','当次查询或执行请求仅保留原会话，不建立长期命题');
 if(claim.evidence.length>0&&claim.evidence.every(s=>/(?:候选|小名|昵称).{0,30}(?:还没|未定|没选|没决定|考虑)|(?:可以叫|要不要叫|不如叫)/u.test(s)))return result(false,'unselected_candidate','none','未采纳的候选不是当前事实');
 if(adopted)return result(true,'adopted_content','durable','明确采纳或保存意图；具体内容仍须通过来源校验');
 // User-authored role possessions are durable role facts, not a report of a
 // physical action. Assistant inventions and hypothetical gifts do not qualify.
 if(claim.kind==='fact' && claim.semantics?.world==='fictional'
  && ['assistant','story_character'].includes(String(claim.semantics.subject))
  && ['stable_fact','story'].includes(String(claim.semantics.category))
  && namesConcreteBelonging(memory)
  && parts.some(p=>namesConcreteBelonging(p)&&!queryOrHypothesis.test(p)&&!/[？?]/u.test(p)
    && /(?:我(?:给|送给|为)你.{0,12}(?:准备|买|挑|做|留|送)|你(?:原来|之前|本来|已经)?有.{1,40}|你(?:的|那件|这件).{1,30}(?:是|叫))/u.test(p)))
  return result(true,'personal_disclosure','durable','用户直接确立的角色所属物或赠予关系；具体属性、主体及动作仍须来源核验');
 // A short-lived feeling or completed one-off event is conversation history, even when true.
 if(oneOff.test(memory)||oneOff.test(q)&&!ongoing)
  return result(false,'supported_statement','session','当次状态或一次事件保留原会话即可，无需新增长期卡');
 const userScope=claim.semantics?.subject==='user'||/^(?:用户|用户|我)/u.test(memory);
 const assertions=parts.filter(p=>assertedPersonal(p,userScope));
 const plans=parts.filter(p=>!queryOrHypothesis.test(p)&&/^我(?:也|还|自己|未来|明年|明天|下周|下个月|目前|现在)*(?:将|会|打算|计划|准备|决定|应该|要(?=去|开始|学|练|训|教|做|读|买|申请|参加|搬|换|提交|联系|修|写|养|陪|复习|找|旅行|戒|减|停)).{2,}/u.test(p)&&!/^我.{0,8}(?:问|搜索|查一|知道|了解|听你|看你|你说|你讲)/u.test(p));
 if(plans.length)return result(true,'future_plan','active','用户表达了可追踪的未来计划');
 if(/(?:家里|家中)(?:的|养(?:有|了)?).{1,16}(?:晚上|白天|每天|经常|一直|会|正在|总|有|是)/u.test(q)&&userScope)return result(true,'personal_disclosure','durable','明确的家庭或宠物情况；附带求助问句不抹掉个人事实');
 if(claim.semantics?.subject==='user'&&claim.semantics?.category==='stable_fact'&&/(?:住处|住所|房屋|房间|厨房|公寓|宿舍|家中|住房)/u.test(memory)
  &&parts.some(p=>/(?:住处|住所|房屋|房间|厨房|公寓|宿舍|家中|住房)/u.test(p)&&/(?:是|有|在|不是|没有)/u.test(p)&&!queryOrHypothesis.test(p)&&!/[？?]/u.test(p)))
  return result(true,'personal_disclosure','durable','上下文已确定用户所属范围，原话给出具体居住属性；主体仍由来源校验');
 if(assertions.length){
  const preference=assertions.some(p=>/(?:喜欢|不喜欢|偏好|讨厌|爱好|习惯|受不了)/u.test(p));
  const active=assertions.some(p=>/(?:最近|近来|这段时间|担心|害怕|焦虑|失眠|生病|疼|痛|闷闷|不舒服)/u.test(p));
  return result(true,preference?'stable_preference':'personal_disclosure',active?'active':'durable','原话包含独立的本人陈述；具体主体和全文仍须来源校验');
 }
 return result(false,'supported_statement','none','没有独立的个人事实、持续偏好或已采纳内容；保留会话，不因一句陈述就建长期卡');
}
