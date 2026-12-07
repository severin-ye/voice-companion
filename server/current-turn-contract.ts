type SourceTurn = {role:string;content:string;recognition?:{status?:string}};
type Actor = 'user'|'assistant'|'unknown';
type Clause = {quote:string;actor:Actor;sourceIndex:number;start:number;end:number;polarity:'affirmative'};
const pending = /^\s*(?:\[(?:语音识别待核|待核语音原文)|用户（待核对语音转写)/u;
const meta = /这句话|这段话|句子|措辞|语法|句法|翻译|解释|定义|含义|引用|转述|他说|她说|听说|据说|误报|其实|不确定|以为|猜测/u;
const nonActual = /如果|假设|假如|要是|倘若|明天|后天|下周|准备|打算|计划|将要|待会|稍后|等会|我来|希望|也许|可能/u;
const negative = /没|不|未|别|不要|难道|岂/u;
const reopening = /(?:重新|再次|再)(?:把|将)?[^。；;]{0,18}(?:打开|拿出|取出|拆开|整理|处理|做|放|烧|收)/u;
const roleResult = /^(?:我|你)?(?:已经|已|刚)?(?:给|为)([你我])(?:已经|已)?(?:留出|腾出)[^，,。；;]{1,24}(?:位置|空间)$/u;

/** A bounded, source-exact generation aid. It does not create or persist facts. */
export function buildCurrentTurnContract(user:string,history:ReadonlyArray<SourceTurn>=[],options:{sourceStatus?:'clear'|'pending'}={}) {
  if(options.sourceStatus==='pending'||pending.test(user)||user.length>2000||meta.test(user)||reopening.test(user))return;
  const next = /(?:下一步|接下来)(?:接着)?(?:做什么|怎么做|说|做|呢)|从下一步接着说/u.test(user);
  const continuation = /接着往下写|继续写|接着写|续写|往下写|从这之后(?:写|接着)/u.test(user);
  if(!next&&!continuation)return;
  // Only the nearest actual user turn can supply the preceding narrated state.
  // Do not skip a pending turn or an unrelated intervening user turn.
  const previous=history.map((turn,index)=>({turn,index})).filter(({turn})=>turn.role==='user').at(-1);
  const inputs=[...(continuation&&previous?[{text:previous.turn.content,kind:'history' as const,historyIndex:previous.index,status:previous.turn.recognition?.status}]:[]),
    {text:user,kind:'current' as const,historyIndex:undefined,status:options.sourceStatus}];
  const sources:Array<{kind:'history'|'current';historyIndex?:number;text:string}>=[];
  const completed_clauses:Clause[]=[];
  const role_bindings:Array<{quote:string;recipient:'user'|'assistant';sourceIndex:number;start:number;end:number}>=[];
  for(const input of inputs) {
    if(input.status==='pending'||pending.test(input.text)||input.text.length>2000||meta.test(input.text)||reopening.test(input.text))continue;
    const sourceIndex=sources.length;
    const accepted:Clause[]=[];
    const bindings:typeof role_bindings=[];
    for(const match of input.text.matchAll(/[^。；;\n]+/gu)) {
      const sentence=match[0];
      if(nonActual.test(sentence)||/[“”‘’「」『』"`]/u.test(sentence))continue;
      const pieces=[...sentence.matchAll(/[^，,]+/gu)];
      const hasRole=pieces.some(part=>roleResult.test(part[0].trim()));
      for(let i=0;i<pieces.length;i++) {
        const part=pieces[i],quote=part[0].trim();
        if(!quote||quote.length>160||negative.test(quote)||/[？?]/u.test(quote))continue;
        const explicit=/(?:已经|已|也)(?:把[^，,]{1,24})?(?:烧开|烧好|放好|备好|切好|装好|收好|倒好)(?:了)?$/u.test(quote)
          ||/(?:已经|已)(?:放在|摆在|搁在)[^，,]{1,24}(?:了)?$/u.test(quote)
          ||/(?:已经|全部|都)[^，,]{0,24}(?:收好|收拾好|整理完|处理完|装好|装进[^，,]{1,16}|放回[^，,]{1,16}|完成|就绪)(?:了)?$/u.test(quote)
          ||/^(?:我|你)(?:刚|已经|已)把[^，,]{1,32}(?:放上|放到|装进|放回)[^，,]{1,24}$/u.test(quote);
        const role=quote.match(roleResult);
        // A bare placement is accepted only alongside an explicit resulting space.
        const placement=hasRole&&input.kind==='current'&&/^[^，,]{1,24}(?:放上|放到|摆上|搁上|搁到)[^，,]{1,24}$/u.test(quote);
        if(!explicit&&!role&&!placement)continue;
        if(/^(?:请|麻烦|让|能否|可否)|说|问|讲|要求|指令|当作|当成|认为|觉得|所谓|示例|例子/u.test(quote))continue;
        const start=(match.index??0)+(part.index??0)+part[0].indexOf(quote),end=start+quote.length;
        const actor:Actor=/^我/u.test(quote)?'user':/^你/u.test(quote)?'assistant':'unknown';
        accepted.push({quote,actor,sourceIndex,start,end,polarity:'affirmative'});
        if(role)bindings.push({quote,recipient:role[1]==='你'?'assistant':'user',sourceIndex,start,end});
      }
    }
    if(accepted.length) {
      sources.push({kind:input.kind,...(input.historyIndex===undefined?{}:{historyIndex:input.historyIndex}),text:input.text});
      completed_clauses.push(...accepted);role_bindings.push(...bindings);
    }
  }
  if(!completed_clauses.length||completed_clauses.length>8)return;
  return {task_kind:next?'give_next_action_after_current_state':'continue_after_current_narrated_state',sources,completed_clauses,role_bindings,
    answer_requirement:next?'给出在这些原文状态之后尚未完成、现在可做的具体下一步；不重做已完成步骤，不只等待或报告即将完成。':'从这些原文状态之后的新动作或事件开始；保留原文已发生动作的参与者与受益归属，不把原动作说成另一人所做；同一操作不重做或无过渡地重新开启同一整批对象；不推定未知演员。对既有物件的不同操作、明确的新物件及后续主动选择不自动算重做，须与已发生事实区分。'};
}
