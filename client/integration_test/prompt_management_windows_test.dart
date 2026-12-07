import 'package:integration_test/integration_test.dart';
import '../test/prompt_management_page_test.dart' as prompts;

class _PromptNativeBinding extends IntegrationTestWidgetsFlutterBinding {
  @override
  bool get registerTestTextInput => true;
}

void main() {
  _PromptNativeBinding();
  prompts.main();
}
