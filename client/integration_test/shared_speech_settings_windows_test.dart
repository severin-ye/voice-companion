import 'package:integration_test/integration_test.dart';
import '../test/speech_settings_card_test.dart' as settings;
import 'memory_render_windows_test.dart' as memory;

// The profile integration binding leaves native IME enabled by default. These
// controlled tests use WidgetTester's text injection on an inactive desktop;
// register its text channel explicitly while retaining the real Windows renderer.
class _SettingsNativeBinding extends IntegrationTestWidgetsFlutterBinding {
  @override
  bool get registerTestTextInput => true;
}

void main() {
  _SettingsNativeBinding();
  memory.main();
  settings.main();
}
