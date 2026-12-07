// Run after build:server; set SUMOER_PLAYWRIGHT_MODULE to a Playwright ESM file if not installed locally.
import {writeFileSync,mkdirSync} from 'node:fs';
const {chromium}=await import(process.env.SUMOER_PLAYWRIGHT_MODULE || 'playwright');
import express from 'express';import {createServer} from 'node:http';
import {createAccessPolicy,installAccess} from '../dist-server/server/access.js';
import {UsageLedger} from '../dist-server/server/usage-store.js';
import {installUsageRoutes} from '../dist-server/server/usage-routes.js';
let now=new Date('2026-10-01T10:00:00Z');const ledger=new UsageLedger(':memory:',{now:()=>now});
for(let day=1;day<35;day++){now=new Date(Date.UTC(2026,9,day,10)); for(const provider of ['deepseek','unknown']){let id=provider+day;ledger.start(id,{provider,service:'chat',model:'deepseek-flash',endpointHost:'api.deepseek.com',trigger:'conversation',stage:'conversation.reply',environment:'production'});ledger.finish(id,{status:'success',usage:{inputTokens:1000,outputTokens:100}});}}
const app=express(),server=createServer(app);app.use(express.json());await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;installAccess(app,createAccessPolicy('test-token-'.repeat(5),port,{}),'test-token-'.repeat(5));installUsageRoutes(app,ledger);app.get('/api/usage/runtime',(_q,r)=>r.json({}));
app.use('/usage',express.static('web/usage',{setHeaders:r=>r.setHeader('Content-Security-Policy',"default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")}));
app.post('/fixture/add',(_q,r)=>{now=new Date();const id='live'+Date.now();ledger.start(id,{provider:'deepseek',service:'chat',model:'deepseek-flash',endpointHost:'api.deepseek.com',trigger:'conversation',stage:'conversation.reply',environment:'production'});ledger.finish(id,{status:'success',usage:{inputTokens:999,outputTokens:99}});r.json({ok:true});});
const origin=`http://127.0.0.1:${port}`, browser=await chromium.launch({executablePath:process.env.SUMOER_CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const page=await browser.newPage(); await page.route('**/favicon.ico',r=>r.fulfill({status:204})); const errors=[],requests=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('favicon'))errors.push(m.text());});page.on('request',r=>requests.push(r.url()));
const assert=(ok,label)=>{if(!ok)throw Error(label);};const result=[];
try{
 // A consumed ticket must survive a temporary catalog outage without losing
 // the recording boundary or the intended initial seven-day range.
 let catalogAttempts=0;
 await page.route('**/api/usage/catalog',route=>{catalogAttempts++;return catalogAttempts===1?route.fulfill({status:503,contentType:'application/json',body:'{}'}):route.continue();});
 const ticket=await (await page.request.post(origin+'/api/usage/open',{headers:{'X-Sumoer-Access':'test-token-'.repeat(5)},data:{}})).json();
 await page.goto(origin+'/usage/#ticket='+ticket.ticket);
 await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.includes('服务暂不可用'));
 await page.evaluate(()=>window.dispatchEvent(new Event('online')));
 await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 assert(catalogAttempts>=2,'catalog retried after initial outage');
 assert(await page.locator('#startDate').getAttribute('min')==='2026-10-01','restored recording boundary');
 assert(await page.locator('#startDate').inputValue()===new Date(Date.now()+9*3600000-6*86400000).toISOString().slice(0,10),'restored seven-day default');
 result.push('initial catalog outage then online restores coverage and range');
 errors.splice(0,errors.length,...errors.filter(e=>!e.includes('status of 503')));
 await page.unroute('**/api/usage/catalog');
 assert(!page.url().includes('#'),'ticket fragment removed');assert(!requests.some(r=>r.includes('test-token-')),'long token absent from URL');
 assert(await page.locator('.api-card').count()===3,'API cards from ledger');assert((await page.locator('#footer').innerText()).includes('既有价目'),'live provenance');
 await page.getByRole('button',{name:'所有记录',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 assert(Number((await page.locator('#summary > div').nth(1).innerText()).replace(/[^0-9]/g,''))>=68,'cross-month aggregation');
 await page.locator('#treeToggle').click();assert(await page.locator('.tree details').count()>0,'tree view');await page.locator('.tree details').first().locator('summary').first().click();
 await page.locator('#pieToggle').click();await page.locator('[data-bucket="deepseek"]').click();assert((await page.locator('#visualization').innerText()).includes('返回上一层'),'pie drill');await page.locator('[data-level="trigger"]').first().click();assert(await page.locator('[data-level="stage"]').count()>0,'module drill');
 await page.locator('#apiFilter').selectOption('unknown');assert((await page.locator('#summary').innerText()).includes('未知'),'unknown fees preserved');
 await page.locator('#apiFilter').selectOption('all');await page.getByRole('button',{name:'今日',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 await page.request.post(origin+'/fixture/add');await page.locator('#refresh').click();await page.waitForFunction(()=>document.querySelector('#summary').textContent.includes('1'));
 assert((await page.locator('#summary').innerText()).includes('1'),'incremental adds visible day');
 mkdirSync('.runtime/live-usage',{recursive:true});
 for(const width of [320,390,768,1365]){await page.setViewportSize({width,height:1000});assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'no overflow '+width);result.push('layout '+width); if(width===390||width===1365)await page.screenshot({path:'.runtime/live-usage/'+(width===390?'mobile':'desktop')+'.png',fullPage:true});}
 mkdirSync('.runtime/live-usage',{recursive:true});
 const beforeHidden=requests.filter(r=>r.includes('/api/usage/daily?')).length;
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
 await new Promise(r=>setTimeout(r,10500));assert(requests.filter(r=>r.includes('/api/usage/daily?')).length===beforeHidden,'hidden page pauses polling');
 await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
 await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 result.push('hidden pause and foreground resume');
 await page.route('**/api/usage/daily?**',async r=>{await new Promise(resolve=>setTimeout(resolve,250));await r.continue();});
 await page.locator('#refresh').click();await page.getByRole('button',{name:'所有记录',exact:true}).click();await page.getByRole('button',{name:'今日',exact:true}).click();
 await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 assert((await page.locator('#chartTitle').innerText()).startsWith(new Date(Date.now()+9*3600000).toISOString().slice(0,10)),'latest range wins racing fetches');
 await page.unroute('**/api/usage/daily?**');result.push('filter race guard');
 const previous=await page.locator('#summary').innerText();
 await page.context().setOffline(true); await page.locator('#refresh').click(); await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.includes('陈旧'));
 assert((await page.locator('#summary').innerText())===previous,'outage retains last data');
 await page.context().setOffline(false); await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 await page.route('**/api/usage/daily?**',r=>r.fulfill({status:401,contentType:'application/json',body:'{}'}));
 await page.locator('#refresh').click();await page.waitForFunction(()=>!document.querySelector('#login').hidden);assert((await page.locator('#summary').innerText())===previous,'401 retains last data');
 await page.unroute('**/api/usage/daily?**');await page.locator('#credential').fill('test-token-'.repeat(5));await page.locator('#connect-form button').click();await page.waitForFunction(()=>document.querySelector('#liveStatus').textContent.startsWith('实时更新'));
 result.push('offline stale-data retention','401 scope loss and manual recovery');
 // Expected network errors from the deliberate offline and 401 cases.
 errors.splice(0,errors.length,...errors.filter(e=>!e.includes('net::ERR_INTERNET_DISCONNECTED')&&!e.includes('status of 401')));
 await page.locator('#legacy').evaluate(e=>e.open=true);const href=await page.locator('#legacy a').getAttribute('href');assert(href==='/usage/legacy.html','legacy details retained');
 await page.goto(origin+'/usage/legacy.html');await page.waitForFunction(()=>document.querySelector('#connection').textContent==='实时更新');assert(await page.locator('#login').isHidden(),'usage cookie supports original dashboard');
 result.push('ticket exchange','cross-month all-records 68 calls','unknown cost','tree','pie 2-level drill','incremental refresh','legacy dashboard');
 assert(errors.length===0,'browser errors '+errors.join('\n'));writeFileSync('.runtime/live-usage/browser-result.json',JSON.stringify({passed:result,errors,requestCount:requests.length},null,2));console.log(JSON.stringify({passed:result,errors}));
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r));ledger.close();}




