package com.severin.sumoer.voice;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;

/** Flushed, atomic call journal; Android-independent so real disk reopen is tested. */
final class RecoveryJournal {
    private final File file;
    private final long maxBytes;
    private long logicalBytes,siblingBytes;
    private LinkedHashMap<String,String> values=new LinkedHashMap<>();
    RecoveryJournal(File file,long maxBytes) {
        this.file=file;this.maxBytes=maxBytes;
        if(file.exists())try(RandomAccessFile in=new RandomAccessFile(file,"rw")) {
            if(in.readInt()!=0x53564a31)throw new IOException("Invalid voice journal");
            int count=in.readInt();if(count<0 || count>100000)throw new IOException("Invalid journal count");
            for(int i=0;i<count;i++)values.put(read(in),read(in));
            long valid=in.getFilePointer();
            while(in.getFilePointer()<in.length())try{
                if(in.readInt()!=0x54584e31)throw new IOException("Invalid voice transaction");
                int n=in.readInt();if(n<0||n>100000)throw new IOException("Invalid transaction count");Map<String,String> changes=new LinkedHashMap<>();
                for(int i=0;i<n;i++){String key=read(in);changes.put(key,in.readBoolean()?read(in):null);}
                for(Map.Entry<String,String> e:changes.entrySet()){if(e.getValue()==null)values.remove(e.getKey());else values.put(e.getKey(),e.getValue());}
                valid=in.getFilePointer();
            }catch(EOFException incomplete){in.setLength(valid);break;}
        }catch(IOException e){throw new IllegalStateException("语音恢复记录读取失败，原文件已保留",e);}
        if(!values.containsKey("prefix")){values.put("prefix",UUID.randomUUID().toString());values.put("next","0");}
        for(Map.Entry<String,String> e:values.entrySet())logicalBytes+=size(e.getKey())+size(e.getValue());
        File[] siblings=file.getParentFile().listFiles();if(!file.getName().equals("active.bin")&&siblings!=null)for(File sibling:siblings){
            if(!sibling.isFile()||sibling.equals(file)||!sibling.getName().endsWith(".bin")||sibling.getName().equals("active.bin"))continue;
            try{RecoveryJournal old=new RecoveryJournal(sibling,maxBytes,true);boolean raw=false;for(String value:old.entries("out/").values())if(value.contains("\"type\":\"utterance\"")||value.contains("\"type\":\"utterance_finalize\""))raw=true;if("true".equals(old.get("ended"))&&!raw&&sibling.delete())continue;
                // Capacity covers live entries, not acknowledged transaction history.
                for(Map.Entry<String,String> e:old.values.entrySet())siblingBytes+=size(e.getKey())+size(e.getValue());
                continue;
            }catch(RuntimeException ignored){}
            siblingBytes+=sibling.length();
        }
    }
    private RecoveryJournal(File file,long maxBytes,boolean inspection){this.file=file;this.maxBytes=maxBytes;try(RandomAccessFile in=new RandomAccessFile(file,"r")){if(in.readInt()!=0x53564a31)throw new IOException();int count=in.readInt();if(count<0||count>100000)throw new IOException("Invalid journal count");for(int i=0;i<count;i++)values.put(read(in),read(in));while(in.getFilePointer()<in.length()){if(in.readInt()!=0x54584e31)throw new IOException();int n=in.readInt();if(n<0||n>100000)throw new IOException("Invalid transaction count");Map<String,String> changes=new LinkedHashMap<>();for(int i=0;i<n;i++){String key=read(in);changes.put(key,in.readBoolean()?read(in):null);}for(Map.Entry<String,String> e:changes.entrySet()){if(e.getValue()==null)values.remove(e.getKey());else values.put(e.getKey(),e.getValue());}}}catch(IOException e){throw new IllegalStateException(e);}}
    private static int size(String value){return value==null?0:value.getBytes(StandardCharsets.UTF_8).length+4;}

