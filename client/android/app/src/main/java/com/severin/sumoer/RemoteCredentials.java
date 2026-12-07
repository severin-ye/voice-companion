package com.severin.sumoer;

import android.content.Context;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import java.util.*;
import org.json.*;

/** Separately encrypted remote pairing; neither secrets nor cookies enter plaintext preferences. */
final class RemoteCredentials {
    private static String slot(String origin) throws Exception { return Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(origin.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP); }
    static synchronized void put(Context context,RemotePolicy.Spec spec) throws Exception {
        JSONObject plain=new JSONObject().put("origin",spec.origin).put("networkName",spec.networkName).put("networkSecret",spec.networkSecret).put("peers",new JSONArray(spec.peers));
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE,CallCredentials.key()); cipher.updateAAD(spec.origin.getBytes(StandardCharsets.UTF_8));
        String value=Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(cipher.doFinal(plain.toString().getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
        if(!context.getSharedPreferences("remote_credentials",Context.MODE_PRIVATE).edit().putString(slot(spec.origin),value).commit()) throw new IllegalStateException("Unable to persist remote pairing");
    }
    static synchronized RemotePolicy.Spec get(Context context,String origin) throws Exception {
        String value=context.getSharedPreferences("remote_credentials",Context.MODE_PRIVATE).getString(slot(origin),null);
        if(value==null) return null;
        String[] pieces=value.split(":",2); if(pieces.length!=2) throw new IllegalArgumentException();
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,CallCredentials.key(),new GCMParameterSpec(128,Base64.decode(pieces[0],Base64.NO_WRAP)));cipher.updateAAD(origin.getBytes(StandardCharsets.UTF_8));
        JSONObject plain=new JSONObject(new String(cipher.doFinal(Base64.decode(pieces[1],Base64.NO_WRAP)),StandardCharsets.UTF_8));
        if(!origin.equals(plain.getString("origin"))) throw new IllegalArgumentException();
        List<String> peers=new ArrayList<>();JSONArray array=plain.getJSONArray("peers");for(int i=0;i<array.length();i++)peers.add(array.getString(i));
        return RemotePolicy.parse(java.net.URI.create(origin).getPort()==-1?origin+":443":origin,plain.getString("networkName"),plain.getString("networkSecret"),peers);
    }
}
