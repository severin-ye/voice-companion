# Pigeon/JNI looks these up by their original JVM descriptors from Dart.
# R8 otherwise renames kotlin.coroutines.Continuation while keeping registrar
# class names, producing NoSuchMethodError only in the signed release app.
-keep,includedescriptorclasses class io.flutter.plugins.sharedpreferences.** { *; }
-keep interface kotlin.coroutines.Continuation { *; }
# JNI's Kotlin suspend adapter also finds these classes/members by string.
-keep,includedescriptorclasses class kotlin.coroutines.** { *; }
-keep,includedescriptorclasses interface kotlin.coroutines.** { *; }
-keep class kotlin.Unit { *; }
-keep class kotlin.Result** { *; }
# ONNX Runtime JNI resolves TensorInfo, enums and value wrappers by JVM name
# and constructor descriptor when returning model outputs to Java.
-keep class ai.onnxruntime.** { *; }
# The signed overlay-upgrade harness exercises the real persisted connection
# boundary without a test-only entry point in the application or microphone use.
-keep class com.severin.sumoer.ConnectionRuntime {
    static java.util.Map snapshot(android.content.Context);
    static java.util.Map restore(android.content.Context,long);
    static long authorizePrepare();
    static void stop(android.content.Context,java.lang.String);
}
