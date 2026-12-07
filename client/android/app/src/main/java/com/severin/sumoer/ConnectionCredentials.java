package com.severin.sumoer;

import android.content.Context;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/** Full pairing and enrolled identity use the existing non-exportable keystore key. */
final class ConnectionCredentials {
    private static final byte[] AAD="sumoer.connection.v1".getBytes(StandardCharsets.UTF_8);
    static synchronized JSONObject get(Context context) throws Exception {
        String value=context.getSharedPreferences("connection_credentials",0).getString("pair",null);if(value==null)return null;
        String[] p=value.split(":",2);if(p.length!=2)throw new IllegalArgumentException();
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.DECRYPT_MODE,CallCredentials.key(),new GCMParameterSpec(128,Base64.decode(p[0],Base64.NO_WRAP)));c.updateAAD(AAD);
        return new JSONObject(new String(c.doFinal(Base64.decode(p[1],Base64.NO_WRAP)),StandardCharsets.UTF_8));
    }
    static synchronized void put(Context context,JSONObject value) throws Exception {
        Cipher c=Cipher.getInstance("AES/GCM/NoPadding");c.init(Cipher.ENCRYPT_MODE,CallCredentials.key());c.updateAAD(AAD);
        String encrypted=Base64.encodeToString(c.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(c.doFinal(value.toString().getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
        if(!context.getSharedPreferences("connection_credentials",0).edit().putString("pair",encrypted).commit())throw new IllegalStateException("Pairing persistence failed");
    }
}
