import 'dart:async';
import 'dart:io';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'app.dart';
import 'app_controller.dart';
import 'data/local_backend.dart';
import 'data/agent_control.dart';
import 'voice/native_call.dart';
import 'voice/windows_call.dart';

void main(List<String> args) {
  WidgetsFlutterBinding.ensureInitialized();
  final model = AppController(
    voice: Platform.isAndroid
        ? NativeCall()
        : WindowsCall(
            recoveryDirectory: Directory(
              '${LocalBackend.resolveUserDataDirectory(args, Platform.environment)}/voice-recovery',
            ),
          ),
  );
  final renderer = AgentRenderer();
  final previousFlutterError = FlutterError.onError;
  FlutterError.onError = (details) {
    renderer.recordError(error: details.exception, stack: details.stack);
    previousFlutterError?.call(details);
  };
  final previousErrorWidget = ErrorWidget.builder;
  ErrorWidget.builder = (details) {
    renderer.recordError(error: details.exception, stack: details.stack);
    return previousErrorWidget(details);
  };
  final previousAsyncError = PlatformDispatcher.instance.onError;
  PlatformDispatcher.instance.onError = (error, stack) {
    renderer.recordError(error: error, stack: stack);
    return previousAsyncError?.call(error, stack) ?? false;
  };
  final AgentControl? agent = Platform.isWindows
      ? AgentControl(
          model: model,
          renderer: renderer,
          dataRoot: Directory(
            LocalBackend.resolveUserDataDirectory(args, Platform.environment),
          ),
        )
      : null;
  runApp(
    SumoerApp(
      model: model,
      agentRenderer: Platform.isWindows ? renderer : null,
    ),
  );
  unawaited(agent?.start());
  const lifecycle = MethodChannel('sumoer/lifecycle');
  lifecycle.setMethodCallHandler((call) async {
    if (call.method == 'requestExit') {
      try {
        await model.shutdown();
      } finally {
        await agent?.close();
        await lifecycle.invokeMethod('completeExit');
      }
    }
  });
  unawaited(
    model.initialize(args: args).catchError((Object error, StackTrace stack) {
      model.recordStartupFailure();
      renderer.recordError();
      FlutterError.reportError(
        FlutterErrorDetails(exception: error, stack: stack),
      );
    }),
  );
}
