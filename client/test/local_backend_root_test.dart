import 'package:flutter_test/flutter_test.dart';

import 'package:sumoer/data/local_backend.dart';

void main() {
  test('formal default ignores virtualized AppData', () {
    expect(
      LocalBackend.resolveUserDataDirectory([], {
        'USERPROFILE': r'C:\Users\tester',
        'APPDATA': r'C:\virtualized',
      }),
      r'C:\Users\tester/.sumoer-companion',
    );
  });
  test('explicit controlled absolute root remains available', () {
    expect(
      LocalBackend.resolveUserDataDirectory([
        r'--sumoer-user-data-dir=C:\controlled',
      ], {}),
      r'C:\controlled',
    );
  });
  test('missing and relative profiles fail closed', () {
    for (final profile in ['', 'relative', r'C:relative', r'\relative']) {
      expect(
        () => LocalBackend.resolveUserDataDirectory([], {
          'USERPROFILE': profile,
          'APPDATA': r'C:\old',
        }),
        throwsStateError,
      );
    }
    expect(
      () => LocalBackend.resolveUserDataDirectory([], {}),
      throwsStateError,
    );
    expect(
      () => LocalBackend.resolveUserDataDirectory(
        ['--sumoer-user-data-dir=relative'],
        {'USERPROFILE': r'C:\Users\tester'},
      ),
      throwsStateError,
    );
  });
}
