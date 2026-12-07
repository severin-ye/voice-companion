import { expect, it, vi } from "vitest";
import { streamVoiceReply } from "../server/voice/reply-stream.js";
async function* chunks(parts: string[]) { yield* parts; }
it('uses the supplied receipt instead of an old remembered-content claim in both text and speech',async()=>{
 const feedback='原话已保留，记忆仍在处理，尚未确认保存结果；不用重复说，可以继续聊天。';
 const spoken:string[]=[];
 const result=await streamVoiceReply({deltas:chunks([... '记着呢。这句一直在我记着的那些话里：你说向东，我答向东。']),memoryFeedback:feedback,
 synthesize:async text=>{spoken.push(text);return Buffer.from('a');},onAudio:()=>{}});
 expect(result.text).not.toContain('记着');expect(result.text).not.toContain('我答向东');
 expect(spoken.join('')).not.toContain('我答向东');expect(result.text).toContain('尚未确认保存结果');
});
it.each(["我已经记住你的偏好了。", "我已把这件事存进长期记忆。", "已经保存好了。"])("blocks an unconfirmed completion promise before display and TTS: %s", async text => {
  const spoken: string[] = []; const displayed: string[] = [];
  const confirm = vi.fn(async () => ({ status: "failed", written: 0, existing: 0, rejected: 0, failed: 1, cardIds: [], reasons: ["offline"] }));
  const result = await streamVoiceReply({ deltas: chunks([...text]), confirmMemoryAcknowledgement: confirm,
    synthesize: async (text: string) => { spoken.push(text); return Buffer.from("a"); }, onAudio: () => {},
    onTextDelta: (_delta: string, text: string) => { displayed.push(text); },
  } as any);
  expect(confirm).toHaveBeenCalledOnce();
  expect(result.text).not.toContain("已经记住"); expect(result.text).not.toContain("已把这件事存进");
  expect(spoken.join("")).toMatch(/没能记下|还不能确认记下/u); expect(displayed.join("")).not.toContain(text);
});
it("does not wait for memory on ordinary understanding, quotes, conditions or negation", async () => {
 const confirm = vi.fn(async () => { throw Error("must not call"); });
 const text = "明白了。你说‘我已经记住了’。如果我记下了，会告诉你。我还没有保存。";
 const result = await streamVoiceReply({ deltas: chunks([...text]), confirmMemoryAcknowledgement: confirm, synthesize: async () => Buffer.from("a"), onAudio: () => {} } as any);
 expect(result.text).toBe(text); expect(confirm).not.toHaveBeenCalled();
});
it("does not publish any completion bytes while a receipt is pending, but streams ordinary text", async () => {
 let release!: (value: any) => void;
 const waiting = new Promise<any>(resolve => {release = resolve;});
 const display: string[] = []; const spoken: string[] = [];
 const work = streamVoiceReply({deltas:chunks(["你好。", "用户，", "我已经", "记下了。"]), confirmMemoryAcknowledgement:() => waiting,
 synthesize:async text => {spoken.push(text);return Buffer.from("a");},onAudio:()=>{},onTextDelta:(_,text)=>{display.push(text);}});
 await vi.waitFor(()=>expect(display).toEqual(["你好。"]));
 expect(spoken.join("")).not.toContain("记下");
 release({status:"existing",written:0,existing:1,rejected:0,failed:0,cardIds:[],reasons:[]});
 expect((await work).text).toBe("你好。用户，我记着这件事。");
 expect(spoken.join("")).toContain("我记着这件事");
});
it.each(["我记住了。", "我已经保存到长期记忆里了。", "我已经把这个偏好记下了。", "我已为用户记好了。"])("fails closed on a thrown persistence error: %s", async text=>{
 const result = await streamVoiceReply({deltas:chunks([...text]),confirmMemoryAcknowledgement:async()=>{throw Error("disk full");},synthesize:async()=>Buffer.from("a"),onAudio:()=>{}});
 expect(result.text).toMatch(/没能记下|还不能确认记下/u);
});
it("preserves structured action and voice segments when replacing only a spoken memory claim", async()=>{
 const result = await streamVoiceReply({deltas:chunks(["<action>靠近用户</action><voice>轻声</voice>我已经记住了。"]),confirmMemoryAcknowledgement:async()=>({status:"failed",written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:[]}),synthesize:async()=>Buffer.from("a"),onAudio:()=>{}});
 expect(result.contentSegments).toEqual([{kind:"action",text:"靠近用户"},{kind:"voice",text:"轻声"},{kind:"speech",text:"这件事，我这次没能记下。"}]);
});
it("does not treat a voice direction as a persisted memory promise", async()=>{
 const confirm = vi.fn(async()=>{throw Error("unexpected");});
 await streamVoiceReply({deltas:chunks([..."<voice>像我已经记住了一样轻声说</voice>明白了。"]),confirmMemoryAcknowledgement:confirm,synthesize:async()=>Buffer.from("a"),onAudio:()=>{}});
 expect(confirm).not.toHaveBeenCalled();
});
it.each(["上次我已经记住了。", "我以前就记下了。", "当时我已经保存好了。"])("leaves historical statements outside the current-write gate: %s", async text=>{
 const confirm=vi.fn(async()=>{throw Error("unexpected current write");});
 const result=await streamVoiceReply({deltas:chunks([...text]),confirmMemoryAcknowledgement:confirm,synthesize:async()=>Buffer.from("a"),onAudio:()=>{}});
 expect(result.text).toBe(text);expect(confirm).not.toHaveBeenCalled();
});
it.each([{written:1,rejected:1},{written:1,failed:1},{existing:1,failed:1}])("reports mixed outcomes without a blanket completion promise: %j",async counts=>{
 const {memoryWriteReceipt}=await import("../shared/memory-write.js");const receipt=memoryWriteReceipt(counts);
 expect(["rejected","failed"]).toContain(receipt.status);
 const result=await streamVoiceReply({deltas:chunks(["我已经记住了。"]),confirmMemoryAcknowledgement:async()=>receipt,synthesize:async()=>Buffer.from("a"),onAudio:()=>{}});
 expect(result.text).not.toContain("已经记住");expect(result.text).toContain("没能记下");expect(result.text).toContain("1件事");expect(result.text).not.toMatch(/审核拒绝|保存失败/u);
});
it.each(["不要担心，我已经记下了。","我没有忘记，已经把这件事写入记忆。","如果还有补充请说，我已经保存好了。"])("does not let unrelated reassurance or conditions hide a positive completion: %s",async text=>{
 const result=await streamVoiceReply({deltas:chunks([...text]),confirmMemoryAcknowledgement:async()=>({status:"failed",written:0,existing:0,rejected:0,failed:1,cardIds:[],reasons:[]}),synthesize:async()=>Buffer.from("a"),onAudio:()=>{}});
 expect(result.text).toMatch(/没能记下|还不能确认记下/u);expect(result.text).not.toContain("已经记下");expect(result.text).not.toContain("已经保存");expect(result.text).not.toContain("已经把这件事写入");
});
it('does not downgrade an authoritative failed receipt to unknown or remove the current conversational correction',async()=>{
 const feedback='这次记忆保存未完成。原请求已保留。';
 const result=await streamVoiceReply({deltas:chunks(['本轮按绿色理解，至于长期保存是否成功尚未确认。']),memoryFeedback:feedback,
  synthesize:async()=>Buffer.from('a'),onAudio:()=>{}});
 expect(result.text).toContain('本轮按绿色理解');expect(result.text).toContain(feedback);
 expect(result.text).not.toContain('尚未确认');expect(result.text.split(feedback)).toHaveLength(2);
});
it('keeps hypothetical future uncertainty separate from the current receipt',async()=>{
 const text='如果以后保存结果无法确认，就不要声称成功。';
 const result=await streamVoiceReply({deltas:chunks([text]),memoryFeedback:'这条已有记录。',synthesize:async()=>Buffer.from('a'),onAudio:()=>{}});
 expect(result.text).toContain(text);
});
