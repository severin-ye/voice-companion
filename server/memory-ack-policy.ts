import { promptText } from "../shared/prompt-runtime.js";
import {completeChat,type ChatInput,type ChatResult} from "./chat.js";
/** A separate semantic decision handles negation, quotation and conditional scope. */
export async function assessMemoryAcknowledgement(reply:string,env:NodeJS.ProcessEnv,complete:(input:ChatInput)=>Promise<ChatResult>=completeChat):Promise<boolean>{
 const result=await complete({usageStage:'conversation.memory-claim-check',requested:"deepseek",webSearch:false,env,signal:AbortSignal.timeout(4000),system:[
  promptText("memory.memory_ack_policy.01"),
  promptText("memory.memory_ack_policy.02"),
  promptText("memory.memory_ack_policy.03"),
  promptText("memory.memory_ack_policy.04"),
 ].join("\n"),user:JSON.stringify({assistantReply:reply})});
 const raw=result.text.match(/\{[\s\S]*\}/u)?.[0];
 if(!raw)throw new Error("记忆完成断言审核不可用");
 const parsed=JSON.parse(raw) as {completedMemoryClaim?:unknown};
 if(typeof parsed.completedMemoryClaim!=="boolean")throw new Error("记忆完成断言审核无效");
 return parsed.completedMemoryClaim;
}
