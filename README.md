# 语音陪伴助手

语音陪伴助手是可自托管的语音陪伴应用。你可以编辑人设，控制长期记忆，通过 Windows 或 Android 客户端连接服务。公开版默认加载示例人设，并从空记忆开始。

## 快速开始

需要 Node.js 24 和 npm。在仓库根目录运行：

```sh
npm ci
npm test
npm run build:server
```

按[服务端部署说明](docs/服务器独立部署.md)准备自己的配置文件和服务端访问令牌。客户端配对时使用你自己的服务地址和连接凭据。已连接后，可以在设置中编辑人设和记忆相关选项。

- [Flutter 客户端](client/README.md)
- [年龄与亲密设定](docs/年龄与亲密设定.md)
- [第三方许可证与资源署名](THIRD_PARTY_NOTICES.md)

## 许可证

项目源码采用 [MIT](LICENSE)。保留原有许可证的第三方组件和测试资源见[第三方声明](THIRD_PARTY_NOTICES.md)。
