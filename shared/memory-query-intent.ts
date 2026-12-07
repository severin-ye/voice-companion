// Resolve who a profile question is about before any model-generated search rewrite.
// These are query intents, never evidence of the requested fact or its answer.
const profile = '(?:家乡|故乡|老家|籍贯|祖籍|出身(?:地|设定)?|身世|背景|家庭|父母|父亲|母亲|出生(?:地)?|生日|年龄|几岁|多大|姓名|名字)';
const assistant = '(?:你(?:自己|本人)?|苏墨儿|墨儿|莫儿)';
const user = '(?:我(?:自己|本人)?|用户)';
const profileOf = (who: string, text: string) => new RegExp(`${who}的?${profile}|${who}(?:是|来自|从)(?:哪[里儿]|何处)|${who}(?:今年|现在|目前)?(?:多大|几岁|多少岁)`, 'u').test(text);
const itemNoun = /衣服|衣裳|睡衣|睡裙|裙子|外套|衬衫|围巾|帽子|鞋子|手套|项链|手链|戒指|雨伞|背包|杯子|茶杯|钢笔|书|玩偶|礼物|乐器|东西|物品/u;
export function namesConcreteBelonging(text: string): boolean {
  return itemNoun.test(text);
}
/** A question about this role's concrete possessions needs private provenance,
 * even when phrased as a present action. It is not evidence that action occurred. */
export function isAssistantBelongingQuestion(text: string): boolean {
  if (/(?:假设|假如|要是|如果|虚构一个|编一个|设想|假装你|翻译|译成|改写|润色|仿写|逐字|语法|句法)/u.test(text)) return false;
  if (/(?:推荐|建议|攻略|教程|哪种好|怎么挑|怎么买)/u.test(text)) return false;
  return new RegExp(`(?:你(?:的|有|戴|穿|拿|用|带|收)|我(?:给|送给|为)你).{0,24}(?:${itemNoun.source})`, 'u').test(text)
    && /(?:[？?]|吗|哪|什么|多少|还在|记得|记不记得)/u.test(text);
}
export function isAssistantProfileQuestion(text: string): boolean {
  const request=text.replace(/(?:假设|假如|要是|如果)我(?:忘了|忘记了|不记得了)[，,]?/gu,'');
  if(/(?:假设|假如|要是|如果|虚构一个|编一个|设想|假装你|翻译|译成|改写|润色|仿写|逐字|语法|句法)/u.test(request)) return false;
  return profileOf(assistant,request) || isAssistantBelongingQuestion(request);
}
export function isUserProfileQuestion(text: string): boolean {
  return profileOf(user,text)||/(?:我自己|我本人|我的(?:现实|计划|经历|学校|大学|母校))/u.test(text);
}
export function resolveProfileMemoryQuery(request: string, proposed: string): string {
  return isAssistantProfileQuestion(request) ? request.slice(0,500) : proposed;
}

/** Native place and origin are related only for role backstory, never equate birthplace with a user's hometown. */
export function hometownQuery(text: string): boolean {
  return /(?:家乡|故乡|老家|籍贯|祖籍|哪[里儿]人|来自哪[里儿])/u.test(text);
}
export function hometownProfileMatch(query: string, content: string, world?: string): boolean {
  if(!hometownQuery(query)) return false;
  if(/祖籍/u.test(query)) return /祖籍/u.test(content);
  if(/籍贯/u.test(query)) return /籍贯/u.test(content);
  // Require an explicit origin claim, not a passing mention of somebody else's village or birthplace.
  const origin = world==='fictional' ? /(?:家乡|故乡|老家|出身地|出身设定|出身的?设定)/u : /(?:家乡|故乡|老家)/u;
  return origin.test(content);
}
