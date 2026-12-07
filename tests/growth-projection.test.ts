import { describe, expect, it } from 'vitest';
import { growthStageBounds, projectGrowth } from '../server/growth/projection.js';
import type { GrowthRecord } from '../server/growth/store.js';

const options = {now:'2026-11-30T00:00:00Z', startedAt:'2026-11-01T00:00:00Z', basePersonaVersion:'base'};
function record(n:number, extra:Partial<GrowthRecord> = {}, details:Record<string,unknown> = {}):GrowthRecord {
  return {id:`g${n}`, sequence:n, idempotencyKey:`k${n}`, kind:'direct', content:`我喜欢选择${n}`,
    sources:[{turnId:n,sessionId:'s',role:'assistant',content:'原话',version:'v1',rootId:`r${n}`,delivery:'text'}],
    roots:[`r${n}`], active:true, createdAt:'2026-11-20T00:00:00Z',
    assessment:{receipt:{basePersonaVersion:'base'},decision:{decision:'direct',relation:'direct',gateEligible:true,refusal:false,...details}},
    ...extra};
}
function correction(n:number, previous:GrowthRecord, extra:Partial<GrowthRecord> = {}) {
  return record(n,{supersedes:previous.id,...extra},{decision:'correction',relation:'reversal',independent:true,previousClaimId:previous.id});
}
function fullGates():GrowthRecord[] {
  const a=record(1,{active:false}), b=correction(2,a,{active:false}), c=correction(3,b);
  return [a,b,c,record(4,{}, {refusal:true}),record(5,{}, {refusal:true})].map(r=>({...r,sourcesValid:true}));
}

describe('deterministic growth projection',()=>{
  it('uses the upstream 30/7-day curve and does not jump experience gates',()=>{
    expect(growthStageBounds()).toEqual([8,16,26,30]);
    expect(growthStageBounds(7)).toEqual([2,4,6,7]);
    for(const [day,timeStage] of [[1,1],[8,1],[9,2],[16,2],[17,3],[26,3],[27,4],[30,4]]) {
      const now=new Date(Date.parse(options.startedAt)+(day-1)*86400000).toISOString();
      expect(projectGrowth([],{...options,now}).stage).toMatchObject({stage:1,timeStage,forced:[]});
    }
    const p=projectGrowth([],{...options,now:'2026-12-01T00:00:00Z'});
    expect(p.stage).toMatchObject({stage:4,forced:['claimed','refusals','corrections']});
    expect(p.stances).toEqual([]);
  });
  it('replays without modifying inputs, independently of input order',()=>{
    const data=fullGates(), before=structuredClone(data);
    const first=projectGrowth(data,options);
    expect(projectGrowth([...data].reverse(),options)).toEqual(first);
    expect(data).toEqual(before);
    expect(first.stage.gates).toEqual({claimed:true,refusals:true,corrections:true});
  });
  it('counts two independently evidenced changes A -> B -> C, keeping only C current',()=>{
    const p=projectGrowth(fullGates(),options);
    expect(p.stage.counts.corrections).toBe(2);
    expect(p.judgments.map(j=>j.id)).toContain('g3');
    expect(p.projectedIds).not.toContain('g1');
    expect(p.projectedIds).not.toContain('g2');
  });
  it('rejects missing, stale, orphaned, same-root and same-word correction evidence',()=>{
    const old=record(1,{active:false});
    const invalid=[correction(2,old),correction(3,record(8)),
      correction(4,old,{roots:old.roots}),correction(5,old,{content:old.content})];
    expect(projectGrowth([old,...invalid],options).stage.counts.corrections).toBe(0);
    const data=fullGates().map(r=>r.id==='g2'?{...r,sourcesValid:false}:r);
    expect(projectGrowth(data,options).stage.counts.corrections).toBe(0);
  });
  it('does not count repeated roots, technical/tentative/dream assessments, or wrong base',()=>{
    const repeated=[record(1,{}, {refusal:true}),record(2,{roots:['r1']},{refusal:true})];
    const excluded=record(3,{}, {decision:'excluded',refusal:true});
    const dream=record(4,{}, {gateEligible:false,refusal:true});
    const tentative=record(5,{}, {decision:'tentative',refusal:true});
    const wrongBase=record(6,{assessment:{receipt:{basePersonaVersion:'other'},decision:{decision:'direct',refusal:true,gateEligible:true}}});
    const p=projectGrowth([...repeated,excluded,dream,tentative,wrongBase],options);
    expect(p.stage.counts.refusals).toBe(1);
    for (const id of ['g3','g5','g6']) expect(p.projectedIds).not.toContain(id);
  });
  it('consolidates three independent mentions and fades only priority after 90 days',()=>{
    const same=[1,2,3].map(n=>record(n,{content:'我喜欢修琴'}));
    expect(projectGrowth(same,options).judgments[0]).toMatchObject({mentions:3,solid:true,faded:false});
    const faded=projectGrowth(same,{...options,now:'2027-02-19T00:00:01Z'});
    expect(faded.judgments[0]).toMatchObject({mentions:3,solid:false,faded:true});
    expect(faded.projectedIds).toHaveLength(3);
    const repeated=same.map(r=>({...r,roots:['r1']}));
    expect(projectGrowth(repeated,options).judgments[0]).toMatchObject({mentions:1,solid:false});
  });
  it('uses assessed independent support twice to consolidate, preserving context differences',()=>{
    const a=record(1,{content:'我喜欢修琴'});
    const support=[2,3].map(n=>record(n,{content:'我喜欢修琴'}, {decision:'independent_support',independent:true,previousClaimId:'g1'}));
    const separate=record(4,{content:a.content},{relation:'context_difference'});
    const p=projectGrowth([a,...support,separate],options);
    expect(p.judgments).toHaveLength(2);
    expect(p.judgments.find(j=>j.id==='g3')).toMatchObject({verified:2,solid:true});
  });
  it('does not merge opposite polarity or change the scope of a stance',()=>{
    const rows=[...fullGates(),...['我喜欢吃辣','我不喜欢吃辣','我喜欢今晚吃辣'].flatMap((content,i)=>[
      record(20+i*2,{content}),record(21+i*2,{content}),
    ])];
    const p=projectGrowth(rows,options);
    expect(p.stances.map(s=>s.text)).toEqual(['我喜欢今晚吃辣']);
    expect(p.judgments.filter(j=>j.text.includes('吃辣'))).toHaveLength(3);
  });
  it('opens stances only after real gates; caps 12 internal / 8 prompt and obeys one budget',()=>{
    const stances=Array.from({length:15},(_,i)=>[record(10+i*2,{content:`我喜欢主题${i}`}),record(11+i*2,{content:`我喜欢主题${i}`})]).flat();
    const p=projectGrowth([...fullGates(),...stances],options);
    expect(p.stances).toHaveLength(12);
    expect(p.prompt.split('\n').filter(line=>line.includes('主题'))).toHaveLength(8);
    expect(p.stanceIds).toHaveLength(16);
    expect(p.prompt).not.toMatch(/门槛|mentions|verified|refusals|corrections/);
    const budget=projectGrowth([...fullGates(),...stances],{...options,budget:19});
    expect(budget.prompt.length).toBeLessThanOrEqual(19);
    expect(projectGrowth(stances,{...options,now:'2027-01-01T00:00:00Z'}).stances).toHaveLength(0);
    expect(projectGrowth(fullGates(),{...options,budget:0}).projectedIds).toEqual([]);
    expect(projectGrowth(fullGates(),{...options,allowed:()=>false}).prompt).toBe('');
  });
});
