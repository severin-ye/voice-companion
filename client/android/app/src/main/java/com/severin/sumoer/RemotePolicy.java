package com.severin.sumoer;

import java.net.URI;
import java.util.*;

/** Closed, Android-independent input policy. Values admitted here need no TOML escaping. */
public final class RemotePolicy {
    private RemotePolicy() { }
    private static final Set<String> PEERS = new HashSet<>(Arrays.asList("tcp://public.easytier.cn:11010", "tcp://us01.225284.xyz:11010"));
    public static Spec parse(String origin, String name, String secret, List<?> peers) {
        try {
            URI u = new URI(origin);
            if (!"https".equals(u.getScheme()) || !"10.144.144.1".equals(u.getHost()) || u.getPort()<1 || u.getPort()>65535 || u.getRawUserInfo()!=null || u.getRawQuery()!=null || u.getRawFragment()!=null || (u.getRawPath()!=null && !u.getRawPath().isEmpty())) throw new IllegalArgumentException();
            if (name==null || !name.matches("sumoer-[0-9a-f]{32}") || secret==null || !secret.matches("[A-Za-z0-9_-]{32,256}")) throw new IllegalArgumentException();
            if (peers==null || peers.isEmpty() || peers.size()>2) throw new IllegalArgumentException();
            ArrayList<String> validated=new ArrayList<>();
            for(Object peer:peers) { if (!(peer instanceof String) || !PEERS.contains(peer) || validated.contains(peer)) throw new IllegalArgumentException(); validated.add((String)peer); }
            return new Spec("https://10.144.144.1"+(u.getPort()==443?"":":"+u.getPort()),name,secret,validated,u.getPort());
        } catch(Exception e) { throw new IllegalArgumentException("远程配对参数无效"); }
    }
    public static final class Spec {
        public final String origin,networkName,networkSecret;
        public final List<String> peers;
        public final int port;
        private Spec(String o,String n,String s,List<String> p,int port) { origin=o;networkName=n;networkSecret=s;peers=Collections.unmodifiableList(p);this.port=port; }
        public boolean same(Spec other) { return origin.equals(other.origin) && networkName.equals(other.networkName) && networkSecret.equals(other.networkSecret) && peers.equals(other.peers); }
        public String config(int localPort) {
            if(localPort<1 || localPort>65535) throw new IllegalArgumentException();
            StringBuilder c=new StringBuilder("ipv4 = \"10.144.144.2\"\ndhcp = false\nlisteners = []\nexit_nodes = []\ntcp_whitelist = [\"0\"]\nudp_whitelist = [\"0\"]\n");
            c.append("[network_identity]\nnetwork_name = \"").append(networkName).append("\"\nnetwork_secret = \"").append(networkSecret).append("\"\n");
            for(String peer:peers) c.append("[[peer]]\nuri = \"").append(peer).append("\"\n");
            c.append("[[port_forward]]\nproto = \"tcp\"\nbind_addr = \"127.0.0.1:").append(localPort).append("\"\ndst_addr = \"10.144.144.1:").append(port).append("\"\n");
            return c.append("[flags]\nno_tun = true\nbind_device = false\nprivate_mode = true\nenable_exit_node = false\nrelay_network_whitelist = \"\"\n").toString();
        }
    }
}
