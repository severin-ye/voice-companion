import {describe,it,expect} from 'vitest';
import {memoryListResponse} from '../server/memory/list-response.js';
import type {MemoryView} from '../server/memory/types.js';

describe('public memory list payload',()=>{
 it('retains full visible evidence and semantics without repeating extraction transcripts',()=>{
  const source={turnId:51,sessionId:'session',role:'user',quote:'我的长期计划是研究海洋。',original:'请记住，我的长期计划是研究海洋。',sourceVersion:1};
  const record={id:'card',memory:'长期计划：研究海洋',kind:'interaction',subject:'user',world:'real',category:'plan',priority:'P1',evidenceStatus:'confirmed',lifecycle:'durable',status:'current',sources:[source],version:3,recordedAt:'2026-10-22T00:00:00.000Z',commitmentState:'planned',progress:'in_progress',metadata:{contextTurns:[{role:'user',content:'与列表无关的提取上下文。'.repeat(100000)}],sources:[source],evidence:[source.quote]}};
  const card={id:'card',memory:record.memory,record,source:'conversation',evidence:[source.quote],createdAt:'2026-10-20',updatedAt:'2026-10-22'} as MemoryView;
  const before=JSON.stringify(card);const result=memoryListResponse([card]);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(3000);
  expect(result[0].record).toEqual({...record,metadata:{}});
  expect(result[0].record?.sources).toEqual([source]);
  expect(result[0].evidence).toEqual([source.quote]);
  expect(JSON.stringify(card)).toBe(before);
 });
 it('keeps legacy cards and list order without inventing a canonical record',()=>{
  const cards=[{id:'old',memory:'旧卡'},{id:'new',memory:'新卡'}];
  expect(memoryListResponse(cards)).toEqual(cards);
  expect(memoryListResponse([])).toEqual([]);
 });
});
