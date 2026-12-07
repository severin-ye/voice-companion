package com.severin.sumoer;

import java.net.URI;
import java.util.*;

final class ConnectionPolicy {
    static final String ORIGIN="https://10.144.144.1:8443";
    static final String UUID="f67a5b3e-8a66-4d8f-9f1b-1fe3256983a1";
    final Map<String,Object> config;
    final String token,pin,address;
    final List<URI> lan=new ArrayList<>();
    final RemotePolicy.Spec remote;
    ConnectionPolicy(Map<?,?> input) {
        if(input==null || input.size()>6 || !ORIGIN.equals(input.get("origin"))) throw new IllegalArgumentException("Invalid logical origin");
        for(Object key:input.keySet()) if(!Arrays.asList("origin","token","certificateSha256","lanOrigins","bluetooth","remote").contains(key))throw new IllegalArgumentException("Unknown connection field");
        token=string(input.get("token"));pin=string(input.get("certificateSha256")).toLowerCase(Locale.ROOT);
        if(!token.matches("[A-Za-z0-9_-]{43}") || !pin.matches("[a-fA-F0-9]{64}"))throw new IllegalArgumentException("Invalid pairing");
        Object list=input.get("lanOrigins");if(!(list instanceof List) || ((List<?>)list).size()>16)throw new IllegalArgumentException("Invalid LAN routes");
        for(Object value:(List<?>)list) {
            URI uri=URI.create(string(value));String host=uri.getHost();
            if(!"https".equals(uri.getScheme()) || uri.getPort()<1 || uri.getPort()>65535 || uri.getRawUserInfo()!=null || uri.getRawQuery()!=null || uri.getRawFragment()!=null || (uri.getRawPath()!=null&&!uri.getRawPath().isEmpty()) || !privateV4(host) || "10.144.144.1".equals(host))throw new IllegalArgumentException("Invalid LAN route");
            LanTlsPolicy.validate(uri.toString(),pin);
            if(lan.contains(uri))throw new IllegalArgumentException("Duplicate LAN route");lan.add(uri);
        }
        Object bt=input.get("bluetooth");String mac=null;
        if(bt!=null) {
            if(!(bt instanceof Map))throw new IllegalArgumentException();Map<?,?> b=(Map<?,?>)bt;
            if(b.size()!=3 || !UUID.equals(b.get("serviceUuid")) || !(b.get("protocolVersion") instanceof Number) || ((Number)b.get("protocolVersion")).doubleValue()!=1)throw new IllegalArgumentException("Invalid Bluetooth protocol");
            mac=string(b.get("address"));if(!mac.matches("(?i)[0-9a-f]{2}(:[0-9a-f]{2}){5}"))throw new IllegalArgumentException("Invalid Bluetooth address");
        }
        address=mac;
        Object r=input.get("remote");RemotePolicy.Spec parsed=null;
        if(r!=null) { if(!(r instanceof Map))throw new IllegalArgumentException();Map<?,?> m=(Map<?,?>)r;if(m.size()!=4)throw new IllegalArgumentException();parsed=RemotePolicy.parse(string(m.get("origin")),string(m.get("networkName")),string(m.get("networkSecret")),(List<?>)m.get("peers")); }
        remote=parsed;
        if(address==null && lan.isEmpty() && remote==null)throw new IllegalArgumentException("No transport");
        config=new HashMap<>();for(Map.Entry<?,?> e:input.entrySet())config.put((String)e.getKey(),e.getValue());config.put("certificateSha256",pin);
    }
    static ConnectionPolicy authoritative(ConnectionPolicy requested,ConnectionPolicy saved) {
        if(saved==null||!saved.pin.equalsIgnoreCase(requested.pin))return requested;
        List<String> routes=new ArrayList<>();for(URI endpoint:saved.lan)routes.add(endpoint.toString());
        for(URI endpoint:requested.lan)if(routes.size()<16&&!routes.contains(endpoint.toString()))routes.add(endpoint.toString());
        if(routes.size()==saved.lan.size())return saved;
        Map<String,Object> merged=new HashMap<>(saved.config);merged.put("lanOrigins",routes);return new ConnectionPolicy(merged);
    }
    ConnectionPolicy verifiedBootstrap(String candidate,boolean verified) {
        if(!verified||candidate==null||candidate.equals(token))return this;
        Map<String,Object> updated=new HashMap<>(config);updated.put("token",candidate);return new ConnectionPolicy(updated);
    }
    static String string(Object value) { if(!(value instanceof String))throw new IllegalArgumentException();return (String)value; }
    private static boolean privateV4(String host) {
        if(host==null || !host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}"))return false;
        String[] p=host.split("\\.");int[] n=new int[4];for(int i=0;i<4;i++){n[i]=Integer.parseInt(p[i]);if(n[i]>255)return false;}
        return n[0]==10 || (n[0]==192&&n[1]==168) || (n[0]==172&&n[1]>=16&&n[1]<=31);
    }
}
