import { describe, expect, it } from 'vitest';
import { propositionMetadata, sameMemoryProposition } from '../server/memory/proposition.js';
import { deriveRecord } from '../server/memory/evidence.js';

const item = (memory: string, metadata: Record<string,unknown> = {}) => ({memory,metadata});
describe('conservative shared proposition comparison', () => {
  it.each([
    ['用户的大学是海岬大学。','用户自述其大学为海岬大学。'],
    ['用户就读于海岬大学。','用户在海岬大学就读。'],
    ['## 原标题\n用户喜欢陶艺。','## 另一标题\n用户喜欢陶艺。'],
    ['用户自述喜欢陶艺。','用户喜欢陶艺。'],
  ])('recognizes the bounded paraphrase %s', (a,b) => {
    expect(sameMemoryProposition(item(a),item(b))).toBe(true);
    expect(sameMemoryProposition(item(b),item(a))).toBe(true);
  });
  it.each([
    ['用户的大学是海岬大学。','用户的大学是青原大学。'],
    ['用户的大学是海岬大学。','用户的大学不是海岬大学。'],
    ['用户在海岬大学就读。','用户计划在海岬大学就读。'],
    ['用户在海岬大学就读。','用户以前在海岬大学就读。'],
    ['用户的大学是海岬大学。','用户的大学是海岬大学，喜欢陶艺。'],
    ['用户喜欢陶艺。','用户的大学是海岬大学。'],
    ['用户今年20岁。','用户今年21岁。'],
    ['用户的宠物叫团团。','用户的宠物叫圆圆。'],
    ['用户今天完成练习。','用户昨天完成练习。'],
    ['温度为-20度。','温度为20度。'],
    ['用户读完第三章。','用户准备读第三章。'],
    ['用户喜欢not able这个词。','用户喜欢notable这个词。'],
    ['用户说服朋友。','用户服朋友。'],
  ])('does not erase distinct meaning: %s / %s', (a,b) => {
    const metadata = {sources:[{turnId:'same',quote:'我的大学是海岬大学，我喜欢陶艺。'}]};
    expect(sameMemoryProposition(item(a,metadata),item(b,metadata))).toBe(false);
  });
  it.each([
    ['subject','user','other'],['world','real','fictional'],['world','real','hypothetical'],
    ['world','real','quoted'],['progress','in_progress','completed'],
    ['commitmentState','planned','completed'],['eventId','event-a','event-b'],
    ['validFrom','2026-10-01','2026-10-02'],['validTo','2026-10-01','2026-10-02'],
    ['lifecycle','session','durable'],['sessionId','session-a','session-b'],
    ['status','current','historical'],['historical',true,false],
  ])('respects %s boundaries', (field,a,b) => {
    expect(sameMemoryProposition(item('用户喜欢陶艺。',{[field]:a}),item('用户喜欢陶艺。',{[field]:b}))).toBe(false);
  });
  it('allows a reliable proposition to cover an old candidate without changing its claim', () => {
    expect(sameMemoryProposition(item('用户的大学是海岬大学。',{status:'current',evidenceStatus:'direct'}),
      item('用户自述其大学为海岬大学。',{status:'candidate',evidenceStatus:'legacy'}))).toBe(true);
  });
  it('cannot equate blank text or unrelated claims using a shared source identifier', () => {
    expect(sameMemoryProposition(item(''),item(''))).toBe(false);
    expect(sameMemoryProposition(item('用户喜欢陶艺。',{turnId:'shared'}),item('用户喜欢编程。',{turnId:'shared'}))).toBe(false);
  });

  const acquired = (id:string,at:string,extra:Record<string,unknown>={}) => deriveRecord(id,
    id==='first'?'用户的大学是海岬大学。':'用户自述其大学为海岬大学。','fact',{
      category:'stable_fact',lifecycle:'durable',sessionId:id,
      sources:[{turnId:id,sessionId:id,role:'user',quote:'我的大学是海岬大学。',original:'我的大学是海岬大学。',sourceVersion:1,at}],...extra,
    });
  it('ignores only proven acquisition defaults on actual derived durable records', () => {
    const first = acquired('first','2026-10-01T00:00:00Z');
    const second = acquired('second','2026-10-02T00:00:00Z');
    expect(first.validFrom).not.toBe(second.validFrom);
    expect(first.eventId).not.toBe(second.eventId);
    expect(sameMemoryProposition(item(first.memory,{...first.metadata,...first}),item(second.memory,{...second.metadata,...second}))).toBe(true);
    expect(sameMemoryProposition(item(first.memory,{...first.metadata,...first}),item(second.memory,second.metadata))).toBe(true);
  });
  it('does not guess away time/event semantics from bare metadata or mutate its input', () => {
    const at='2026-10-01T00:00:00Z';
    const metadata={category:'stable_fact',lifecycle:'durable',sessionId:'first',eventId:'first',validFrom:at,
      sources:[{at,sessionId:'first'}]};
    const before=structuredClone(metadata);
    const projected=propositionMetadata(metadata);
    expect(projected).toMatchObject({validFrom:at,eventId:'first'});
    expect(metadata).toEqual(before);
    expect(propositionMetadata(projected)).toEqual(projected);
  });
  it('automatic timeless acquisition timestamps match SQL seconds and ISO milliseconds without erasing explicit validity',()=>{
    const at='2026-10-01 00:00:00';
    const first=acquired('first',at,{source:'conversation',validFrom:'2026-10-01T00:00:00.446Z'});
    const second=acquired('second','2026-10-02 00:00:00',{source:'conversation'});
    expect(sameMemoryProposition(item(first.memory,first),item(second.memory,second))).toBe(true);
    const manual=acquired('first',at,{source:'manual',validFrom:'2026-10-01T00:00:00.446Z'});
    expect(propositionMetadata(manual).validFrom).toBe('2026-10-01T00:00:00.446Z');
    const timed={...first,memory:'用户从十月开始喜欢陶艺。'};
    expect(propositionMetadata(timed).validFrom).toBe('2026-10-01T00:00:00.446Z');
  });
  it.each([
    {validFrom:'2026-10-01T00:00:00Z'},
    {validTo:'2026-11-01T00:00:00Z'},
    {eventId:'first'},
    {category:'plan',commitmentState:'planned',progress:'unknown'},
    {lifecycle:'session'},
  ])('retains explicit semantics and session/plan boundaries: %j', extra => {
    const first = acquired('first','2026-10-01T00:00:00Z',extra);
    const second = acquired('second','2026-10-02T00:00:00Z');
    expect(sameMemoryProposition(item(first.memory,{...first.metadata,...first}),item(second.memory,{...second.metadata,...second}))).toBe(false);
  });
});
