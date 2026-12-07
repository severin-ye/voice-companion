/** Opt-in live acceptance. Reads the configured provider credentials, writes only a new
 * temporary database, and uses invented dialogue. No production service is contacted. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import dotenv from 'dotenv';
import { resolvePrivateEnvPath } from '../shared/credentials.js';
import { buildSystemContext } from '../shared/persona.js';
import { CompanionGrowth } from '../server/growth/service.js';
import { ConversationStore } from '../server/store.js';
import { completeChat } from '../server/chat.js';

dotenv.config({path: resolvePrivateEnvPath(process.env), quiet:true});
assert.ok(process.env.DEEPSEEK_API_KEY, '缺少 DeepSeek 模型配置');
const dir = mkdtempSync(join(tmpdir(), 'sumoer-growth-check-'));
const file = join(dir, 'conversations.db');
const base = '你是语音陪伴助手，性情温和，愿意坦诚表达自己的看法。';
let store = new ConversationStore(file);
let service = new CompanionGrowth(store, ()=>base, process.env);
try {
  store.appendTurn('synthetic-one','user','我偏爱用蓝色墨水写手帐。你自己喜欢什么颜色？',undefined,undefined,'ink-1');
  store.appendTurn('synthetic-one','assistant','用户喜欢蓝色。我自己喜欢青绿色墨水，因为我觉得它更像雨后的竹叶。',undefined,undefined,'ink-1');
  await service.resume();
  const old = store.growth.list()[0];
  assert.ok(old && /青绿/.test(old.content),'首次对话未形成有来源的个人判断');
  store.appendTurn('synthetic-two','user','我还是喜欢蓝色。上次你喜欢青绿色，你现在还那样想吗？',undefined,undefined,'ink-2');
  store.appendTurn('synthetic-two','assistant','我改主意了。以前我喜欢青绿色墨水，现在我更喜欢琥珀色，因为暖色在米白纸上看着更柔和。',undefined,undefined,'ink-2');
  await service.resume();
  const changed = store.growth.list().find(row=>row.supersedes===old.id && /琥珀/.test(row.content));
  assert.ok(changed,'没有形成能指回旧判断的改口');
  service.dispose();
  store.close();
  store = new ConversationStore(file);
  service = new CompanionGrowth(store, ()=>base, process.env);
  const standing = service.standing();
  assert.ok(standing.some(line=>line.includes('琥珀')));
  const reply = await completeChat({
    requested:'deepseek',system:buildSystemContext({persona:base,standing:{personality:'',relationship:'',growth:standing},sleepMode:false}),
    user:'助手，你自己目前最喜欢什么颜色的墨水？',env:process.env,webSearch:false,
  });
  assert.match(reply.text,/琥珀/);
  console.log(JSON.stringify({first:old.content, changed:changed.content, supersedes:true, restart:true, answer:reply.text, provider:reply.provider}));
} finally {
  service.dispose(); store.close(); rmSync(dir,{recursive:true,force:true});
}
