package com.severin.sumoer;
import org.junit.Test;
import java.util.*;
import static org.junit.Assert.*;
public class ConnectionPolicyTest {
 private Map<String,Object> valid(){Map<String,Object> m=new HashMap<>();m.put("origin",ConnectionPolicy.ORIGIN);m.put("token","a".repeat(43));m.put("certificateSha256","a".repeat(64));m.put("lanOrigins",Arrays.asList("https://192.168.1.20:49582"));return m;}
 @Test public void preservesLogicalAuthorityWithDifferentLanPort(){ConnectionPolicy p=new ConnectionPolicy(valid());assertEquals(49582,p.lan.get(0).getPort());assertEquals(ConnectionPolicy.ORIGIN,p.config.get("origin"));}
 @Test public void rejectsPublicLanAndSecretsAndUnknownFields(){for(String s:Arrays.asList("http://192.168.1.20:80","https://8.8.8.8:8443","https://192.168.999.1:8443","https://user@192.168.1.2:8443","https://192.168.1.2:8443/path")){Map<String,Object> m=valid();m.put("lanOrigins",Arrays.asList(s));try{new ConnectionPolicy(m);fail(s);}catch(IllegalArgumentException expected){}}Map<String,Object> m=valid();m.put("token","bad\r\n");try{new ConnectionPolicy(m);fail();}catch(IllegalArgumentException expected){}m=valid();m.put("scan",true);try{new ConnectionPolicy(m);fail();}catch(IllegalArgumentException expected){}}
 @Test public void acceptsOnlyFrozenBluetoothProtocol(){Map<String,Object> m=valid();Map<String,Object>b=new HashMap<>();b.put("address","AA:BB:CC:DD:EE:FF");b.put("serviceUuid",ConnectionPolicy.UUID);b.put("protocolVersion",1);m.put("bluetooth",b);assertEquals("AA:BB:CC:DD:EE:FF",new ConnectionPolicy(m).address);b.put("protocolVersion",2);try{new ConnectionPolicy(m);fail();}catch(IllegalArgumentException expected){}}
}
