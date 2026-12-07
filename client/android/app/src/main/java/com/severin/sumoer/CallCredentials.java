package com.severin.sumoer;

import android.content.Context;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import org.json.JSONObject;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** Private origin-scoped authentication for the service and process-restarted end-sync job. */
final class CallCredentials {
    private static final String ALIAS = "sumoer.call.credentials.v1";
    static synchronized SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore"); store.load(null);
        if (store.containsAlias(ALIAS)) return (SecretKey) store.getKey(ALIAS, null);
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    private static String slot(String origin) throws Exception {
        return Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(origin.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
    }
    static synchronized void put(Context context, String source, String cookie, String pin) throws Exception {
        String origin = OriginPolicy.origin(source);
        validateCookie(cookie);
        if (LanTlsPolicy.hasPin(pin)) LanTlsPolicy.validate(origin,pin);
        String plaintext=new JSONObject().put("origin",origin).put("cookie",cookie).put("certificateSha256",pin==null?"":pin).toString();
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD(origin.getBytes(StandardCharsets.UTF_8));
        String value = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":" +
            Base64.encodeToString(cipher.doFinal(plaintext.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        if (!context.getSharedPreferences("call_credentials", Context.MODE_PRIVATE).edit().putString(slot(origin), value).commit())
            throw new IllegalStateException("Unable to persist call credentials");
    }
    static void validateCookie(String cookie) {
        if (cookie == null || cookie.isEmpty() || cookie.length() > 16384 || cookie.indexOf('\r') >= 0 || cookie.indexOf('\n') >= 0)
            throw new IllegalArgumentException("请重新配对服务");
    }
    static synchronized JSONObject get(Context context, String source) throws Exception {
        String origin = OriginPolicy.origin(source);
        String value = context.getSharedPreferences("call_credentials", Context.MODE_PRIVATE).getString(slot(origin), null);
        if (value == null) return null;
        String[] pieces = value.split(":", 2);
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(pieces[0], Base64.NO_WRAP)));
        cipher.updateAAD(origin.getBytes(StandardCharsets.UTF_8));
        String plaintext=new String(cipher.doFinal(Base64.decode(pieces[1], Base64.NO_WRAP)), StandardCharsets.UTF_8);
        // Previous public-HTTPS credentials contained just the cookie.
        JSONObject result=plaintext.startsWith("{")?new JSONObject(plaintext):new JSONObject().put("origin",origin).put("cookie",plaintext).put("certificateSha256","");
        if (!origin.equals(result.getString("origin"))) throw new IllegalArgumentException("Credential origin mismatch");
        validateCookie(result.getString("cookie"));
        String pin=result.optString("certificateSha256");
        if (LanTlsPolicy.hasPin(pin)) LanTlsPolicy.validate(origin,pin);
        return result;
    }
}
