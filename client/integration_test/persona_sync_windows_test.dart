import 'package:integration_test/integration_test.dart';

import '../test/memory_backup_ui_test.dart' as ui;
import '../test/persona_refresh_test.dart' as refresh;
import 'memory_render_windows_test.dart' as memory;

class _PersonaNativeBinding extends IntegrationTestWidgetsFlutterBinding {
  @override
  bool get registerTestTextInput => true;
}

void main() {
  _PersonaNativeBinding();
  memory.main();
  ui.main();
  refresh.main();
}
