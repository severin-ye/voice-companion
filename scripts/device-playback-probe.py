"""Loopback RFC6455 + muted per-handle waveOut; standard library only.
References: RFC6455 sections 4/5; Microsoft waveOutGetPosition/waveOutSetVolume.
The device metric observes a hardware playback head, not acoustic sound.
Never pass production URLs: only unencrypted 127.0.0.1 loopback is accepted.
"""
import argparse, base64, ctypes as C, hashlib, json, os, select, socket, struct, sys, time
from pathlib import Path
from urllib.parse import urlparse

def frame(payload, opcode=1):
    mask=os.urandom(4); n=len(payload)
    header=bytes([0x80|opcode,0x80|(n if n<126 else 126 if n<65536 else 127)])
    if n>=126: header+=struct.pack('!H' if n<65536 else '!Q',n)
    return header+mask+bytes(b^mask[i%4] for i,b in enumerate(payload))

class LocalWebSocket:
    def __init__(self,url):
        u=urlparse(url)
        if u.scheme!='ws' or u.hostname!='127.0.0.1' or not u.port or u.username or u.password: raise ValueError('loopback only')
        self.s=socket.create_connection((u.hostname,u.port),timeout=10); self.buf=b''; self.fragment=b''
        key=base64.b64encode(os.urandom(16)).decode()
        self.s.sendall(('GET '+(u.path or '/')+' HTTP/1.1\r\nHost: 127.0.0.1:'+str(u.port)+'\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: '+key+'\r\nSec-WebSocket-Version: 13\r\n\r\n').encode())
        while b'\r\n\r\n' not in self.buf:
            chunk=self.s.recv(4096)
            if not chunk:raise EOFError('handshake closed')
            self.buf+=chunk
            if len(self.buf)>16384: raise ValueError('handshake bound')
        headers,self.buf=self.buf.split(b'\r\n\r\n',1)
        expected=base64.b64encode(hashlib.sha1((key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest())
        values={line.split(b':',1)[0].lower():line.split(b':',1)[1].strip() for line in headers.split(b'\r\n')[1:] if b':' in line}
        if not headers.startswith(b'HTTP/1.1 101 ') or values.get(b'sec-websocket-accept')!=expected: raise ValueError('handshake failed')
    def send(self,value): self.s.sendall(frame(json.dumps(value,ensure_ascii=False).encode()))
    def poll(self):
        if select.select([self.s],[],[],0)[0]:
            data=self.s.recv(65536)
            if not data: raise EOFError('socket closed')
            self.buf+=data
        messages=[]
        while len(self.buf)>=2:
            a,b=self.buf[:2]; n=b&127; p=2
            if b&128 or a&0x70: raise ValueError('invalid server frame')
            if n==126:
                if len(self.buf)<4:break
                n=struct.unpack('!H',self.buf[2:4])[0];p=4
            elif n==127:
                if len(self.buf)<10:break
                n=struct.unpack('!Q',self.buf[2:10])[0];p=10
            if n>8_000_000:raise ValueError('frame bound')
            if len(self.buf)<p+n:break
            payload=self.buf[p:p+n];self.buf=self.buf[p+n:];op=a&15
            if op==8:raise EOFError('ws close')
            if op==9:self.s.sendall(frame(payload,10));continue
            if op==10:continue
            if op not in (0,1):raise ValueError('unsupported frame')
            self.fragment+=payload
            if len(self.fragment)>8_000_000:raise ValueError('message bound')
            if a&128:messages.append(json.loads(self.fragment));self.fragment=b''
        return messages
    def close(self): self.s.close()

class Format(C.Structure):
    _pack_=1
    _fields_=[('tag',C.c_ushort),('channels',C.c_ushort),('rate',C.c_uint32),('avg',C.c_uint32),('align',C.c_ushort),('bits',C.c_ushort),('extra',C.c_ushort)]
class Header(C.Structure):
    _fields_=[('data',C.c_void_p),('length',C.c_uint32),('recorded',C.c_uint32),('user',C.c_size_t),('flags',C.c_uint32),('loops',C.c_uint32),('next',C.c_void_p),('reserved',C.c_size_t)]
class Position(C.Structure):
    _fields_=[('kind',C.c_uint32),('value',C.c_uint32*2)]
class Output:
    def __init__(self):
        if sys.platform!='win32':raise RuntimeError('Windows required')
        self.api=C.WinDLL('winmm');self.handle=C.c_void_p();self.chunks=[];self.frames=0;self.first_signal=None
        fmt=Format(1,1,24000,48000,2,16,0)
        self.check(self.api.waveOutOpen(C.byref(self.handle),C.c_uint32(0xffffffff),C.byref(fmt),0,0,0))
        # A HANDLE affects only this stream; a device identifier could alter all instances.
        try:self.check(self.api.waveOutSetVolume(self.handle,0))
        except Exception:self.api.waveOutClose(self.handle);raise
    def check(self,code):
        if code:raise RuntimeError('waveOut status '+str(code))
    def append(self,pcm,sequence):
        if not pcm or len(pcm)%2:raise ValueError('PCM alignment')
        if self.first_signal is None:
            for i in range(0,len(pcm),2):
                if abs(struct.unpack_from('<h',pcm,i)[0])>=32:self.first_signal=self.frames+i//2;break
        buffer=C.create_string_buffer(pcm);header=Header(C.cast(buffer,C.c_void_p),len(pcm),0,0,0,0,None,0)
        self.check(self.api.waveOutPrepareHeader(self.handle,C.byref(header),C.sizeof(header)))
        self.chunks.append({'buffer':buffer,'header':header,'start':self.frames,'reported':0,'sequence':sequence})
        self.frames+=len(pcm)//2;self.check(self.api.waveOutWrite(self.handle,C.byref(header),C.sizeof(header)))
    def poll(self):
        pos=Position(2);self.check(self.api.waveOutGetPosition(self.handle,C.byref(pos),C.sizeof(pos)))
        if pos.kind!=2:raise RuntimeError('sample-position unsupported')
        played=pos.value[0];events=[]
        for chunk in self.chunks:
            count=max(0,min(chunk['header'].length,(played-chunk['start'])*2))
            if count>chunk['reported']:
                chunk['reported']=count;events.append({'sequence':chunk['sequence'],'playedBytes':count})
        return played,events
    def close(self):
        self.api.waveOutReset(self.handle)
        for chunk in self.chunks:self.api.waveOutUnprepareHeader(self.handle,C.byref(chunk['header']),C.sizeof(Header))
        self.api.waveOutClose(self.handle)

def run(config):
    pcm=Path(config['pcm']).read_bytes()
    if hashlib.sha256(pcm).hexdigest()!=config['sha256'] or len(pcm)%2 or not 0<config['lastVoiceSample']<=len(pcm)//2:raise ValueError('fixture mismatch')
    out=Path(config['out']);result={'failure':None,'deviceE2eMeasuredMs':None,'evidence':'muted-device-playback-head','acoustic':False}
    ws=None;audio=None;output=None;events=[]
    def event(value):
        value={**value,'atMs':time.perf_counter()*1000};events.append(value);print(json.dumps(value,ensure_ascii=False),flush=True)
    try:
        audio=Output();ws=LocalWebSocket(config['url']);output=open(out/'reply.pcm','xb')
        start=time.perf_counter();offset=0;last_voice=None;first_pcm=None;response=None;end=False;completed=False;first_head=False
        schedule=config.get('uploadSchedule');packet_index=0;segment_pending=[];seen_segments=set()
        result['segmentHeads']=[]
        if schedule:
            last_voice=start+config['lastVoiceSample']/16000
            result['uploadMode']=config['uploadMode']
        # This bounds full-answer playback, not the frozen first-answer latency gate.
        # Searched answers can exceed 100 seconds of speech after a timely first word.
        while time.perf_counter()-start<300:
            now=time.perf_counter()
            if schedule:
                while packet_index<len(schedule) and now>=start+schedule[packet_index]['atMs']/1000:
                    packet=schedule[packet_index];packet_index+=1
                    if packet['finalize']:
                        ws.send({'type':'utterance_finalize','sessionId':config['sessionId'],'utteranceId':config['utteranceId'],'endedAt':int(time.time()*1000)})
                    else:
                        ws.send({'type':'utterance','sessionId':config['sessionId'],'utteranceId':config['utteranceId'],'provider':'deepseek','append':packet['append'],'finalize':False,'endedAt':int(time.time()*1000),'audio':packet['audio']})
            elif offset<len(pcm) and now>=start+(min(offset+1024,len(pcm)))/32000:
                block=pcm[offset:offset+1024];upper=offset+len(block)
                if offset<config['lastVoiceSample']*2<=upper:last_voice=now-(upper-config['lastVoiceSample']*2)/32000
                ws.send({'type':'utterance','sessionId':config['sessionId'],'utteranceId':config['utteranceId'],'provider':'deepseek','append':offset>0,'finalize':False,'endedAt':int(time.time()*1000),'audio':base64.b64encode(block).decode()});offset=upper
                if offset==len(pcm):ws.send({'type':'utterance_finalize','sessionId':config['sessionId'],'utteranceId':config['utteranceId'],'endedAt':int(time.time()*1000)})
            for message in ws.poll():
                event({**message,'audio':'[PCM]' if message.get('audio') else None})
                if message['type']=='error':raise RuntimeError('product voice error')
                if message['type']=='audio':
                    response=message['responseId'];data=base64.b64decode(message['audio']);output.write(data);first_pcm=first_pcm or time.perf_counter()
                    segment=message.get('segmentSequence',0)
                    if segment not in seen_segments:
                        nonzero=next((i//2 for i in range(0,len(data)-1,2) if data[i:i+2]!=b'\x00\x00'),None)
                        if nonzero is not None:
                            seen_segments.add(segment);segment_pending.append({'segmentSequence':segment,'frame':audio.frames+nonzero})
                    audio.append(data,message['sequence'])
                if message['type']=='response_end':end=True
                if message['type']=='transcript' and message.get('role')=='assistant' and message.get('final'):result['answer']=message.get('text');completed=True
            played,progress=audio.poll()
            if response:
                for item in list(segment_pending):
                    if played>item['frame'] and last_voice is not None:
                        head={'segmentSequence':item['segmentSequence'],'deviceE2eMeasuredMs':(time.perf_counter()-last_voice)*1000}
                        result['segmentHeads'].append(head);event({'type':'segment_actual_head','responseId':response,**head});segment_pending.remove(item)
                for item in progress:ws.send({'type':'playback_progress','responseId':response,**item})
                if not first_head and audio.first_signal is not None and played>audio.first_signal:
                    first_head=True
                    if last_voice is None:raise RuntimeError('missing input voice clock')
                    result['deviceE2eMeasuredMs']=(time.perf_counter()-last_voice)*1000
                    event({'type':'first_actual_head','responseId':response,'deviceE2eMeasuredMs':result['deviceE2eMeasuredMs']})
                    ws.send({'type':'playback_started','responseId':response,'clientSpeechEndToPlaybackMs':result['deviceE2eMeasuredMs'],'clientPlaybackEvidence':'device-playback-head'})
                if end and played>=audio.frames:
                    ws.send({'type':'playback_complete','responseId':response});end=False
            if completed:
                result['serverPcmDiagnosticMs']=(first_pcm-last_voice)*1000 if first_pcm and last_voice else None
                if not first_head:raise RuntimeError('no nonzero answer audio played')
                break
            time.sleep(.005)
        else:raise TimeoutError('turn deadline')
    except Exception as exc:result['failure']=type(exc).__name__
    finally:
        if output:output.close()
        if audio:audio.close()
        if ws:ws.close()
        (out/'probe-result.json').write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding='utf8')
        (out/'probe-events.json').write_text(json.dumps(events,ensure_ascii=False),encoding='utf8')
    return 1 if result['failure'] else 0

if __name__=='__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    parser=argparse.ArgumentParser();parser.add_argument('--ws-run',required=True)
    options=parser.parse_args();sys.exit(run(json.loads(Path(options.ws_run).read_text(encoding='utf8'))))
