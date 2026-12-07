package com.severin.sumoer.testing;

import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONObject;

/** Controlled emulator-only upgrade acceptance; no UI clicks or audio access. */
public final class PairingUpgradeInstrumentation extends Instrumentation {
    private static final String ID="12345678-1234-1234-1234-123456789abc";
    private static final String KEY="c".repeat(43), TOKEN="a".repeat(43);
    private Bundle args;
    @Override public void onCreate(Bundle arguments){super.onCreate(arguments);args=arguments;start();}
    @Override public void onStart(){
        Bundle result=new Bundle();
        try {
            Context c=getTargetContext();
            if("seed".equals(args.getString("step")))seed(c);else recover(c);
            result.putString("result","PASS");finish(-1,result);
        }catch(Throwable e){result.putString("result","FAIL: "+e.getClass().getSimpleName()+": "+e.getMessage());finish(0,result);}
    }
    private static void check(boolean value,String why){if(!value)throw new AssertionError(why);}
    private static SecretKey key()throws Exception{
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");store.load(null);
        if(store.containsAlias("sumoer.call.credentials.v1"))return (SecretKey)store.getKey("sumoer.call.credentials.v1",null);
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder("sumoer.call.credentials.v1",KeyProperties.PURPOSE_ENCRYPT|KeyProperties.PURPOSE_DECRYPT).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }
    private static String encrypt(String text,String aad)throws Exception{
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.ENCRYPT_MODE,key());cipher.updateAAD(aad.getBytes(StandardCharsets.UTF_8));
        return Base64.encodeToString(cipher.getIV(),Base64.NO_WRAP)+":"+Base64.encodeToString(cipher.doFinal(text.getBytes(StandardCharsets.UTF_8)),Base64.NO_WRAP);
    }
    private static JSONObject saved(Context c)throws Exception{
        String[] parts=c.getSharedPreferences("connection_credentials",0).getString("pair","").split(":",2);
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");cipher.init(Cipher.DECRYPT_MODE,key(),new GCMParameterSpec(128,Base64.decode(parts[0],Base64.NO_WRAP)));cipher.updateAAD("sumoer.connection.v1".getBytes(StandardCharsets.UTF_8));
        return new JSONObject(new String(cipher.doFinal(Base64.decode(parts[1],Base64.NO_WRAP)),StandardCharsets.UTF_8));
    }
    private void seed(Context c)throws Exception{
        check(c.getPackageManager().getPackageInfo(c.getPackageName(),0).versionName.equals(args.getString("priorVersion","11.0.2")),"seed must run in actual prior release");
        JSONObject config=new JSONObject().put("origin","https://10.144.144.1:8443").put("token",TOKEN).put("certificateSha256",args.getString("pin")).put("lanOrigins",new JSONArray().put("https://10.0.2.2:"+args.getString("port")));
        JSONObject value=new JSONObject().put("config",config).put("deviceId",ID).put("deviceKey",KEY);
        check(c.getSharedPreferences("connection_credentials",0).edit().putString("pair",encrypt(value.toString(),"sumoer.connection.v1")).commit(),"legacy persistence");
        check(c.getSharedPreferences("connection_control",0).edit().putBoolean("suspended",false).commit(),"legacy standby");
        // Deliberately obsolete Flutter copy: native authoritative endpoints must win.
        config.put("lanOrigins",new JSONArray().put("https://10.0.2.2:1"));
        String raw="sumoer-connect-v1:"+Base64.encodeToString(config.toString().getBytes(StandardCharsets.UTF_8),Base64.URL_SAFE|Base64.NO_WRAP|Base64.NO_PADDING);
        String[] encrypted=encrypt(raw,"sumoer.client.v1:remoteCredential").split(":",2);
        byte[] iv=Base64.decode(encrypted[0],Base64.NO_WRAP),body=Base64.decode(encrypted[1],Base64.NO_WRAP),combined=new byte[iv.length+body.length];System.arraycopy(iv,0,combined,0,iv.length);System.arraycopy(body,0,combined,iv.length,body.length);
        check(c.getSharedPreferences("FlutterSharedPreferences",0).edit().putString("flutter.secure.remoteCredential",Base64.encodeToString(combined,Base64.NO_WRAP)).commit(),"legacy Flutter persistence");
        assertIdentity(c);
    }
    private static Object call(String name,Class<?>[] types,Object... values)throws Exception{
        Method method=Class.forName("com.severin.sumoer.ConnectionRuntime").getDeclaredMethod(name,types);method.setAccessible(true);return method.invoke(null,values);
    }
    @SuppressWarnings("unchecked") private Map<String,Object> snapshot(Context c)throws Exception{return (Map<String,Object>)call("snapshot",new Class<?>[]{Context.class},c);}
    private static void assertIdentity(Context c)throws Exception{JSONObject s=saved(c);check(ID.equals(s.getString("deviceId"))&&KEY.equals(s.getString("deviceKey")),"identity/key changed across overlay or recovery");}
    private void recover(Context c)throws Exception{
        check(!c.getPackageManager().getPackageInfo(c.getPackageName(),0).versionName.equals(args.getString("priorVersion","11.0.2")),"candidate overlay missing");
        assertIdentity(c);check(Boolean.TRUE.equals(snapshot(c).get("hasPairing")),"saved pairing hidden before recovery");
        // Shell grants only FGS test eligibility, never recording or audio permissions.
        getUiAutomation().adoptShellPermissionIdentity("android.permission.START_FOREGROUND_SERVICES_FROM_BACKGROUND");
        long permit=((Number)call("authorizePrepare",new Class<?>[]{})).longValue();
        long start=System.currentTimeMillis();
        Object initial=call("restore",new Class<?>[]{Context.class,long.class},c,permit);
        check(System.currentTimeMillis()-start<5000,"offline restore blocked caller");
        check(initial instanceof Map&&Boolean.TRUE.equals(((Map<?,?>)initial).get("hasPairing")),"offline restore lost pairing");
        check(!Boolean.TRUE.equals(((Map<?,?>)initial).get("selected")),"fixture was not offline initially");
        Bundle progress=new Bundle();progress.putString("phase","offline-pair-retained");sendStatus(1,progress);
        long deadline=System.currentTimeMillis()+110000;Map<String,Object> state;
        do{Thread.sleep(300);state=snapshot(c);}while(!Boolean.TRUE.equals(state.get("selected"))&&System.currentTimeMillis()<deadline);
        check(Boolean.TRUE.equals(state.get("selected")),"PC returned but saved pair did not reconnect");assertIdentity(c);
        check(saved(c).getJSONObject("config").getJSONArray("lanOrigins").getString(0).endsWith(":"+args.getString("port")),"stale Flutter endpoint overwrote native config");
        call("stop",new Class<?>[]{Context.class,String.class},c,"silence");Thread.sleep(3000);
        state=snapshot(c);check(!Boolean.TRUE.equals(state.get("running"))&&Boolean.TRUE.equals(state.get("hasPairing")),"silence must stop runtime and retain pairing");
        check(c.getSharedPreferences("connection_control",0).getBoolean("suspended",false),"silence suspension not durable");assertIdentity(c);
        getUiAutomation().dropShellPermissionIdentity();
    }
}
