import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {ConversationStore, type VoicePlaybackState} from '../server/store.js';

const fixtures:Array<{store:ConversationStore;path:string}>=[];
function fixture(){const path=mkdtempSync(join(tmpdir(),'sumoer-growth-context-'));const store=new ConversationStore(join(path,'test.db'));fixtures.push({store,path});return store;}
function round(store:ConversationStore,n:number,session='call',playback?:VoicePlaybackState){
  store.appendTurn(session,'user',`用户${n}：${'甲'.repeat(200)}`,undefined,undefined,`r${n}`);
  store.appendTurn(session,'assistant',`回答${n}：${'乙'.repeat(200)}`,undefined,playback,`r${n}`);
}
afterEach(()=>{for(const {store,path} of fixtures.splice(0)){store.close();rmSync(path,{recursive:true,force:true});}});

describe('live context rollover',()=>{
  it('preserves the legacy archive and contextRounds scope before the first boundary',()=>{
    const store=fixture();for(let i=1;i<=12;i++)round(store,i,'older');
    for(let i=1;i<=3;i++)round(store,i);
    for(const budget of [1,5,50,500])expect(store.listRollingContextTurns('call',budget)).toEqual(store.listContextTurns('call',budget));
    expect(store.listRollingContextTurns('new',5)).toEqual(store.listContextTurns('new',5));
  });
  it('rotates at complete response boundaries and carries four sourced, bounded rounds',()=>{
    const store=fixture();for(let i=1;i<=40;i++)round(store,i);
    const original=store.listSessionTurns('call');
    const context=store.listRollingContextTurns('call');
    expect(context).toHaveLength(8);
    expect(context.map(t=>t.operationId)).toEqual(['r37','r37','r38','r38','r39','r39','r40','r40']);
    for(const turn of context){expect(turn.content).toContain(`原消息:${turn.id}`);expect(turn.content).toContain('原片段:call');expect(Array.from(turn.content.split('] ')[1])).toHaveLength(160);}
    expect(store.listRollingContextTurns('call')).toEqual(context);
    store.appendTurn('call','user','尚无回答',undefined,undefined,'pending');
    expect(store.listRollingContextTurns('call')).toEqual(context);
    expect(store.listSessionTurns('call').slice(0,80)).toEqual(original);
    expect(store.listContextTurns('call')).toHaveLength(81);
  });
  it('expires the handoff after eight new complete rounds, and again at the next boundary',()=>{
    const store=fixture();for(let i=1;i<=47;i++)round(store,i);
    expect(store.listRollingContextTurns('call')).toHaveLength(22);
    round(store,48);
    const expired=store.listRollingContextTurns('call');
    expect(expired).toHaveLength(16);expect(expired.every(t=>!t.content.includes('临时交接'))).toBe(true);
    for(let i=49;i<=80;i++)round(store,i);
    expect(store.listRollingContextTurns('call').map(t=>t.operationId)).toEqual(['r77','r77','r78','r78','r79','r79','r80','r80']);
  });
  it('expires after three UTC days without deleting or editing the originals',()=>{
    const store=fixture();for(let i=1;i<=40;i++)round(store,i);
    const original=store.listSessionTurns('call');
    const at=Date.parse(original.at(-1)!.createdAt.replace(' ','T')+'Z');
    expect(store.listRollingContextTurns('call',50,at+3*86400000-1)).toHaveLength(8);
    expect(store.listRollingContextTurns('call',50,at+3*86400000)).toEqual([]);
    expect(store.listSessionTurns('call')).toEqual(original);
  });
  it('never carries the unheard suffix as heard speech',()=>{
    const store=fixture();for(let i=1;i<=39;i++)round(store,i);
    round(store,40,'call',{interrupted:true,incomplete:true,spokenPrefix:'回答40：'});
    const carried=store.listRollingContextTurns('call').at(-1)!;
    expect(carried.content).toContain('播放位置为估计');expect(carried.content).not.toContain('乙');
    expect(store.listSessionTurns('call').at(-1)!.content).toContain('乙');
  });
  it('bounds a long call even with a 500 round setting and ignores response retries',()=>{
    const store=fixture();
    store.withIndependentImportTransaction(()=>{ for(let i=1;i<=439;i++)round(store,i); });
    round(store,439); // persisted response ID is idempotent
    expect(store.listRollingContextTurns('call',500)).toHaveLength(78);
    expect(store.listSessionTurns('call')).toHaveLength(878);
    expect(store.listRollingContextTurns('call',1)).toHaveLength(2);
    round(store,440);
    expect(store.listRollingContextTurns('call',500)).toHaveLength(8);
  });
  it('pairs legacy rounds without requiring new IDs or migrating old data',()=>{
    const store=fixture();for(let i=1;i<=40;i++){store.appendTurn('call','user',`u${i}`);store.appendTurn('call','assistant',`a${i}`);}
    expect(store.listRollingContextTurns('call').map(t=>t.id)).toEqual([73,74,75,76,77,78,79,80]);
    expect(store.listSessionTurns('call')).toHaveLength(80);
  });
});
