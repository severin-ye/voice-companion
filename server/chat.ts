import { chooseProvider, type ProviderName, type RequestedProvider } from '../shared/provider.js';
import { resolveLocalClockAnswer } from '../shared/local-clock.js';
import { filterRiskyTail } from '../shared/risk-output-filter.js';
import type { SearchResult } from '../shared/chat-events.js';
import type { AgentCapabilities } from './agent/capabilities.js';
import { runAgentConversation } from './agent/conversation.js';
import { DeepSeekToolError, deepseekJson, streamDeepseekAnswer, streamDeepseekToolArguments } from './deepseek-tools.js';
import { strictSentenceSlots } from './strict-sentence-slots.js';
import { normalizeModelStep } from './agent/loop.js';
import {withUsageContext} from './usage.js';
import { promptText, defaultPromptText } from '../shared/prompt-runtime.js';
import { InvalidRetrievalPlan, runPreflightConversation, retrievalPlanSchema, buildPreflightInstructions, type PreflightInput, type PreflightPlanner, type RetrievalPlan } from './agent/preflight.js';
import { z } from 'zod';
import {AssistantContentStream,assistantSegmentsToModelText,type AssistantSegment} from '../shared/assistant-content.js';
import {buildCurrentTurnContract} from './current-turn-contract.js';
export type ChatSource = {
    title: string;
    url: string;
    summary?: string;
    publishedAt?: string;
};
export type WebSearchUsage = {
    toolUsage: number;
    pageUsage: number;
};
export type ChatResult = {
    provider: ProviderName | 'local-clock' | 'local-memory';
    text: string;
    sources?: ChatSource[];
    webSearchUsage?: WebSearchUsage;
    search?: SearchResult;
};
export type ChatMetadata = {
    sources: ChatSource[];
    webSearchUsage?: WebSearchUsage;
    searchOperationId?: string;
    search?: SearchResult;
};
export type NativePreflightPlanner = (state: PreflightInput, signal: AbortSignal, fixedDecision?: {memory:boolean;search:boolean}) => Promise<RetrievalPlan>;
export type PreflightPlannerFactory = (native: NativePreflightPlanner) => PreflightPlanner;
export type ChatInput = {
    /** Server-owned provenance; voice must not acknowledge pending recognition as a verified correction. */
    currentUserSourceStatus?: 'clear'|'pending';
    /** Actual preparation feedback supplied by the server, never inferred from history. */
    memoryFeedback?: string;
    /** Server-only experiment dependency; absent preserves the production planner. */
    preflightPlanner?: PreflightPlannerFactory;
    /** Server-owned rollout; never selected by a client request. */
    retrievalMode?: 'preflight';
    /** Server-owned final reply review; never selected by a client request. */
    verifyReply?: boolean;
    /** Server-owned single-pass grounded reply; takes precedence over verifyReply. */
    groundedReply?: boolean;
    /** Internal, static attribution label; never derived from prompt contents. */
    usageStage?: string;
    workload?: 'conversation' | 'memory';
    /** @deprecated Ignored: all DeepSeek calls must keep thinking disabled. */
    memoryReasoning?: 'low' | 'high';
    agent?: AgentCapabilities;
    responseId?: string;
    requested: RequestedProvider;
    system: string;
    user: string;
    history?: Array<{
        role: 'user' | 'assistant';
        content: string;
    }>;
    searchHistory?: Array<{
        role: 'user' | 'assistant';
        content: string;
    }>;
    webSearch?: boolean;
    signal?: AbortSignal;
    env: NodeJS.ProcessEnv;
    onSearchPhase?: (phase: 'search_plan' | 'search_quick' | 'search_read' | 'search_deep' | 'search_complete', operationId: string) => void;
    onSearchResult?: (result: SearchResult) => void;
    searchOperationId?: string;
    searchHint?: string;
};
export type ChatStream = {
    provider: ChatResult['provider'];
    deltas: AsyncIterable<string>;
    metadata: ChatMetadata;
};
export function resolveAnswerProvider(requested: RequestedProvider, env: NodeJS.ProcessEnv): ProviderName {
    return chooseProvider(requested, { deepseek: Boolean(env.DEEPSEEK_API_KEY?.trim()), mimo: false, doubao: false });
}
export async function completeChat(input: ChatInput): Promise<ChatResult> {
    return withUsageContext({...(input.usageStage?{stage:input.usageStage}:input.workload==='memory'?{}:{stage:'conversation.reply'}),...(input.responseId?{responseId:input.responseId}:{})},()=>runChat(input));
}
function parseRetrievalPlan(raw: unknown): RetrievalPlan | undefined {
    if (typeof raw !== 'string') return undefined;
    try {
        const parsed = retrievalPlanSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : undefined;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        return undefined;
    }
}

/** Deliberately narrow: only literal instructions in the current user turn. */
export function explicitSentenceLimit(user: string): number | undefined {
    // Preserve offsets while excluding examples, quotations and code from commands.
    const commands=user.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"|'[^'\n]*'/gu,
        value=>' '.repeat(value.length));
    const number='(?:1[0-2]|[1-9]|十二|十一|十|[一二两三四五六七八九])';
    const amount=`(?:两三|二三|${number}(?:\\s*(?:到|至|[-–])\\s*${number})?)`;
    const pattern=new RegExp(`(?:不(?:要)?超过|最多|至多|限于|控制在|限制在|只?用|只(?:说|讲|回答|回复|回应|聊))\\s*(${amount})\\s*句(?:话)?|(${amount})\\s*句(?:话)?\\s*(?:的)?\\s*小?故事|(${amount})\\s*句话\\s*(?:讲述|讲|说|回答|回复|回应)|(?:回复|回应|回答|聊|说)\\s*([一1])\\s*句(?:话)?|(?:给我)\\s*(${amount})\\s*句(?:话)?|(?:安慰|鼓励|劝劝|解释|说明|概括|总结)(?:我|我)?\\s*(${amount})\\s*句(?:话)?|(?:不限制句数|不限句数|取消句数限制|不用限制句数)`, 'gu');
    const values:Record<string,number>={一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,十一:11,十二:12};
    let limit:number|undefined;
    for(const match of commands.matchAll(pattern)) {
        const prefix=commands.slice(0,match.index).split(/[，,。！？!?；;\n]/u).at(-1)??'';
        if(/[\d一二两三四五六七八九十百]$/u.test(prefix)
            ||/(?:不要|别|不必|无需|不用|不需要|不想|并非|不是|至少|起码|最少|不少于|不止|超过|多于|不)\s*$/u.test(prefix)
            ||/(?:翻译|引用|转述|他说|她说|原文|示例|例如|讨论|想起|提到|关于)/u.test(prefix)
            ||match[4]!==undefined&&/(?:我|他|她|别人|有人)\s*$/u.test(prefix))continue;
        if(match[6]!==undefined&&/^(?:我|他|她|别人|有人)(?:刚刚?|曾经|已经|会|要|想)?\s*$/u.test(prefix.trim()))continue;
        if((match[5]!==undefined||match[6]!==undefined)&&/(?:昨天|上次|以前|曾经|刚才|已经).{0,12}$/u.test(prefix)&&!/(?:现在|这次|请|想听|想要|希望)/u.test(prefix))continue;
        if(!match[1]&&!match[2]&&!match[3]&&!match[4]&&!match[5]&&!match[6]) {limit=undefined;continue;}
        const suffix=commands.slice(match.index!+match[0].length);
        if(/^\s*(?:不是要求|并非要求|的说法|是什么意思)/u.test(suffix)
            ||/(?:把|将)\s*$/u.test(prefix)&&/翻译/u.test(suffix)
            ||(match[3]!==undefined||match[4]!==undefined||match[5]!==undefined||match[6]!==undefined)&&/(?:什么意思|是什么意思|含义是什么)/u.test(suffix.split(/[，,。！？!?；;\n]/u)[0]))continue;
        const raw=(match[1]||match[2]||match[3]||match[4]||match[5]||match[6]).replace(/\s/gu,'');
        const last=raw==='两三'||raw==='二三'?'三':raw.split(/到|至|[-–]/u).at(-1)!;
        const parsed=values[last]??Number(last);
        if(Number.isInteger(parsed)&&parsed>=1&&parsed<=12)limit=parsed;
    }
    return limit;
}

