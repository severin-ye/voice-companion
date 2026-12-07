/// Shared local settings contract. Invalid legacy values retain safe defaults.
class VoicePreferences {
  static double volume(Object? value) =>
      value is num && value.isFinite ? value.toDouble().clamp(0.0, 3.0) : 1.0;

  static String sensitivity(Object? value) =>
      const ['sensitive', 'balanced', 'noiseResistant'].contains(value)
      ? value as String
      : 'sensitive';
  static int minutes(Object? value) =>
      value is int && value >= 1 && value <= 120 ? value : 10;
  static int recoveryWindowSeconds(Object? value) =>
      value is int && value >= 30 && value <= 600 ? value : 120;
  static int recoveryCacheMiB(Object? value) =>
      value is int && value >= 8 && value <= 128 ? value : 32;
  static bool expired(bool enabled, int lastFinal, int now, Object? duration) =>
      enabled &&
      now >= lastFinal &&
      now - lastFinal >= minutes(duration) * 60000;
}
