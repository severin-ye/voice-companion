package com.severin.sumoer.voice;

import android.content.Context;
import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;
import java.io.InputStream;
import java.io.ByteArrayOutputStream;
import java.nio.FloatBuffer;
import java.nio.LongBuffer;
import java.util.Map;
import java.util.HashMap;

/** Silero v6 recurrent state and 64-sample context, scoped to one microphone connection. */
final class SileroVad implements AutoCloseable {
    private final OrtEnvironment env = OrtEnvironment.getEnvironment();
    private final OrtSession session;
    private float[] state = new float[256], context = new float[64];
    SileroVad(Context context) throws Exception {
        try (InputStream in = context.getAssets().open("voice-vad/silero_vad_v6.onnx");
             OrtSession.SessionOptions options = new OrtSession.SessionOptions()) {
            options.setIntraOpNumThreads(1); options.setInterOpNumThreads(1);
            ByteArrayOutputStream out=new ByteArrayOutputStream(); byte[] bytes=new byte[8192]; int count;
            while ((count=in.read(bytes))!=-1) out.write(bytes,0,count);
            session = env.createSession(out.toByteArray(), options);
        }
    }
    float probability(short[] pcm) throws Exception {
        float[] input = new float[576];
        System.arraycopy(context, 0, input, 0, 64);
        for (int i = 0; i < 512; i++) input[i + 64] = pcm[i] / 32768f;
        try (OnnxTensor x = OnnxTensor.createTensor(env, FloatBuffer.wrap(input), new long[]{1,576});
             OnnxTensor s = OnnxTensor.createTensor(env, FloatBuffer.wrap(state), new long[]{2,1,128});
             OnnxTensor sr = OnnxTensor.createTensor(env, LongBuffer.wrap(new long[]{16000}), new long[]{1})) {
            Map<String,OnnxTensor> inputs=new HashMap<>(); inputs.put("input",x); inputs.put("state",s); inputs.put("sr",sr);
            try (OrtSession.Result result = session.run(inputs)) {
            float probability = ((OnnxTensor)result.get("output").orElseThrow(()->new IllegalStateException("Missing VAD output"))).getFloatBuffer().get(0);
            ((OnnxTensor)result.get("stateN").orElseThrow(()->new IllegalStateException("Missing VAD state"))).getFloatBuffer().get(state);
            System.arraycopy(input, 512, context, 0, 64);
            if (!Float.isFinite(probability) || probability < 0 || probability > 1) throw new IllegalStateException("Invalid VAD result");
            return probability;
            }
        }
    }
    void reset() { state = new float[256]; context = new float[64]; }
    @Override public void close() throws Exception { session.close(); }
}