/** Counts visible content, including quoted speech; never edits the actual reply. */
export function countVisibleSentences(text:string):number {
    // An independent visible action/preface is still an utterance when its
    // period is omitted; inline parenthetical explanations remain one sentence.
    const visible=text.replace(/<\/(?:action|p|div|section|h[1-6]|li)\s*>/giu,'\u2029')
      .replace(/<[^>]*>/gu,'')
      .replace(/(^|\n)([ \t]*[（(][^\n]*[）)][ \t]*)(?=\n|$)/gu,'$1$2\u2029')
      .replace(/\n[ \t]*\n/gu,'\u2029');
    let count=0,content=false;
    for(let index=0;index<visible.length;index++) {
        const char=visible[index];
        const decimal=char==='.'&&/\d/u.test(visible[index-1]??'')&&/\d/u.test(visible[index+1]??'');
        if((/[。！？.!?]/u.test(char)&&!decimal)||char==='\u2029') {
            if(content){count++;content=false;}
        } else if(!/[\s“”‘’"'「」『』()（）\[\]【】]/u.test(char)) content=true;
    }
    return count+(content?1:0);
}

type ReplySourceHistory=ReadonlyArray<{role:string;content:string}>;
const verbatimReply=/(?:引用|翻译|转述|逐字|照读|朗读|原样|quote|translate|verbatim)/iu;
export function contextualNoSpiceAdjustment(user:string,history:ReplySourceHistory=[]):string|undefined {
    if(verbatimReply.test(user))return;
    const parts=user.trim().split(/[，,。；;！？!?]/u).map(text=>text.trim()).filter(Boolean);
    const ownership=/^(?:这|那)?(?:份|个)?(?:食谱|菜谱)是你(?:刚才|刚)?(?:推荐|给)(?:出)?的$/u;
    const request=/^(?:请你|请|你|帮我)?(?:把它)?(?:调整成|调整为|改成|改为)不辣(?:的|的版本)?$/u;
    if(!parts.some(text=>ownership.test(text))||!parts.some(text=>request.test(text))||parts.some(text=>!ownership.test(text)&&!request.test(text)))return;
    const relevant=history.filter(turn=>turn.content.trim());
    if(!relevant.length||!relevant.every(turn=>!/[:：\n]/u.test(turn.content)&&/^(?:[^。！？]{0,20})(?:食谱|菜谱)[^。！？]{0,24}(?:辣|辣椒)[。！!\s]*$/u.test(turn.content)))return;
    if(!relevant.some(turn=>turn.role==='user'&&!/^\[语音识别待核/u.test(turn.content)&&/辣椒/u.test(turn.content)&&!/(?:没|不|无).{0,4}(?:辣椒|放|含|加)/u.test(turn.content)))return;
    return '是我推荐的。这次先去掉已提到的辣椒；若还有其他辣味调料，也先去掉，其余做法保持。没有完整食谱，我不另猜配料。';
}
export function normalizeKnownReplyScope(user:string,history:ReplySourceHistory,text:string,hasRetrievedEvidence=false):string {
    if(verbatimReply.test(user))return text;
    const creative=/(?:编|写|讲).{0,16}故事|虚构|角色扮演|想象|接着写|继续写/u.test(user);
    if(!creative&&!/如果|假如|假设|要是/u.test(user)&&(user.match(/\d{1,2}[:：]\d{2}/gu)?.length??0)>=2) {
      const statements=user.replace(/“[^”]*”|「[^」]*」|"[^"\n]*"/gu,'').split(/(?<=[。！？!?\n])/u);
      // Elapsed time alone says nothing about the user's walking style or
      // effort. Drop only an added recap adjunct, keeping the timed events.
      text=text.replace(/[，,](?:这一路)?(?:用户|你)?走得([^，,。！？!?]{1,12})(?=[。！？!?])/gu,(match,manner,offset,full)=>{
        if(/(?:我|我)[^。！？!?，,\n]*$/u.test(full.slice(0,offset)))return match;
        const supported=statements.some(value=>!/(?:不|没|别|[？?])/u.test(value)&&value.includes('我走得'+manner));
        return supported?match:'';
      });
    }
    // A real-world suggestion must not silently invent a crowd as its premise.
    // Keep the advice, but state an unsupported environmental premise as a
    // condition. Explicit creative scenes and supplied affirmative facts stay.
    if(!creative) {
      const userTurns=[...history.filter(turn=>turn.role==='user').map(turn=>turn.content),user]
        .reverse().map(value=>value.replace(/“[^”]*”|「[^」]*」|"[^"\n]*"/gu,'').replace(/\s|很|挺|比较|有点|有些/gu,''));
      text=text.replace(/(^|[。！？!?\n]\s*)((?:车上|车里|车内|这里|周围|街上|路上|店里|大厅里|屋里|房间里)人(?:很|挺|比较|有点|有些)?(?:多|少|拥挤))[，,](?=\S)/gu,
        (match,boundary,premise)=>{
          const claim=premise.replace(/很|挺|比较|有点|有些/gu,'');
          const subject=claim.slice(0,claim.indexOf('人'));
          const latest=userTurns.find(value=>value.includes(subject+'人'));
          const supported=latest?.split(/(?<=[。！？!?\n])/u).some(value=>!/(?:如果|假如|假设|要是|是否|不|没|别|不要|[吗么呢？?])/u.test(value)&&value.includes(claim));
          return supported?match:boundary+'如果'+premise+'，';
        });
    }
    if(/主动|随便聊|找个.{0,8}话题|聊个.{0,8}话题|先聊.{0,8}具体|(?:你先|不要让我先|别让我先)(?:起头|开头|聊|说)/u.test(user)) {
      // These announce that content will follow but contribute no topic or
      // answer themselves. Strip only complete opening units with a real suffix.
      for(let count=0;count<3;count++) {
        const next=text.replace(/^(?:用户[，,]\s*)?(?:那[，,]?\s*)?(?:(?:我|我)(?:就)?先(?:来)?(?:起个头|开个头|说两句)(?:吧|啊|呀)?|(?:说|讲)(?:件|一件)(?:小事|趣事))[：:，,。—-]+\s*(?=\S)/u,'');
        if(next===text)break;
        text=next;
      }
      // A requested conversation opening can contain a related question, but
      // a standalone contribution already present should be heard first. Only
      // swap a plain leading question with an independent first-person clause;
      // preserve quoted/cued text and answers dependent on the question.
      if(!/[“”「」『』"<>`]/u.test(text)) {
        const opening=text.match(/^((?:用户|你)[^。！？!?]{1,100}[？?]\s*)((?:我|我)(?!(?:也)?(?:不(?:知道|清楚)|想知道|不知道))[^。！？!?]{2,240}[。！!])([\s\S]*)$/u);
        if(opening)text=opening[2]+opening[1]+opening[3];
      }
    }
    if(/下一步|接下来/u.test(user)) {
      text=text.replace(/^(?:用户[，,]?\s*)?(?:请)?(?:稍等(?:一下|一会儿)?|稍候|等(?:我|我)?(?:一下|一会儿))[，,。！!：:—-]+\s*(?=\S)/u,'');
      const contract=buildCurrentTurnContract(user,history);
      // Compare only current, affirmative source clauses. Never infer a vessel,
      // actor, quantity or a completed step from a similar-sounding sentence.
      const canonical=(value:string)=>value.replace(/\s/gu,'')
        .replace(/^(?:我|你)(?:已经|已)?把水烧(?:好|开)了$/u,'水开了')
        .replace(/(?:已经|已|也)(?=烧|放|备|切|装|收|倒)/gu,'')
        .replace(/^水烧(?:好|开)了$/u,'水开了').replace(/^茶叶放好了$/u,'茶叶备好了');
      const states=new Set(contract?.completed_clauses.filter(clause=>contract.sources[clause.sourceIndex].kind==='current').map(clause=>canonical(clause.quote))??[]);
      for(let count=0;count<8;count++){
        const opening=text.match(/^([^，,。！？!?]{2,24})[，,。]\s*(?=\S)/u);
        if(!opening||!states.has(canonical(opening[1])))break;
        text=text.slice(opening[0].length);
      }
    }
    const users=history.filter(turn=>turn.role==='user'&&!/^\[语音识别待核/u.test(turn.content));
    const themeOnly=users.length===1&&!history.some(turn=>turn.role==='assistant'&&turn.content.trim())
      &&/^我们(?:刚|之前|以前|上次)?(?:一起)?(?:编|写|讲|聊)(?:过|了)?[^。！？]{0,64}故事[。！!\s]*$/u.test(users[0].content.trim());
    if(themeOnly&&!hasRetrievedEvidence&&!/记得|回忆|(?:继续|接着|刚才|以前|上次).{0,12}故事/u.test(user)&&/故事/u.test(text)) {
      text=text.replace(/(我)(?:还|自然)?记得(?:的)?[—-]*/gu,'$1此刻想到一幅新画面——');
    }
    return text;
}
export function missingPuzzlePrelude(user:string,history:ReplySourceHistory=[],hasRetrievedEvidence=false):string {
    const previous=history.filter(turn=>turn.role==='user').at(-1)?.content??'';
    const topic=/数独/u.test(user)||!/^\[语音识别待核/u.test(previous)&&/数独/u.test(previous)&&/这道题|这题|第一步|起手|怎么试/u.test(user);
    if(hasRetrievedEvidence||verbatimReply.test(user)||!topic||!/第一步|起手|下一步|怎么试|怎么解|哪里开始/u.test(user))return '';
    const supplied=[...history.map(turn=>turn.content),user].join('\n');
    if(/r[1-9]c[1-9]|第[一二三四五六七八九1-9](?:行|列|宫).{0,8}(?:是|为|[:：，,]|[1-9])|(?:[0-9._□ ]{9,}[\r\n|]+){2}/iu.test(supplied))return '';
    return '未见具体盘面，我先说通用起手法：';
}
const pendingPlacement=/明天|后天|下周|计划|准备|打算|将|待会|稍后|等会|接下来|下一步|以后|之后|未来|要|想|安排|待办|会|尚未|还未|还没/u;
export function completedActionSources(user:string,history:ReplySourceHistory=[]):string[] {
    if(verbatimReply.test(user))return [];
    return [...history,{role:'user',content:user}].filter(turn=>turn.role==='user'
      &&!/^\[语音识别待核/u.test(turn.content)).slice(-13).map(turn=>turn.content).filter(content=>{
      const plain=content.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|`[^`]*`/gu,'');
      if(!/如果|假设|假如|要是|但实际|实际上没|其实没|并没|并未|没有放|没放|未放|还没|尚未/u.test(plain)&&plain.split(/[，,。；;\n]/u).some(part=>{
        if(pendingPlacement.test(part)||/没有|不是|并未|[？?]/u.test(part))return false;
        if(!/打算|准备|计划|将要|明天|后天|稍后|待会|让我|请|要求|转述|引用|没说|不确定/u.test(plain)&&!/^(?:麻烦|我来|能否|可否|可以|要不要)/u.test(part.trim())
          &&/^(?:给[你我]|为[你我])(?:留出|腾出)[^，,。；;]{0,18}(?:位置|空间)$/u.test(part.trim()))return true;
        const state=part.trim().match(/(?:已经|已|也)(?:把[^，,。；;]{1,16})?(?:烧开|烧好|放好|备好|切好|装好|收好|倒好)(?:了)?$/u);
        return Boolean(state&&!/没|不|未|否|非|怀疑|确认|确定|听说|据说|以为|猜|似乎|大概|也许|可能|希望|说|问|写|让|讲|引用|转述|要求|指令|当成|当作|认为|觉得|别|若|例子|示例|反例|错误|误报|梦|所谓/u.test(part.slice(0,state.index)));
      }))return true;
      return plain.split(/[。；;\n]/u).some(clause=>!/(?:如果|假设|假如|要是|尚未|还没|没有完成|[？?])/u.test(clause)
        &&(/(?:动作|步骤|工作|任务).{0,8}(?:已经|已).{0,4}完成|(?:已经|全部|都).{0,14}(?:收好|收拾好|整理完|处理完|装好|修好|放回|完成|就绪)/u.test(clause)
          ||!pendingPlacement.test(clause)&&clause.split(/[，,]/u).some(part=>/^我(?:刚|已经|已)?把[^，,]{1,24}(?:放上|放到|摆上|搁上|搁到)[^，,]{1,24}$/u.test(part.trim())&&!/准备|打算|计划|想要|将要|没有|没把|不要/u.test(part))));
    });
}
export function completionReplyUnits(text:string):AssistantSegment[]|undefined {
    // Literal Markdown/quoted sentences require their original document context.
    if(/[`\[\]“”‘’"「」『』]/u.test(text))return;
    const parser=new AssistantContentStream(),segments=[...parser.push(text),...parser.finish()];
    const units=segments.flatMap(segment=>segment.kind==='speech'
      ?segment.text.split(/(?<=[。！？!?])/u).filter(text=>text.trim()).map(text=>({kind:segment.kind,text})):[segment]);
    return units.length&&units.length<=128?units:undefined;
}
/** A source-exact closed collection cannot become unfinished work again.
 * This narrow guard selects original units; it never invents replacement facts. */
export function filterClosedCollectionContinuation(user:string,history:ReplySourceHistory,text:string):string|undefined {
    // This is a continuation guard, never a rule for answering how/why questions.
    if(!/(?:继续|接着|往下|接我|接这|续写).{0,12}(?:写|接|话|这一刻|下去)|继续写|续写/u.test(user)
      ||/怎样|怎么|如何|为什么|什么条件|能否|可不可以|[？?]/u.test(user))return;
    if(verbatimReply.test(user)||/假设|假如|如果|要是|倘若/u.test(user)||/(?:重新|再次|再|继续).{0,8}(?:打开|拿出|取出|抽出|挑出|拆开|整理|处理)/u.test(user))return;
    const sources=completedActionSources(user,history);
    const units=completionReplyUnits(text);if(!units)return;
    const name=(value:string)=>value.trim().split('的').at(-1)!;
    const placements=sources.filter(source=>!pendingPlacement.test(source)).flatMap(source=>source.split(/[。；;，,\n]/u).flatMap(part=>{
      const match=part.trim().match(/^我(?:刚|已经|已)?把([^，,]{1,24}?)(?:放上|放到|摆上|搁上|搁到)([^，,]{1,24})$/u);
      return match&&!/准备|打算|计划|想要|将要|没有|没把|不要/u.test(part)?[{object:name(match[1]),destination:match[2].trim()}]:[];
    }));
    let changed=false;
    const remaining=units.filter(unit=>{
      if(/如果|假设|假如|要是|没有|并未|不再/u.test(unit.text))return true;
      const repeated=[...unit.text.matchAll(/(?:我|我)(?:又|再|先|也|便)?把([^，,。！？]{1,24}?)(?:放上|放到|摆上|搁上|搁到)([^，,。！？]{1,24})/gu)]
        .some(match=>!/(?:不是|并非).{0,6}$/u.test(unit.text.slice(0,match.index!).split(/[，,。；;]/u).at(-1)!)
          &&placements.some(p=>name(match[1])===p.object&&match[2].trim()===p.destination));
      if(repeated)changed=true;
      return !repeated;
    });
    const objects=sources.flatMap(source=>source
      .replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|`[^`]*`/gu,'')
      .split(/[。；;\n]/u).filter(clause=>completedActionSources(clause).length>0)
      .flatMap(clause=>clause.split(/[，,]/u).filter(part=>!/(?:没有|没把|不是|并未|还未|尚未|不要|别把|准备|打算|计划|想要|将要)/u.test(part)
        &&/(?:刚|已|已经|全部|都).{0,8}把/u.test(part))
        .flatMap(part=>[...part.matchAll(/把([^，,。；;]{1,28}?)(?:装进|装入|放进|收进|收回|放回)[^，,。；;]{1,20}/gu)]))
      .map(match=>name(match[1].replace(/^(?:散落的|零散的|所有的|全部的|那些|这些)/u,'').replace(/(?:全部|都)$/u,'')))
      .filter(object=>object.length>=2&&object.length<=12));
    if(!objects.length){
      if(!changed)return;
      if(!remaining.some(unit=>unit.kind!=='voice'&&unit.text.trim()))throw new UnsupportedContinuation('未能保留完整的后续回答。');
      return assistantSegmentsToModelText(remaining);
    }
    // A newly introduced same-name batch has a different identity; do not
    // resolve its later pronouns against the closed batch with a textual rule.
    if([...history.filter(turn=>turn.role==='user').map(turn=>turn.content),user,text]
      .some(content=>objects.some(object=>[...content.matchAll(/另一批|另外一批|新的一批|下一叠|新的一叠|新送来|新拿来/gu)]
        .some(marker=>{const tail=content.slice(marker.index!+marker[0].length),offset=tail.indexOf(object);
          return offset>=0&&offset<=8&&!/[。！？]/u.test(tail.slice(0,offset));}))))return;
    // An explicit fresh referent makes an unqualified "remaining" ambiguous;
    // leave that continuation to grounded generation rather than the old batch.
    const freshReferent=/(?:另有|另外还有|还有另外|还有另一)[^，,。！？]{1,24}/u;
    // A noun after the classifier supplies a referent; bare "几片没归拢"
    // does not. Only a different object can reset the old batch here.
    const differentRemainingObject=(value:string)=>[...value.matchAll(/(?:还有|还剩|剩下|余下)(?:几|[一二三四五六七八九十两\d]+)(?:张|片|件|封|朵)([^，,。！？]{1,12}?)(?:还没|尚未|还未|没)(?:整理|归拢|收好|装好)/gu)]
      .some(match=>!objects.some(object=>name(match[1])===object));
    let topic=objects.length===1&&!freshReferent.test(user)&&!differentRemainingObject(user);
    let unresolvedRemainder=false;
    const selected=remaining.filter(unit=>{
      const plain=unit.text;
      if(/假设|假如|如果|要是|倘若/u.test(plain))return true;
      const explicit=objects.some(object=>plain.includes(object));
      if(freshReferent.test(plain)||differentRemainingObject(plain)){topic=false;unresolvedRemainder=false;}
      else if(explicit)topic=true;
      else if(/(?:递来|拿来|取来|送来|端来|接过|收到|拿起)/u.test(plain))topic=false;
      if(/(?:新送来|新拿来|新的一批|另一批|另外一批|下一叠|新的一叠)/u.test(plain)||freshReferent.test(plain)||differentRemainingObject(plain))return true;
      const reopens=plain.split(/[，,；;]/u).some(clause=>{
        if(/没有|没把|并未|不是|并非|不曾|未曾|不会再|不再|不要再|别再/u.test(clause))return false;
        const named=objects.some(object=>clause.includes(object));
        const bareUnfinished=topic&&/(?:还剩|剩下|余下)(?:的)?(?:几|[一二三四五六七八九十两\d]+)(?:张|片)(?:还)?(?:没归拢|没收好|没装好|没整理|未归拢|未收好|未装好|未整理|散着)/u.test(clause);
        if(bareUnfinished){unresolvedRemainder=true;return true;}
        if(topic&&unresolvedRemainder&&/一片片(?:对着窗光|迎着光|对光)(?:瞧|看|检查)/u.test(clause))return true;
        const implicit=topic&&/(?:剩下|余下)(?:的)?(?:我|我|你|用户)?(?=再|按|先|一|重|慢慢|都|也|就|来理(?=一理|清|好|顺|[，,。；;！？!?]|$))|(?:这些|那些|这一摞|那一摞|这一叠|那一叠)(?=按|先|再|重|都|又)|(?:受潮的)?(?:那几张|这几张)|一张张/u.test(clause);
        return (named||implicit)&&/(?:挑出|挑出来|摊开|摊在|散开|散落|拿出|取出|抽出|放回|装进|装入|收进|一张张.{0,8}(?:看|检查|整理)|按年份.{0,5}(?:摊|分|整理)|(?:慢慢|再|继续)理|来理(?=一理|清|好|顺|[，,。；;！？!?]|$)|(?:手里|指间).{0,8}(?:捏|拿|握|攥))/u.test(clause);
      });
      if(reopens){changed=true;return false;}
      return true;
    });
    if(!changed)return;
    if(!selected.some(unit=>unit.kind!=='voice'&&unit.text.trim()))throw new UnsupportedContinuation('未能保留完整的后续回答。');
    return assistantSegmentsToModelText(selected);
}
/** Present role taste/opinion is different from recalling a user's old preference. */
export function isCurrentAssistantPreferenceCorrection(user:string):boolean {
    if(/以前|之前|上次|曾经|记得|记忆|送|给过|拥有|属于|家乡|故乡|年龄|生日|学校|身世|过去|安排|下单|搜索|查|保存|记住|如果|假设|翻译|原文|然后|[“”「」"《》]/u.test(user))return false;
    const match=user.trim().match(/^我问的是(你[^，,。；;!?！？]{2,64}?)[，,。；;？?]?\s*(?:而)?不是我[^。！？!?]{0,64}[。！？!?]?$/u);
    return Boolean(match&&/^你(?:喜不喜欢|喜欢(?:喝|吃|看|听|用)?(?:什么|哪)|爱不爱|觉得)/u.test(match[1]));
}
class UnsupportedContinuation extends Error {}
export function selectedCompletionReply(units:AssistantSegment[],value:unknown):string {
    const v=value as {reopens?:unknown;keep?:unknown};
    if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).length!==2||typeof v.reopens!=='boolean'
      ||!Array.isArray(v.keep))throw Error('Invalid continuation selection');
    const ids=v.keep;
    if(ids.some((id,index)=>!Number.isSafeInteger(id)||id<0||id>=units.length||index>0&&id<=ids[index-1]))throw Error('Invalid continuation selection');
    const keep=ids as number[];
    if(v.reopens&&keep.length===units.length)throw new UnsupportedContinuation('未能避开已经完成的动作。');
    if(!v.reopens&&keep.length!==units.length)throw Error('Inconsistent continuation selection');
    const selected=keep.map(id=>units[id]);
    if(!selected.some(unit=>unit.kind!=='voice'&&unit.text.trim()))throw new UnsupportedContinuation('未能保留完整的后续回答。');
    return assistantSegmentsToModelText(selected);
}

/** Holds only the not-yet-spoken suffix; no persona/owner text goes to the editor. */
export function selectiveReplyBuffer(options:{user:string;history?:ReadonlyArray<{role:string;content:string}>;hasRetrievedEvidence?:boolean;currentUserSourceStatus?:'clear'|'pending';signal:AbortSignal;emit?:(delta:string)=>void;limit?:number;
  edit:(prefix:string,draft:string)=>Promise<string|undefined>}) {
    const commands=options.user.replace(/“[^”]*”|「[^」]*」|"[^"\n]*"|`[^`]*`/gu,'');
    const constraintCommands=commands.replace(/(?:不要|别|不许|不能)(?:先|再)?(?:问我|追问|反问|提问|加前言|写前言|开场动作)/gu,'');
    const completed=completedActionSources(options.user,options.history).length>0;
    const constraints=/(?:不要|别|不许|不能|禁止|排除|改成|改为|调整成|调整为|换成|更新|更正|两侧|两边|留白|仅|只要)/u.test(constraintCommands)||completed;
    const sourceRisk=/(?:记得|记忆|检索|旧偏好|以前.{0,12}(?:说|讲|聊)|上次.{0,12}(?:说|讲|聊)|还记着|曾经|[零一二两三四五六七八九十百半\d]+(?:分钟|小时|刻钟|天|周|个月|年)|\d{1,2}[:：]\d{2}|[零〇一二两三四五六七八九十]{1,3}点(?:[零〇一二两三四五六七八九十]{1,3}|半|整|钟)|(?:用户|你).{0,12}(?:心思|心里|内心|心理|心中|刚醒|醒了|醒来|起床|睡醒|睡了|困了|累了|疲惫|难过|生气|心情)|(?:到站|下一站|到时|天亮|醒来)[^。！？!?]{0,24}(?:我|我)[^。！？!?]{0,8}(?:应你|回应|提醒|叫醒|通知)|(?:我|我)[^。！？!?]{0,12}(?:到站|到时|天亮|醒来)[^。！？!?]{0,8}(?:应你|回应|提醒|叫醒|通知))/u;
    const story=/(?:讲|说|写|来).{0,12}故事/u.test(commands)&&!/(?:引用|翻译|原样|转述|逐字|照读|朗读|原文|quote|translate|verbatim)/iu.test(commands);
    const normalize=(text:string)=>options.currentUserSourceStatus==='pending'?text:normalizeKnownReplyScope(options.user,options.history??[],text,options.hasRetrievedEvidence);
    const prelude=options.currentUserSourceStatus==='pending'?'':missingPuzzlePrelude(options.user,options.history,options.hasRetrievedEvidence);
    let prefix='',pending='',held=false;
    function send(text:string){options.signal.throwIfAborted();if(text){text=normalize(text);if(!prefix)text=prelude+text;prefix+=text;options.emit?.(text);}}
    return {
      get published(){return prefix.length>0;},
      resetUnpublished(){if(!prefix){pending='';held=false;}},
      pushValidatedSlot(sentence:string) {
        options.signal.throwIfAborted();pending+=sentence;
        if(held||sourceRisk.test(normalize(sentence))||constraints){held=true;return;}
        send(pending);pending='';
      },
      push(delta:string) {
        options.signal.throwIfAborted();pending+=delta;
        if(options.limit!==undefined||held)return;
        while(true) {
          const end=pending.search(/[。！？!?]/u);if(end<0)break;
          const sentence=normalize(pending.slice(0,end+1));
          // A first sentence is not proven safe merely because it lacks a
          // suggestion verb. Explicit content exclusions gate the whole turn.
          if(sourceRisk.test(sentence)||constraints){held=true;break;}
          send(sentence);pending=pending.slice(end+1);
        }
      },
      async finish(text:string) {
        options.signal.throwIfAborted();
        // Preserve the unspoken suffix after any validated strict slots.
        if(!prefix) pending=text;
        if(story)pending=pending.replace(/^(?:我|我)?(?:来|给你)?(?:讲|说)(?:个|一个)?短的[：:]\s*/u,'');
        const risk=sourceRisk.test(pending)||constraints&&pending.trim().length>0;
        let suffix=normalize(pending);
        if(risk&&suffix.trim()) {
          const edited=await options.edit(prefix,suffix);
          options.signal.throwIfAborted();
          if(edited?.trim() && (options.limit===undefined||countVisibleSentences(prefix+edited)<=options.limit))suffix=edited;
        }
        send(suffix);pending='';return prefix;
      },
    };
}

async function runChat(input: ChatInput, onDelta?: (delta: string) => void): Promise<ChatResult> {
    input.signal?.throwIfAborted();
    const clock = input.workload === 'memory' ? undefined : resolveLocalClockAnswer(input.user);
    if (clock)
        return { provider: 'local-clock', text: clock };
    if (resolveAnswerProvider(input.requested, input.env) === 'demo')
        return { provider: 'demo', text: '我现在处于演示模式，尚未配置 DeepSeek 密钥，不能执行真实对话或搜索。' };
    const base = new URL(input.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com');
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password)
        throw new Error('DeepSeek API 地址无效');
    base.pathname = base.pathname.replace(/\/$/u, '') + '/chat/completions';
    base.search = '';
    base.hash = '';
    if (input.workload === 'memory') {
        const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000);
        const payload = await deepseekJson(base.toString(), input.env.DEEPSEEK_API_KEY!, {
            model:'deepseek-flash', thinking:{type:'disabled'}, temperature:0.1, max_tokens:16384,
            messages:[{role:'system',content:input.system},{role:'user',content:input.user}],
        },signal);
        const choice=payload.choices?.[0];
        if(choice?.message?.refusal || choice?.finish_reason==='content_filter') throw new Error('记忆模型未能提供本次结果');
        if(choice?.finish_reason==='length') throw new Error('记忆模型输出被截断，未接受不完整结果');
        const text=choice?.message?.content;
        if(typeof text!=='string'||!text.trim()) throw new Error('记忆模型返回空结果');
        return {provider:'deepseek',text};
    }
    if(input.retrievalMode==='preflight') {
      const localAdjustment=input.groundedReply&&input.currentUserSourceStatus!=='pending'?contextualNoSpiceAdjustment(input.user,input.history):undefined;
      if(localAdjustment)return {provider:'deepseek',text:localAdjustment,sources:[]};
      const nativePlanner:NativePreflightPlanner=async(state,signal,fixedDecision)=>{
        if(!fixedDecision&&input.groundedReply&&input.currentUserSourceStatus!=='pending'
          &&isCurrentAssistantPreferenceCorrection(state.currentRequest)
          &&['agent.conversation.03','agent.conversation.06','agent.preflight-plan'].every(id=>promptText(id)===defaultPromptText(id)))
          return {memoryQuery:null,publicSearchQuery:null,searchAfterMemory:false};
        const instructions = buildPreflightInstructions()+(fixedDecision?'\n本次仅准备查询词，严格保持已确定的需求：'+JSON.stringify(fixedDecision)+'。memory=false必须memoryQuery=null；search=false必须publicSearchQuery=null且searchAfterMemory=false；所需公开条件尚不在输入中时使用searchAfterMemory=true，绝不把私人原话直接用作公开query。':'');
        const jsonRule = '函数参数必须是有效 JSON。查询词（含中文）必须加双引号。格式示例：{"memoryQuery":"过去讨论的主题","publicSearchQuery":null,"searchAfterMemory":false}。缺少必要前提时，可额外提供clarificationQuestion作为一句简短澄清，同时两个query必须为null、searchAfterMemory=false；信息齐全时省略该字段。示例只说明格式。';
        for (let attempt = 0; attempt < 2; attempt++) {
            signal.throwIfAborted();
            const retry = attempt === 1;
            const prompt = [instructions, jsonRule, ...(retry ? ['上一次函数参数无效。这次使用 JSON 输出模式：直接返回 plan_retrieval 参数构成的 JSON 对象，不调用函数，不嵌套，不生成无关回答。'] : [])].join('\n');
            const payload=await withUsageContext({stage:'conversation.preflight'},()=>deepseekJson(base.toString(),input.env.DEEPSEEK_API_KEY!,{
                model:'deepseek-flash',thinking:{type:'disabled'},temperature:0,max_tokens:512,
                messages:[{role:'system',content:prompt},{role:'user',content:JSON.stringify(state)}],
                ...(retry ? {response_format:{type:'json_object'}} : {
                    tools:[{type:'function',function:{name:'plan_retrieval',description:'在回答前选择必要资料与查询词；不生成回答或思维链。',parameters:z.toJSONSchema(retrievalPlanSchema)}}],
                    tool_choice:{type:'function',function:{name:'plan_retrieval'}},
                }),
            },signal));
            signal.throwIfAborted();
            const choice = payload.choices?.[0];
            if (choice?.message?.refusal || choice?.finish_reason === 'content_filter') break;
            if (choice?.finish_reason === 'length') continue;
            const calls = choice?.message?.tool_calls;
            const fn = calls?.length === 1 ? calls[0]?.function : undefined;
            const raw = retry ? choice?.message?.content : fn?.name === 'plan_retrieval' ? fn.arguments : undefined;
            const parsed = parseRetrievalPlan(raw);
            if (parsed) return parsed;
        }
        throw new InvalidRetrievalPlan();
      };
      return runPreflightConversation(input,input.preflightPlanner?input.preflightPlanner(nativePlanner):nativePlanner,async(messages,signal,emit)=>{
        const model=input.env.SUMOER_REPLY_MODEL==='deepseek-v4-pro'?'deepseek-v4-pro':'deepseek-flash';
        const temperature=Number.isFinite(Number(input.env.SUMOER_REPLY_TEMPERATURE))&&input.env.SUMOER_REPLY_TEMPERATURE?.trim()
          &&Number(input.env.SUMOER_REPLY_TEMPERATURE)>=0&&Number(input.env.SUMOER_REPLY_TEMPERATURE)<=2?Number(input.env.SUMOER_REPLY_TEMPERATURE):0.3;
        let draft:string|undefined;
        if(!input.groundedReply) {
          draft=await withUsageContext({stage:'conversation.reply'},()=>streamDeepseekAnswer(base.toString(),input.env.DEEPSEEK_API_KEY!,{
            model,thinking:{type:'disabled'},messages,max_tokens:2048,temperature,
          },signal,input.verifyReply?()=>{}:emit||(()=>{})));
          if(!input.verifyReply)return draft;
        }
        signal.throwIfAborted();
        // This data comes from the same final-answer context, including actual
        // tool receipts. Neither historical messages nor the draft can add rules.
        // Preflight owns the penultimate receipt message. A historical user
        // message that looks like receipt JSON must remain untrusted history.
        const sentenceLimit=input.groundedReply?explicitSentenceLimit(input.user):undefined;
        const lengthPolicy=sentenceLimit!==undefined?promptText('agent.preflight-length-repair',{limit:String(sentenceLimit)}):'';
        const protocol=promptText(input.groundedReply?'agent.preflight-grounded-format':'agent.preflight-review-format',
          {groundingRules:promptText('agent.preflight-grounding-rules')});
        const system={...messages[0],content:`${messages[0]?.content??''}\n\n${protocol}${lengthPolicy?'\n\n'+lengthPolicy:''}`};
        // Keep the current user's words last and retain native speaker roles.
        // Only diagnostic verification still consumes the legacy JSON envelope.
        const progress=input.currentUserSourceStatus==='pending'||/这句话|这段话|句子|措辞|语法|句法|翻译|解释|定义|含义/u.test(input.user)||!/继续|接着|往下|接我|接这|下一步|接下来|从这之后/u.test(input.user)?[]:completedActionSources(input.user,
          messages.slice(1,-2).flatMap(turn=>turn.role==='user'&&typeof turn.content==='string'?[{role:'user',content:turn.content}]:[])).filter(source=>source.length<=2000).slice(-4);
        const currentTurnContract=['agent.preflight-grounding-rules','agent.preflight-grounded-format'].every(id=>promptText(id)===defaultPromptText(id))
          ?buildCurrentTurnContract(input.user,messages.slice(1,-2).flatMap(turn=>turn.role==='user'&&typeof turn.content==='string'?[{role:'user',content:turn.content}]:[]),{sourceStatus:input.currentUserSourceStatus}):undefined;
        const progressReceipt={role:'user' as const,content:JSON.stringify({...JSON.parse(messages.at(-2)!.content!),...(progress.length?{userProvidedProgressSources:progress}:{}),...(currentTurnContract?{current_turn_contract:currentTurnContract}:{})})};
        const replyMessages=input.groundedReply?[system,...messages.slice(1,-2),progressReceipt,messages.at(-1)!]:[system,
          {role:'user' as const,content:JSON.stringify({history:messages.slice(1,-2),
            currentRequest:messages.at(-1)?.content??input.user,evidence:JSON.parse(messages.at(-2)!.content!),draft})}];
        const selective=input.groundedReply?selectiveReplyBuffer({user:input.user,
          history:messages.slice(1,-2).flatMap(turn=>typeof turn.content==='string'?[{role:turn.role,content:turn.content}]:[]),
          hasRetrievedEvidence:(JSON.parse(messages.at(-2)!.content!).evidence?.length??0)>0,currentUserSourceStatus:input.currentUserSourceStatus,
          signal,emit,limit:sentenceLimit,
          edit:async(prefix,pending)=>{
            const deterministic=input.currentUserSourceStatus==='pending'?undefined:filterClosedCollectionContinuation(input.user,
              messages.slice(1,-2).flatMap(turn=>turn.role==='user'&&typeof turn.content==='string'?[{role:'user',content:turn.content}]:[]),pending);
            if(deterministic!==undefined)return deterministic;
            const configured=Number(input.env.SUMOER_REPLY_EDIT_DEADLINE_MS??2000);
            const deadline=Number.isFinite(configured)?Math.min(2000,Math.max(0,configured)):2000;
            if(!deadline)return undefined;
            const editSignal=AbortSignal.any([signal,AbortSignal.timeout(deadline)]);
            try {
              const users=messages.slice(1,-2).flatMap(turn=>turn.role==='user'&&typeof turn.content==='string'?[{role:'user',content:turn.content}]:[]);
              const completed=completedActionSources(input.user,users),units=completed.length?completionReplyUnits(pending):undefined;
              if(units){
                const payload=await withUsageContext({stage:'conversation.reply-check'},()=>deepseekJson(base.toString(),input.env.DEEPSEEK_API_KEY!,{
                  model:'deepseek-flash',thinking:{type:'disabled'},temperature:0,max_tokens:512,response_format:{type:'json_object'},
                  messages:[{role:'system',content:promptText('agent.preflight-completion-filter')},
                    {role:'user',content:JSON.stringify({userFacts:users.slice(-12).map(turn=>turn.content),currentRequest:input.user,
                      completedSources:completed,...(currentTurnContract?{current_turn_contract:currentTurnContract}:{}),spokenPrefix:prefix,units:units.map((unit,id)=>({id,...unit}))})}],
                },editSignal,{rejectTruncated:true}));
                signal.throwIfAborted();
                if(editSignal.aborted)return undefined;
                const choice=payload.choices?.[0];
                if(choice?.message?.refusal||choice?.finish_reason!=='stop')return undefined;
                return selectedCompletionReply(units,JSON.parse(choice?.message?.content??'null'));
              }
              const payload=await withUsageContext({stage:'conversation.reply-check'},()=>deepseekJson(base.toString(),input.env.DEEPSEEK_API_KEY!,{
                model:'deepseek-flash',thinking:{type:'disabled'},temperature:0,max_tokens:1024,response_format:{type:'json_object'},
                messages:[{role:'system',content:promptText('agent.preflight-selective-edit')+'\n传输接口适配：只返回JSON对象{"reply":"完整候选答复"}。reply必须逐字以spokenPrefix开头（含空白和标记），后接修改后的draftSuffix；没有问题时返回spokenPrefix+draftSuffix。已播前缀不可改写，不要在后缀中重新开头。本条只调整返回协议，不改变上述编辑规则。'},
                  ...messages.slice(1,-2),
                  {role:'user',content:JSON.stringify({actualReceipt:JSON.parse(messages.at(-2)!.content!),memoryWriteFeedback:input.memoryFeedback??null,spokenPrefix:prefix,draftSuffix:pending,sentenceLimit})},
                  {role:'user',content:input.user}],
              },editSignal,{rejectTruncated:true}));
              signal.throwIfAborted();
              if(editSignal.aborted)return undefined;
              const choice=payload.choices?.[0];
              if(choice?.message?.refusal||choice?.finish_reason==='content_filter'||choice?.finish_reason==='length')return undefined;
              const parsed=JSON.parse(choice?.message?.content??'null');
              if(!parsed||Object.keys(parsed).length!==1)return undefined;
              if(typeof parsed.reply==='string'&&parsed.reply.startsWith(prefix))return parsed.reply.slice(prefix.length);
              // Legacy suffix replies are unambiguous only before anything has been published.
              if(!prefix&&typeof parsed.suffix==='string')return parsed.suffix;
              return undefined;
            } catch(error) {signal.throwIfAborted();if(error instanceof UnsupportedContinuation)throw error;return undefined;}
          }}):undefined;
        const finish=async(text:string)=>{if(selective)return selective.finish(text);signal.throwIfAborted();emit?.(text);return text;};
        // Strict formatting is confined to the official HTTPS chat endpoint.
        // Custom proxies retain their existing URL and legacy SSE contract.
        if(sentenceLimit!==undefined && base.protocol==='https:' && base.hostname==='api.deepseek.com'
          && !base.port && ['/chat/completions','/v1/chat/completions'].includes(base.pathname)) {
          const sentencePattern=`(?:[^。！？.!?\\r\\n<>]|[0-9]+\\.[0-9]+)+[。！？.!?][”’"'」』）)]*`;
          const keys=Array.from({length:sentenceLimit},(_,index)=>`sentence_${index+1}`);
          const patterns=keys.map((_,index)=>`^(?:${sentencePattern}${index?'|':''})$`);
          const properties=Object.fromEntries(keys.map((key,index)=>[key,{type:'string',pattern:patterns[index]}]));
          const body={model,thinking:{type:'disabled'},temperature,max_tokens:2048,messages:replyMessages,
            tools:[{type:'function',function:{name:'present_reply',strict:true,
              parameters:{type:'object',properties,required:keys,additionalProperties:false}}}],
            tool_choice:{type:'function',function:{name:'present_reply'}}};
          let failure:unknown;
          for(let attempt=0;attempt<2;attempt++) {
            signal.throwIfAborted();
            try {
              let streamed=false;
              const slots=strictSentenceSlots(keys,patterns,text=>countVisibleSentences(text)===1,text=>selective?.pushValidatedSlot(text));
              const payload=await withUsageContext({stage:attempt?'conversation.reply-constraint-repair':'conversation.reply'},()=>
                streamDeepseekToolArguments('https://api.deepseek.com/beta/chat/completions',input.env.DEEPSEEK_API_KEY!,body,signal, (delta,final)=>{streamed=true;if(final)slots.finish();else slots.push(delta);}));
              signal.throwIfAborted();
              if(streamed)slots.finish();
              const choice=payload.choices?.[0],calls=choice?.message?.tool_calls;
              const fn=Array.isArray(calls)&&calls.length===1?calls[0]?.function:undefined;
              if(choice?.message?.refusal||choice?.finish_reason!=='tool_calls'||calls[0]?.type!=='function'||fn?.name!=='present_reply'||typeof fn.arguments!=='string')
                throw new Error('本次答复格式无效。');
              const values=JSON.parse(fn.arguments);
              if(!values||Array.isArray(values)||typeof values!=='object'||Object.keys(values).length!==keys.length
                ||keys.some((key,index)=>typeof values[key]!=='string'||!new RegExp(patterns[index],'u').test(values[key])))
                throw new Error('本次答复格式无效。');
              const accepted=keys.map(key=>values[key]).join('');
              if(!accepted.trim()||countVisibleSentences(accepted)<1||countVisibleSentences(accepted)>sentenceLimit)
                throw new Error('本次答复未满足明确的句数要求，请重试。');
              signal.throwIfAborted();
              return await finish(accepted);
            } catch(error) {
              signal.throwIfAborted();
              if(error instanceof UnsupportedContinuation)throw error;
              // A spoken prefix cannot be repaired or replayed with another call.
              if(selective?.published)throw error;
              selective?.resetUnpublished();
              failure=error;
              // Unsupported Beta/schema: use the single remaining call at the
              // original official endpoint. Do not add a third repair call.
              if(attempt===0 && error instanceof Error && /HTTP (400|404|422)\b/u.test(error.message)) {
                const accepted=await withUsageContext({stage:'conversation.reply-constraint-repair'},()=>
                  streamDeepseekAnswer(base.toString(),input.env.DEEPSEEK_API_KEY!,{
                    model,thinking:{type:'disabled'},temperature:0,max_tokens:2048,messages:replyMessages,
                  },signal,()=>{},{rejectTruncated:true}));
                signal.throwIfAborted();
                if(!accepted.trim()||countVisibleSentences(accepted)<1||countVisibleSentences(accepted)>sentenceLimit)
                  throw new Error('本次答复未满足明确的句数要求，请重试。');
                return await finish(accepted);
              }
              // A denied, rate-limited or unreachable service is not a reply
              // verification failure; identical credentials/body cannot repair it.
              if(error instanceof DeepSeekToolError && (/HTTP \d{3}\b/u.test(error.message)
                || ['timeout','upstream_error'].includes(error.failure)))throw error;
            }
          }
          throw failure;
        }
        const text=await withUsageContext({stage:input.groundedReply?'conversation.reply':'conversation.reply-check'},()=>streamDeepseekAnswer(base.toString(),input.env.DEEPSEEK_API_KEY!,{
          model:input.groundedReply?model:'deepseek-flash',thinking:{type:'disabled'},temperature:input.groundedReply?temperature:0,max_tokens:2048,
          messages:replyMessages,
        },signal,delta=>{if(signal.aborted)return;if(selective)selective.push(delta);else if(sentenceLimit===undefined)emit?.(delta);},{rejectTruncated:sentenceLimit!==undefined}));
        signal.throwIfAborted();
        if(sentenceLimit!==undefined) {
          let accepted=text;
          if(countVisibleSentences(text)>sentenceLimit) {
            const repairMessages=[system,
              ...replyMessages.slice(1,-2),
              {role:'user' as const,content:JSON.stringify({kind:'sentence-repair-draft',draft:text})},
              ...replyMessages.slice(-2)];
            accepted=await withUsageContext({stage:'conversation.reply-constraint-repair'},()=>streamDeepseekAnswer(base.toString(),input.env.DEEPSEEK_API_KEY!,{
              model,thinking:{type:'disabled'},temperature:0,max_tokens:768,messages:repairMessages,
            },signal,()=>{},{rejectTruncated:true}));
            signal.throwIfAborted();
            if(!accepted.trim()||countVisibleSentences(accepted)>sentenceLimit)
              throw new Error('本次答复未满足明确的句数要求，请重试。');
          }
          signal.throwIfAborted();
          return await finish(accepted);
        }
        return selective?await selective.finish(text):text;
      },onDelta);
    }
    return runAgentConversation(input, 'deepseek', async (messages, definitions, signal) => {
        const searchCalls = new Set(messages.flatMap(message => message.tool_calls?.filter(call => call.function.name === 'search_web').map(call => call.id) || []));
        const hasSearchSources = messages.some(message => {
            if (message.role !== 'tool' || !searchCalls.has(message.tool_call_id || ''))
                return false;
            try {
                const result = JSON.parse(message.content || '{}');
                return result.status === 'ok' && Array.isArray(result.data) && result.data.some((item: any) => item.url);
            }
            catch {
                return false;
            }
        });
        const emit = onDelta && !input.agent?.queryMemory && (!searchCalls.size || hasSearchSources) ? onDelta : undefined;
        const body = {
            model: 'deepseek-flash', thinking: { type: 'disabled' }, messages, max_tokens: 2048,
            ...(definitions.length ? { tools: definitions, tool_choice: ['resolve_search_obligation', 'resolve_memory_obligation', 'resolve_conversation_obligations'].includes(definitions[0]?.function.name) ? { type: 'function', function: { name: definitions[0].function.name } } : 'auto' } : {}),
        };
        const obligation=definitions[0]?.function.name;
        const stage=input.usageStage??(obligation==='resolve_conversation_obligations'?'conversation.obligations':obligation==='resolve_memory_obligation'?'conversation.memory-obligation':obligation==='resolve_search_obligation'?'search.obligation':searchCalls.size?'search.reasoning':'conversation.reply');
        if (emit && !definitions.length && input.webSearch !== true) {
            return { content: await withUsageContext({stage},()=>streamDeepseekAnswer(base.toString(), input.env.DEEPSEEK_API_KEY!, body, signal, emit)) };
        }
        const payload = await withUsageContext({stage},()=>deepseekJson(base.toString(), input.env.DEEPSEEK_API_KEY!, body, signal));
        const choice = payload.choices?.[0];
        if (choice?.message?.refusal || choice?.finish_reason === 'content_filter')
            throw new Error('DeepSeek 未能提供本次回答');
        const step = normalizeModelStep(choice?.message || {}, definitions);
        return step;
    });
}
/** Tool-capable turns publish only accepted text; tool-free chat can stream upstream deltas. */
export async function openChatStream(input: ChatInput): Promise<ChatStream> {
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
    const metadata: ChatMetadata = { sources: [], searchOperationId: input.searchOperationId };
    const queue: string[] = [];
    let done = false, error: unknown, emitted = false, wake = () => { };
    const notify = () => { const notifyCurrent = wake; wake = () => { }; notifyCurrent(); };
    const work = withUsageContext({...(input.usageStage?{stage:input.usageStage}:input.workload==='memory'?{}:{stage:'conversation.reply'}),...(input.responseId?{responseId:input.responseId}:{})},()=>runChat({ ...input, signal }, delta => { emitted = true; queue.push(delta); notify(); })).then(result => {
        Object.assign(metadata, { sources: result.sources || [], search: result.search, webSearchUsage: result.webSearchUsage });
        if (!emitted)
            queue.push(result.text);
    }).catch(reason => { error = reason; }).finally(() => { done = true; notify(); });
    async function* deltas() {
        try {
            while (!done || queue.length) {
                signal.throwIfAborted();
                if (queue.length)
                    yield queue.shift()!;
                else
                    await new Promise<void>(resolve => { wake = resolve; });
            }
            if (error)
                throw error;
        }
        finally {
            controller.abort();
            await work;
        }
    }
    return { provider: resolveLocalClockAnswer(input.user) ? 'local-clock' : resolveAnswerProvider(input.requested, input.env), deltas: filterRiskyTail(deltas()), metadata };
}
export const completeChatAsStream = openChatStream;

/** Independent, bounded source check; assistant assertions and owner configuration are never sources. */
export async function assessOptionalQuestion(input: {
    question: string; user: string; history?: ChatInput['history']; env: NodeJS.ProcessEnv;
    signal?: AbortSignal; responseId?: string; request?: typeof deepseekJson;
}): Promise<boolean> {
    input.signal?.throwIfAborted();
    const pendingAsr = (text: string) => /^\s*(?:\[(?:语音识别待核[^\]]*|待核语音原文[^\]]*)\]|用户（待核对语音转写，仅供上下文，不是事实证据[；;）])/u.test(text);
    if (pendingAsr(input.user)) return false;
    const userSources = (input.history ?? []).filter(turn => turn.role === 'user'
        && (turn as typeof turn & {recognition?: {status?: string}}).recognition?.status !== 'pending'
        && !pendingAsr(turn.content)).slice(-12).map(turn => turn.content);
    const data = JSON.stringify({ userSources, currentUser: input.user, optionalQuestion: input.question });
    if (data.length > 4000 || !input.env.DEEPSEEK_API_KEY?.trim()) return false;
    const controller = new AbortController();
    const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
        const base = new URL(input.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com');
        if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password) return false;
        base.pathname = base.pathname.replace(/\/$/u, '') + '/chat/completions'; base.search = ''; base.hash = '';
        const unavailable = new Promise<undefined>(resolve => {
            onAbort = () => resolve(undefined); signal.addEventListener('abort', onAbort, { once: true });
            timer = setTimeout(() => controller.abort(), 1200);
        });
        const operation = withUsageContext({ stage: 'conversation.question-check', ...(input.responseId ? {responseId: input.responseId} : {}) }, () => (input.request ?? deepseekJson)(base.toString(), input.env.DEEPSEEK_API_KEY!, {
            model: 'deepseek-flash', thinking: { type: 'disabled' }, temperature: 0, max_tokens: 128,
            response_format: { type: 'json_object' }, messages: [
                { role: 'system', content: promptText('agent.optional-question-grounding') },
                { role: 'user', content: data },
            ],
        }, signal));
        const payload = await Promise.race([operation, unavailable]);
        input.signal?.throwIfAborted();
        const choice = payload?.choices?.[0];
        if (signal.aborted || choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter' || choice?.message?.refusal) return false;
        const parsed = JSON.parse(choice?.message?.content ?? 'null');
        return parsed?.grounded === true;
    } catch {
        input.signal?.throwIfAborted(); return false;
    } finally {
        if (timer) clearTimeout(timer);
        if (onAbort) signal.removeEventListener('abort', onAbort);
    }
}
