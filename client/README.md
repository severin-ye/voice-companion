# Flutter 客户端

在仓库根目录完成 `npm ci`，然后安装兼容 `pubspec.yaml` 的 Flutter SDK。Windows 需要 Visual Studio 的桌面 C++ 工具，Android 需要 Android SDK 和 JDK 17。

```sh
cd client
flutter pub get
flutter analyze
flutter test
flutter run -d windows
```

Android 可用 `flutter run -d <设备 ID>` 运行调试版。使用你自己的服务地址和授权凭据配对。为真正的 Android 发布构建配置自己的签名密钥，签名信息放在源码目录之外。

如果要构建完整本地后端或安装产物，使用根目录的 `scripts/build-flutter.ps1`。该入口需要通过 `-ToolRoot` 设置包含 Flutter、Android SDK 和 JDK 的工具目录，及已安装的 gstack 检查工具。开发调试可直接使用上面的 Flutter 命令。
