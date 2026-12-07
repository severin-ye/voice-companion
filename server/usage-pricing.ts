/** Price snapshots are estimates, never supplier billing receipts. */
export type UsageUnits = Partial<Record<'inputTokens' | 'outputTokens' | 'totalTokens' | 'cacheHitTokens' | 'cacheMissTokens' | 'reasoningTokens' | 'inputAudioMs' | 'outputAudioMs' | 'inputCharacters' | 'outputBytes' | 'requests' | 'billableRequests', number>>;
export const PRICE_CATALOG = { priceVersion: 'deepseek-2026-10-28-v1', verifiedAt: '2026-10-28', quoteSource: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/', currency: 'CNY', model: 'deepseek-flash', resolvedModel: 'DeepSeek-V4.1-Flash-1017', perMillion: { offpeak: { cacheHit: .02, cacheMiss: 1, output: 4 }, peak: { cacheHit: .04, cacheMiss: 2, output: 8 } }, holidayPolicy: 'Weekday peak hours use offpeak-to-peak range because statutory holiday calendar is unverified; weekends and other hours use offpeak.', reasoningPolicy: 'reasoningTokens are included in outputTokens and are not charged twice' } as const;
export const OTHER_PRICE_REFERENCES={doubaoTts:{source:'https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh',verifiedAt:'2026-10-28',model:'seed-tts-2.0',cnyPer10000Characters:3,basis:'Public on-demand price; packages and discounts differ from invoices'},cosyvoice:{source:'https://help.aliyun.com/zh/model-studio/model-pricing',verifiedAt:'2026-10-28',model:'cosyvoice-v3-flash',beijingCnyPer10000Characters:1},breeze:{source:'https://breezeblue.ai/pricing',verifiedAt:'2026-10-28',usdPerMillionWeightedCharacters:30,cjkWeight:2,basis:'Plan, credit rounding and FX unverified; no CNY estimate'},asr:{source:'https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh',verifiedAt:'2026-10-28',model2CnyPerHour:1,basis:'Resource ID alone does not establish billed model/version or package'}} as const;
export type PriceSnapshot = {
    currency: 'CNY';
    estimated: number | null;
    min: number | null;
    max: number | null;
    reason: string;
    priceVersion: string;
    verifiedAt: string;
    quoteSource: string;
    rates?: typeof PRICE_CATALOG.perMillion;
    basis?: string;
};
export function estimateUsagePrice(call: {
    provider: string;
    service: string;
    model?: string;
    endpointHost?: string;
    startedAt: string;
    status?: string;
    inputChars?: number;
    httpStatus?: number;
}, usage: UsageUnits = {}): PriceSnapshot {
    const base: PriceSnapshot = { currency: 'CNY', estimated: null, min: null, max: null, reason: 'unverified-service-price', priceVersion: PRICE_CATALOG.priceVersion, verifiedAt: PRICE_CATALOG.verifiedAt, quoteSource: PRICE_CATALOG.quoteSource };
    const afterVerification=Date.parse(call.startedAt)>=Date.parse('2026-10-28T00:00:00+08:00');
    if(afterVerification&&call.provider==='deepseek'&&['search','fetch'].includes(call.service)&&call.endpointHost==='api.deepseek.com'){
      const billed=usage.billableRequests??(call.httpStatus!==undefined&&call.httpStatus>=400?0:undefined);
      if(billed!==undefined&&Number.isFinite(billed)&&billed>=0){const amount=billed*.005;return{...base,estimated:amount,min:amount,max:amount,priceVersion:'deepseek-direct-tools-2026-10-28-v1',quoteSource:'https://api-docs.deepseek.com/zh-cn/guides/search/',reason:'estimated-successful-direct-tool-requests',basis:'Direct Search/Fetch API list price: HTTP 200 with nonempty search results or fetch body; excludes model tokens; account discounts not imported'};}
    }

    if(afterVerification&&call.service==='tts'&&call.status==='success'){
      const chars=usage.inputCharacters??call.inputChars;
      const rate=call.provider==='doubao'&&call.model==='seed-tts-2.0'&&call.endpointHost==='openspeech.bytedance.com'?3:call.provider==='cosyvoice'&&call.model==='cosyvoice-v3-flash'&&call.endpointHost==='dashscope.aliyuncs.com'?1:undefined;
      if(rate!==undefined&&chars!==undefined&&Number.isFinite(chars)&&chars>=0){const amount=chars*rate/10000;return{...base,estimated:amount,min:amount,max:amount,priceVersion:call.provider+'-tts-2026-10-28-v1',quoteSource:call.provider==='doubao'?OTHER_PRICE_REFERENCES.doubaoTts.source:OTHER_PRICE_REFERENCES.cosyvoice.source,reason:usage.inputCharacters!==undefined?'estimated-public-list-price':'estimated-local-submitted-characters',basis:'Public on-demand estimate; provider character counting, packages, free quotas and discounts may differ from invoice'};}
    }
    if (call.provider !== 'deepseek' || !['chat', 'llm', 'completion', 'chat.completions'].includes(call.service))
        return base;
    if (call.endpointHost !== 'api.deepseek.com')
        return { ...base, reason: 'unverified-endpoint' };
    if (call.model !== 'deepseek-flash')
        return { ...base, reason: 'unverified-model' };
    const started = new Date(call.startedAt);
    if (!Number.isFinite(started.valueOf()) || started.valueOf() < Date.parse('2026-10-28T00:00:00+08:00'))
        return { ...base, reason: 'before-price-verification' };
    const input = usage.inputTokens, output = usage.outputTokens;
    if (input === undefined || output === undefined)
        return { ...base, reason: 'missing-token-usage' };
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0)
        return { ...base, reason: 'invalid-token-usage' };
    const bj = new Date(started.valueOf() + 8 * 3600000), day = bj.getUTCDay(), hour = bj.getUTCHours();
    const possiblePeak = day !== 0 && day !== 6 && ((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18));
    let hit = usage.cacheHitTokens, miss = usage.cacheMissTokens;
    if (hit !== undefined && miss === undefined)
        miss = input - hit;
    if (miss !== undefined && hit === undefined)
        hit = input - miss;
    if ((hit !== undefined && (!Number.isFinite(hit) || hit < 0)) || (miss !== undefined && (!Number.isFinite(miss) || miss < 0)) || (hit !== undefined && miss !== undefined && hit + miss !== input))
        return { ...base, reason: 'inconsistent-cache-usage' };
    const splitKnown = hit !== undefined && miss !== undefined;
    const low = splitKnown ? hit! * .02 + miss! * 1 : input * .02;
    const high = splitKnown ? hit! * (possiblePeak ? .04 : .02) + miss! * (possiblePeak ? 2 : 1) : input * (possiblePeak ? 2 : 1);
    const min = (low + output * 4) / 1e6, max = (high + output * (possiblePeak ? 8 : 4)) / 1e6;
    return { ...base, min, max, estimated: min === max ? min : null, reason: possiblePeak ? 'holiday-peak-uncertainty' : splitKnown ? 'estimated-from-verified-price' : 'cache-split-unknown', rates: PRICE_CATALOG.perMillion };
}