    private static String read(DataInput in)throws IOException{int n=in.readInt();if(n<0 || n>128*1024*1024)throw new IOException("Invalid journal field");byte[] b=new byte[n];in.readFully(b);return new String(b,StandardCharsets.UTF_8);}
    private static void write(DataOutput out,String s)throws IOException{byte[] b=s.getBytes(StandardCharsets.UTF_8);out.writeInt(b.length);out.write(b);}
    synchronized String get(String key){return values.get(key);}
    synchronized Map<String,String> entries(String prefix){Map<String,String> result=new LinkedHashMap<>();for(Map.Entry<String,String> e:values.entrySet())if(e.getKey().startsWith(prefix))result.put(e.getKey(),e.getValue());return result;}
    synchronized void put(String key,String value){LinkedHashMap<String,String> next=new LinkedHashMap<>(values);if(value==null)next.remove(key);else next.put(key,value);save(next);}
    synchronized void putAll(Map<String,String> changes){LinkedHashMap<String,String> next=new LinkedHashMap<>(values);for(Map.Entry<String,String> e:changes.entrySet()){if(e.getValue()==null)next.remove(e.getKey());else next.put(e.getKey(),e.getValue());}save(next);}
    synchronized void removeKeys(Collection<String> keys){LinkedHashMap<String,String> next=new LinkedHashMap<>(values);for(String key:keys)next.remove(key);save(next);}
    synchronized String nextId(){LinkedHashMap<String,String> next=new LinkedHashMap<>(values);long n=Long.parseLong(next.get("next"));next.put("next",Long.toString(n+1));save(next);return next.get("prefix")+":"+n;}
    private void save(LinkedHashMap<String,String> next){
        try{
            Map<String,String> changes=new LinkedHashMap<>();long delta=0;
            Set<String> keys=new HashSet<>(values.keySet());keys.addAll(next.keySet());
            for(String key:keys)if(!Objects.equals(values.get(key),next.get(key))){changes.put(key,next.get(key));delta+=size(next.get(key))-size(values.get(key));if(!values.containsKey(key))delta+=size(key);if(!next.containsKey(key))delta-=size(key);}
            if(delta>0&&logicalBytes+delta+siblingBytes>maxBytes)throw new IOException("Voice recovery cache full");
            File parent=file.getParentFile();if(!parent.isDirectory()&&!parent.mkdirs())throw new IOException("Cannot create voice journal directory");
            boolean snapshot=!file.exists()||file.length()>maxBytes*2;
            ByteArrayOutputStream bytes=new ByteArrayOutputStream();try(DataOutputStream out=new DataOutputStream(bytes)){
                out.writeInt(snapshot?0x53564a31:0x54584e31);Map<String,String> entries=snapshot?next:changes;out.writeInt(entries.size());
                for(Map.Entry<String,String> e:entries.entrySet()){write(out,e.getKey());if(!snapshot)out.writeBoolean(e.getValue()!=null);if(e.getValue()!=null)write(out,e.getValue());}
            }
            File target=snapshot?new File(file.getPath()+".tmp"):file;
            long committedLength=snapshot?0:file.length();
            try(FileOutputStream out=new FileOutputStream(target,!snapshot)){bytes.writeTo(out);out.getFD().sync();}catch(IOException failed){if(!snapshot)try(RandomAccessFile rollback=new RandomAccessFile(file,"rw")){rollback.setLength(committedLength);rollback.getFD().sync();}throw failed;}
            if(snapshot)try{Files.move(target.toPath(),file.toPath(),StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);}catch(AtomicMoveNotSupportedException e){Files.move(target.toPath(),file.toPath(),StandardCopyOption.REPLACE_EXISTING);}
            values=next;logicalBytes+=delta;
        }catch(IOException e){throw new IllegalStateException("语音恢复记录无法保存或缓存已满；已保存的内容仍保留",e);}
    }
}
