import {expect,it,vi} from 'vitest';
import {SumoerMemory} from '../server/memory.js';
import {readLedger} from '../server/memory/evidence.js';
it('projects history from one verified snapshot without rereading or losing versions',async()=>{
 const record={id:'a',memory:'标题：安静聊天\n内容：喜欢安静地聊天',kind:'preference',subject:'user',world:'real',category:'communication_preference',priority:'P1',evidenceStatus:'direct',lifecycle:'durable',status:'current',sources:[],version:1,recordedAt:'2026-10-21T00:00:00Z',metadata:{}};
 const getState=vi.fn(()=>JSON.stringify({schemaVersion:2,records:{a:record},versions:{a:[record]},migratedIds:[]}));
 const store={getState};const memory=new SumoerMemory(store as never,'unused',{});const snapshot=readLedger(store);const expected=await memory.history('a');getState.mockClear();
 const actual=await memory.history('a',snapshot);expect(actual).toEqual(expected);expect(getState).not.toHaveBeenCalled();
});
