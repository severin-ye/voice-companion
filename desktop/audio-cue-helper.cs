using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Text.RegularExpressions;

[ComImport,Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class DeviceEnumerator {}
[ComImport,Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDevices {
 [PreserveSig]int EnumAudioEndpoints(int flow,uint mask,out IntPtr devices);
 [PreserveSig]int GetDefaultAudioEndpoint(int flow,int role,out IDevice device);
 [PreserveSig]int GetDevice([MarshalAs(UnmanagedType.LPWStr)]string id,out IDevice device);
 [PreserveSig]int RegisterEndpointNotificationCallback(IntPtr callback);
 [PreserveSig]int UnregisterEndpointNotificationCallback(IntPtr callback);
}
[ComImport,Guid("D666063F-1587-4E43-81F1-B948E807363F"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDevice {
 [PreserveSig]int Activate(ref Guid iid,uint context,IntPtr parameters,[MarshalAs(UnmanagedType.IUnknown)]out object result);
 [PreserveSig]int OpenPropertyStore(int access,out IntPtr store);
 [PreserveSig]int GetId(out IntPtr id);
 [PreserveSig]int GetState(out uint state);
}
[StructLayout(LayoutKind.Sequential)] struct ClientProperties {
 public uint cbSize;
 [MarshalAs(UnmanagedType.Bool)]public bool offload;
 public int category;
 public int options;
}
[StructLayout(LayoutKind.Sequential,Pack=2)] struct WaveFormat {
 public ushort tag,channels;
 public uint rate,bytesPerSecond;
 public ushort blockAlign,bits,extra;
}
[ComImport,Guid("726778CD-F60A-4eda-82DE-E47610CD78AA"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IClient {
 [PreserveSig]int Initialize(int share,uint flags,long duration,long periodicity,IntPtr format,IntPtr session);
 [PreserveSig]int GetBufferSize(out uint size);
 [PreserveSig]int GetStreamLatency(out long latency);
 [PreserveSig]int GetCurrentPadding(out uint padding);
 [PreserveSig]int IsFormatSupported(int share,IntPtr format,out IntPtr closest);
 [PreserveSig]int GetMixFormat(out IntPtr format);
 [PreserveSig]int GetDevicePeriod(out long normal,out long minimum);
 [PreserveSig]int Start();
 [PreserveSig]int Stop();
 [PreserveSig]int Reset();
 [PreserveSig]int SetEventHandle(IntPtr handle);
 [PreserveSig]int GetService(ref Guid iid,[MarshalAs(UnmanagedType.IUnknown)]out object service);
 [PreserveSig]int IsOffloadCapable(int category,[MarshalAs(UnmanagedType.Bool)]out bool capable);
 [PreserveSig]int SetClientProperties(ref ClientProperties properties);
 [PreserveSig]int GetBufferSizeLimits(IntPtr format,[MarshalAs(UnmanagedType.Bool)]bool events,out long minimum,out long maximum);
}
[ComImport,Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IRender {
 [PreserveSig]int GetBuffer(uint frames,out IntPtr data);
 [PreserveSig]int ReleaseBuffer(uint frames,uint flags);
}
class SumoerCueOutput {
 static readonly object Gate=new object();
 static readonly Dictionary<string,CancellationTokenSource> Active=new Dictionary<string,CancellationTokenSource>();
 static void Emit(string line){lock(Gate){Console.WriteLine(line);Console.Out.Flush();}}
 static byte[] ReadGuid(IntPtr p,int offset){var bytes=new byte[16];Marshal.Copy(IntPtr.Add(p,offset),bytes,0,16);return bytes;}
 static void Ok(int hr){if(hr<0)Marshal.ThrowExceptionForHR(hr);}
 [MTAThread] static int Main(){
  Console.InputEncoding=System.Text.Encoding.UTF8;Console.OutputEncoding=new System.Text.UTF8Encoding(false);Emit("READY");
  string line;
  while((line=Console.ReadLine())!=null){
   if(line=="EXIT")break;
   if(line.Length>220000)continue;
   var fields=line.Split('\t');
   if(fields.Length<2||!Regex.IsMatch(fields[1],"^[A-Za-z0-9_-]{1,100}$"))continue;
   string id=fields[1];
   if(fields[0]=="STOP"){lock(Gate){CancellationTokenSource source;if(Active.TryGetValue(id,out source))source.Cancel();}continue;}
   float gain;
   if(fields[0]!="PLAY"||fields.Length!=4||!float.TryParse(fields[2],System.Globalization.NumberStyles.Float,System.Globalization.CultureInfo.InvariantCulture,out gain)||float.IsNaN(gain)||gain<0||gain>4)continue;
   var cancellation=new CancellationTokenSource();
   lock(Gate){if(Active.Count>=8||Active.ContainsKey(id)){Emit("ERROR\t"+id);continue;}Active.Add(id,cancellation);}
   string encoded=fields[3];float volume=gain;
   Task.Run(()=>{try{Play(Convert.FromBase64String(encoded),volume,cancellation.Token,()=>Emit("START\t"+id));Emit("END\t"+id);}catch{Emit("ERROR\t"+id);}finally{lock(Gate){Active.Remove(id);}cancellation.Dispose();}});
  }
  lock(Gate){foreach(var source in Active.Values)source.Cancel();}
  return 0;
 }
 public static void Play(byte[] bytes,float gain,CancellationToken token,Action onStarted){
  float[] mono;int inputRate;
  using(var stream=new BinaryReader(new MemoryStream(bytes))){
   if(new string(stream.ReadChars(4))!="RIFF")throw new Exception("not WAV");stream.ReadInt32();if(new string(stream.ReadChars(4))!="WAVE")throw new Exception("not WAVE");
   int bits=0,channels=0;inputRate=0;byte[] pcm=null;
   while(stream.BaseStream.Position+8<=stream.BaseStream.Length){
    string name=new string(stream.ReadChars(4));int size=stream.ReadInt32();long end=stream.BaseStream.Position+size;
    if(size<0||end>stream.BaseStream.Length)throw new Exception("invalid WAV");
    if(name=="fmt "){if(stream.ReadUInt16()!=1)throw new Exception("PCM required");channels=stream.ReadUInt16();inputRate=stream.ReadInt32();stream.ReadInt32();stream.ReadUInt16();bits=stream.ReadUInt16();}
    if(name=="data")pcm=stream.ReadBytes(size);
    stream.BaseStream.Position=end+(size%2);
   }
   if(pcm==null||bits!=16||channels<1||channels>8||inputRate<8000||inputRate>192000)throw new Exception("unsupported WAV");
   mono=new float[pcm.Length/2/channels];for(int i=0;i<mono.Length;i++){float v=0;for(int c=0;c<channels;c++)v+=BitConverter.ToInt16(pcm,(i*channels+c)*2)/32768f;mono[i]=v/channels*gain;}
  }
  IDevices devices=null;IDevice device=null;IClient client=null;IRender renderer=null;IntPtr format=IntPtr.Zero;
  try {
   devices=(IDevices)new DeviceEnumerator();Ok(devices.GetDefaultAudioEndpoint(0,1,out device));object value;Guid iid=typeof(IClient).GUID;Ok(device.Activate(ref iid,23,IntPtr.Zero,out value));client=(IClient)value;
   var properties=new ClientProperties{cbSize=(uint)Marshal.SizeOf(typeof(ClientProperties)),offload=false,category=0,options=0};Ok(client.SetClientProperties(ref properties));
   Ok(client.GetMixFormat(out format));var wave=(WaveFormat)Marshal.PtrToStructure(format,typeof(WaveFormat));
   bool floating=wave.tag==3||(wave.tag==65534&&wave.extra>=22&&new Guid(ReadGuid(format,24))==new Guid("00000003-0000-0010-8000-00aa00389b71"));
   if(wave.bits!=32||!floating||wave.channels<1||wave.channels>8||wave.rate<8000||wave.rate>192000)throw new Exception("float32 mix required");
   Ok(client.Initialize(0,0,1000000,0,format,IntPtr.Zero));uint capacity;Ok(client.GetBufferSize(out capacity));iid=typeof(IRender).GUID;Ok(client.GetService(ref iid,out value));renderer=(IRender)value;
   long total=(long)Math.Ceiling(mono.Length*(double)wave.rate/inputRate),offset=0;bool started=false;
   while(offset<total){token.ThrowIfCancellationRequested();uint padding;Ok(client.GetCurrentPadding(out padding));uint count=(uint)Math.Min(total-offset,capacity-padding);if(count==0){Thread.Sleep(2);continue;}
    var samples=new float[count*wave.channels];for(int i=0;i<count;i++){double pos=(offset+i)*(double)inputRate/wave.rate;int lo=(int)pos,hi=Math.Min(lo+1,mono.Length-1);float v=mono[Math.Min(lo,mono.Length-1)]*(1-(float)(pos-lo))+mono[hi]*(float)(pos-lo);for(int c=0;c<wave.channels;c++)samples[i*wave.channels+c]=Math.Max(-1,Math.Min(1,v));}
    IntPtr buffer;Ok(renderer.GetBuffer(count,out buffer));Marshal.Copy(samples,0,buffer,samples.Length);Ok(renderer.ReleaseBuffer(count,0));offset+=count;if(!started){Ok(client.Start());started=true;onStarted();}
   }
   while(true){token.ThrowIfCancellationRequested();uint padding;Ok(client.GetCurrentPadding(out padding));if(padding==0)break;Thread.Sleep(3);}Ok(client.Stop());

  } finally {if(client!=null)try{client.Stop();}catch{} if(format!=IntPtr.Zero)Marshal.FreeCoTaskMem(format);foreach(object value in new object[]{renderer,client,device,devices})if(value!=null&&Marshal.IsComObject(value))Marshal.ReleaseComObject(value);}
 }
}
