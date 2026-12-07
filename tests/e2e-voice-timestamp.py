"""Isolated packaged UI -> actual WebSocket/ASR regression, with synthetic mic.

Uses production capture and local ONNX at 48/44.1 kHz. Does not persist microphone
waveforms or run against formal data. Provider calls are real, never mocked.
"""
import argparse,base64,json,os,urllib.request
from datetime import datetime,timezone
from pathlib import Path
from playwright.sync_api import sync_playwright
args=argparse.ArgumentParser();args.add_argument('runtime',type=Path);args.add_argument('--audio',type=Path,required=True);args.add_argument('--expect-rejected',action='store_true');options=args.parse_args()
runtime=json.loads(options.runtime.read_text(encoding='utf-8-sig'))
assert runtime['runtimeMode']=='isolated-test' and runtime['state']=='ready'
assert abs((datetime.now(timezone.utc)-datetime.fromisoformat(runtime['heartbeatAt'].replace('Z','+00:00'))).total_seconds())<30
base=runtime['serviceUrl'].rstrip('/');assert base.startswith('http://127.0.0.1:')
request=urllib.request.Request(base+'/api/health',headers={'X-Sumoer-Access':runtime['accessToken']})
with urllib.request.urlopen(request,timeout=5) as response:health=json.load(response)
assert health['instance']['mode']=='isolated-test' and health['instance']['pid']==runtime['pid'] and health['instanceToken']==runtime['instanceToken']
audio=base64.b64encode(options.audio.read_bytes()).decode();results=[]
INIT=r'''(() => {
 const RealContext=window.AudioContext;window.AudioContext=class extends RealContext{constructor(options){super({...options,sampleRate:RATE});}};
 window.__timestampProbe={sent:[],received:[],contexts:[],tracks:[]};const probe=window.__timestampProbe;
 navigator.mediaDevices.getUserMedia=async()=>{const c=new AudioContext();await c.resume();probe.contexts.push(c);const d=c.createMediaStreamDestination();probe.tracks.push(d.stream);
 probe.play=async(encoded)=>{const bytes=Uint8Array.from(atob(encoded),v=>v.charCodeAt(0));const buffer=await c.decodeAudioData(bytes.buffer);const s=c.createBufferSource();s.buffer=buffer;s.connect(d);await new Promise(resolve=>{s.onended=resolve;s.start();});};return d.stream;};
 const NativeWS=window.WebSocket;window.WebSocket=class extends NativeWS{
 constructor(...args){super(...args);if(String(args[0]).includes('/api/voice'))this.addEventListener('message',e=>{const m=JSON.parse(e.data);probe.received.push({type:m.type,role:m.role,final:m.final,responseId:m.responseId,code:m.code,message:m.type==='error'?m.message:undefined});});}
 send(raw){const m=JSON.parse(raw);if(LEGACY&&m.endedAt!==undefined)m.endedAt+=.375;probe.sent.push({type:m.type,endedAt:m.endedAt});super.send(JSON.stringify(m));}
 };
})();'''
with sync_playwright() as p:
 browser=p.chromium.launch(channel=os.environ.get('SUMOER_E2E_BROWSER_CHANNEL','msedge'),headless=True,args=['--autoplay-policy=no-user-gesture-required'])
 try:
  for rate,legacy in ([(48000,False)] if options.expect_rejected else [(48000,False),(44100,False),(48000,True)]):
   context=browser.new_context(service_workers='block');context.add_init_script(INIT.replace('RATE',str(rate)).replace('LEGACY',str(legacy).lower()));page=context.new_page();errors=[];page.on('pageerror',lambda e:errors.append(str(e)))
   try:
    page.goto(base+'/#access='+runtime['accessToken'],wait_until='domcontentloaded');page.locator('.service-pill.live').wait_for(timeout=15000);page.get_by_role('button',name='开始通话',exact=True).click()
    page.wait_for_function("window.__timestampProbe.sent.some(m=>m.type==='greeting')",timeout=45000);page.wait_for_timeout(1000);page.evaluate('encoded=>window.__timestampProbe.play(encoded)',audio)
    if options.expect_rejected:page.wait_for_function("window.__timestampProbe.received.some(m=>m.type==='error'&&m.message.includes('endedAt'))",timeout=20000)
    else:page.wait_for_function("window.__timestampProbe.received.some(m=>m.type==='transcript'&&m.role==='user'&&m.final)",timeout=30000);page.wait_for_function("__timestampProbe.received.some(t=>t.type==='transcript'&&t.role==='user'&&t.final&&__timestampProbe.received.some(a=>a.type==='audio'&&a.responseId===t.responseId))",timeout=45000)
    receipt=page.evaluate("({times:__timestampProbe.sent.filter(m=>m.endedAt!==undefined).map(m=>({type:m.type,endedAt:m.endedAt,safe:Number.isSafeInteger(m.endedAt)})),errors:__timestampProbe.received.filter(m=>m.type==='error'),finalized:__timestampProbe.sent.some(m=>m.type==='utterance_finalize'),userTranscribed:__timestampProbe.received.some(m=>m.type==='transcript'&&m.role==='user'&&m.final),audio:__timestampProbe.received.some(t=>t.type==='transcript'&&t.role==='user'&&t.final&&__timestampProbe.received.some(a=>a.type==='audio'&&a.responseId===t.responseId)),rate:__timestampProbe.contexts[0].sampleRate})")
    assert receipt['times'] and receipt['rate']==rate and not errors,(rate,receipt,errors)
    if options.expect_rejected:assert any(not e['safe'] for e in receipt['times']) and receipt['errors']
    else:assert all(e['safe']!=legacy for e in receipt['times']) and receipt['finalized'] and not receipt['errors'] and receipt['userTranscribed'] and receipt['audio'],receipt
    results.append({'sampleRate':rate,'legacyClient':legacy,'messages':len(receipt['times']),'timestampsSafe':all(e['safe'] for e in receipt['times']),'rejectedAsExpected':options.expect_rejected,'userTranscribed':receipt['userTranscribed'],'replyAudio':receipt['audio'],'pageErrors':errors});print(json.dumps(results[-1]),flush=True)
    page.get_by_role('button',name='结束通话',exact=True).click();page.wait_for_function('__timestampProbe.tracks.every(s=>s.getTracks().every(t=>t.readyState==="ended"))')
   finally:context.close()
 finally:browser.close()
out=options.runtime.parent/'timestamp-evidence';out.mkdir(exist_ok=True);(out/('red.json' if options.expect_rejected else 'green.json')).write_text(json.dumps(results,indent=2),encoding='utf8')
