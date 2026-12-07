import { PROMPT_DEFINITIONS } from "../../shared/prompt-catalog.js";
import { promptText } from "../../shared/prompt-runtime.js";
/** Only prompts that can affect memory extraction, evidence, grouping or write permission. */
export function memoryPolicyTexts(texts:Record<string,string>):Record<string,string>{
 return Object.fromEntries(Object.entries(texts).filter(([id])=>id.startsWith('memory.')).sort(([a],[b])=>a.localeCompare(b)));
}

export function currentMemoryPolicyTexts():Record<string,string>{
 return memoryPolicyTexts(Object.fromEntries(PROMPT_DEFINITIONS.map(d=>[d.id,promptText(d.id)])));
}
