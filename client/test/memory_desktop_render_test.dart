import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/memory_render_scenario.dart';

void main() {
  for (final width in [1024.0, 1440.0]) {
    for (final scale in [1.0, 1.5]) {
      testWidgets('Windows memory lifecycle $width at text scale $scale', (
        tester,
      ) async {
        tester.view.physicalSize = Size(width, 860);
        tester.view.devicePixelRatio = 1;
        tester.platformDispatcher.textScaleFactorTestValue = scale;
        addTearDown(tester.view.resetPhysicalSize);
        addTearDown(tester.view.resetDevicePixelRatio);
        addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
        await exerciseMemoryRendering(tester);
      }, variant: TargetPlatformVariant.only(TargetPlatform.windows));
    }
  }
}
