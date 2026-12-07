"""Packaged UI + real local VAD; synthetic microphone and upstream WS only.

Never runs against desktop/development data. No ASR or user content is sent.
"""
import array, base64, io, json, math, os, sys, wave, urllib.request
from datetime import datetime, timezone
from pathlib import Path
from playwright.sync_api import sync_playwright

runtime_path = Path(sys.argv[1])
runtime = json.loads(runtime_path.read_text(encoding='utf-8-sig'))
assert runtime['runtimeMode'] == 'isolated-test', 'Only isolated runtime is allowed'
assert runtime['state']=='ready'
assert abs((datetime.now(timezone.utc)-datetime.fromisoformat(runtime['heartbeatAt'].replace('Z','+00:00'))).total_seconds())<30,'Stale isolated runtime'
base = runtime['serviceUrl'].rstrip('/')
assert base.startswith('http://127.0.0.1:'), 'Only local isolated runtime is allowed'
request=urllib.request.Request(base+'/api/health',headers={'X-Sumoer-Access':runtime['accessToken']})
with urllib.request.urlopen(request,timeout=5) as response:
    health=json.load(response)
assert health['instance']['mode']=='isolated-test'
assert health['instance']['pid']==runtime['pid']
assert health['instanceToken']==runtime['instanceToken']
assert health['instance']['dataIdentity']==runtime['dataIdentity']
out = runtime_path.parent / 'voice-noise-evidence'
out.mkdir(exist_ok=True)

def encode(samples, rate=16000):
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as f:
        f.setnchannels(1); f.setsampwidth(2); f.setframerate(rate)
        f.writeframes(array.array('h', (round(max(-1,min(1,x))*32767) for x in samples)).tobytes())
    return base64.b64encode(buffer.getvalue()).decode()

with wave.open(str(Path(__file__).parent/'fixtures/voice/voices-human.wav'),'rb') as f:
    rate=f.getframerate(); assert rate==16000
    human=[x/32768 for x in array.array('h',f.readframes(f.getnframes()))]
level=math.sqrt(sum(x*x for x in human)/len(human))
human=[x*.03/level for x in human]
seed=0x12345678; low=0; lowpass=[]; white=[]
for i in range(16000*7):
    seed=(1664525*seed+1013904223)&0xffffffff
    random=seed/0xffffffff*2-1; low=.998*low+.002*random
    lowpass.append(low*1.6); white.append(random*.05)
tones=[.03*math.sin(2*math.pi*[100,200,440,1000][min(3,i//12000)]*i/16000) for i in range(48000)]
cases=[('pure-tones',tones,0),('lowpass-noise',lowpass[:48000],0),('broadband-noise',white[:48000],0),('short-human-burst',human[12000:14048]+[0]*16000,0),('human-soft',human,1),('noise-then-human',lowpass[:32000]+[x+lowpass[i+32000]*.3 for i,x in enumerate(human)],1)]
cases.append(('human-44100',human,1))
cases.append(('speech-rejected-by-asr',human,0))

INIT = r'''(() => {
  const nativeWS=window.WebSocket;
  window.__voiceProbe={sent:[],streams:[],errors:[],play:async()=>{}};
  const probe=window.__voiceProbe;
  navigator.mediaDevices.getUserMedia=async()=>{
    const context=new AudioContext({sampleRate:16000});await context.resume();
    const destination=context.createMediaStreamDestination();
    probe.streams.push(destination.stream);
    probe.play=async encoded=>{
      const bytes=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
      const audio=await context.decodeAudioData(bytes.buffer);
      const source=context.createBufferSource();source.buffer=audio;source.connect(destination);
      await new Promise(resolve=>{source.onended=resolve;source.start();});
    };
    return destination.stream;
  };
  class FixtureWS extends EventTarget {
    static OPEN=1;static CLOSED=3;readyState=1;
    constructor(url,...rest){
      if(!String(url).includes('/api/voice'))return new nativeWS(url,...rest);
      super();queueMicrotask(()=>this.dispatchEvent(new Event('open')));
    }
    send(raw){const message=JSON.parse(raw);probe.sent.push({...message,audio:undefined,at:performance.now()});
      if(message.type==='greeting')queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'status',state:'speaking',stage:'playback',responseId:'noise-fixture-response'})})));
      if((message.type==='utterance'&&message.finalize||message.type==='utterance_finalize')&&message.interruptionResponseId)queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'interruption_result',responseId:message.interruptionResponseId,utteranceId:message.utteranceId,confirmed:true,reason:'speech'})})));
      if(message.type==='interruption_commit')queueMicrotask(()=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({type:'interrupted',responseId:message.responseId})})));
    }
    close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
  }
  window.WebSocket=FixtureWS;
})();'''

results=[]
with sync_playwright() as p:
    browser=p.chromium.launch(channel=os.environ.get('SUMOER_E2E_BROWSER_CHANNEL','msedge'),headless=True,args=['--autoplay-policy=no-user-gesture-required'])
    for name,samples,expected in cases:
        print('checking '+name,flush=True)
        context=browser.new_context()
        init=INIT
        if name=='speech-rejected-by-asr':
            init=init.replace("confirmed:true,reason:'speech'", "confirmed:false,reason:'no_speech'")
        if name=='human-44100':
            init=init.replace('const nativeWS=window.WebSocket;', 'const RealContext=window.AudioContext;window.AudioContext=class extends RealContext{constructor(){super({sampleRate:44100});}};const nativeWS=window.WebSocket;')
        context.add_init_script(init)
        page=context.new_page(); errors=[]; external=[]
        page.on('pageerror',lambda error:errors.append(str(error)))
        page.on('request',lambda req:external.append(req.url) if not req.url.startswith(base) and not req.url.startswith('data:') else None)
        page.goto(base+'/#access='+runtime['accessToken'],wait_until='domcontentloaded',timeout=15000)
        page.locator('.service-pill.live').wait_for(timeout=15000)
        page.get_by_role('button',name='开始通话',exact=True).click()
        page.wait_for_function("window.__voiceProbe.sent.some(x=>x.type==='greeting')",timeout=45000)
        page.evaluate('encoded=>window.__voiceProbe.play(encoded)',encode(samples))
        page.wait_for_timeout(1800)
        receipt=page.evaluate("({interrupts:window.__voiceProbe.sent.filter(x=>x.type==='interruption_commit').length, candidates:window.__voiceProbe.sent.filter(x=>x.interruptionResponseId&&x.type==='utterance').length, sent:window.__voiceProbe.sent.map(x=>({type:x.type,at:x.at})), tracks:window.__voiceProbe.streams.length})")
        assert receipt['interrupts']==expected,(name,receipt,errors)
        if name=='speech-rejected-by-asr':assert receipt['candidates']>0,(name,receipt)
        assert not errors,(name,errors)
        assert not external,(name,external)
        page.get_by_role('button',name='结束通话',exact=True).click()
        page.wait_for_function("window.__voiceProbe.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))")
        results.append({'case':name,'expected':expected,'actual':receipt['interrupts'],'scope':'packaged UI and real local ONNX; simulated microphone/WS'})
        print(json.dumps(results[-1],ensure_ascii=False),flush=True)
        context.close()
    context=browser.new_context(service_workers='block');context.add_init_script(INIT)
    context.route('**/voice-vad/silero_vad_v6.onnx',lambda route:route.abort())
    page=context.new_page();page.goto(base+'/#access='+runtime['accessToken'],wait_until='domcontentloaded',timeout=15000)
    page.locator('.service-pill.live').wait_for(timeout=15000)
    page.get_by_role('button',name='开始通话',exact=True).click()
    page.get_by_text('本地人声检测未能启动，语音已停止，请重新连接',exact=True).wait_for(timeout=45000)
    page.wait_for_function("window.__voiceProbe.streams.length>0&&window.__voiceProbe.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))")
    assert page.evaluate("window.__voiceProbe.sent.length")==0,'Failed detector must not open upstream voice'
    results.append({'case':'model-load-failure','errorVisible':True,'microphoneReleased':True})
    context.close()
    context=browser.new_context(service_workers='block');context.add_init_script(INIT)
    pending=[];context.route('**/voice-vad/silero_vad_v6.onnx',lambda route:pending.append(route))
    page=context.new_page();page.goto(base+'/#access='+runtime['accessToken'],wait_until='domcontentloaded',timeout=15000)
    page.locator('.service-pill.live').wait_for(timeout=15000)
    page.get_by_role('button',name='开始通话',exact=True).click()
    page.wait_for_function('window.__voiceProbe.streams.length>0')
    page.wait_for_timeout(200)
    page.get_by_role('button',name='结束通话',exact=True).click()
    page.wait_for_function("window.__voiceProbe.streams.every(s=>s.getTracks().every(t=>t.readyState==='ended'))")
    model=Path(__file__).parents[1]/'public/voice-vad/silero_vad_v6.onnx'
    for route in pending:route.fulfill(status=200,content_type='application/octet-stream',body=model.read_bytes())
    page.wait_for_timeout(1200)
    assert page.evaluate('window.__voiceProbe.sent.length')==0,'Cancelled model loading must not reconnect'
    results.append({'case':'cancel-during-model-load','microphoneReleased':True,'lateConnection':False})
    context.close()
    browser.close()
(out/'results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2),encoding='utf8')
print(json.dumps({'passed':len(results),'results':results},ensure_ascii=False))
