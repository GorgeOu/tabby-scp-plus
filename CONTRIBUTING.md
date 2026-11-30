# 贡献指南

## 反馈使用问题

先在已有 Issue 中搜索报错文本。如果还没有相同报告，请选择“使用问题”模板，写明桌面系统、Tabby 与插件版本、SCP 或 SFTP、远端系统及复现步骤。上传问题请同时记录队列结果、刷新后目标文件的大小，以及可取得的 SHA-256。示例文件和脱敏后的日志有助于重现问题。公开附件中请移除密码、私钥、真实主机地址和个人文件内容。[查看 Issue](https://github.com/GorgeOu/tabby-scp-plus/issues) · [新建反馈](https://github.com/GorgeOu/tabby-scp-plus/issues/new/choose)

提出功能建议时，请描述当前操作、希望得到的结果，以及适用的协议和设备。

## 搭建开发环境

使用 Node.js 18.19 或更高版本和 npm。要运行完整的 SCP 互操作测试，请准备带 POSIX `sh` 和 OpenSSH `scp` 的开发环境。测试在临时目录中读写样本文件，SFTP 测试也使用本机测试数据。

```sh
git clone https://github.com/GorgeOu/tabby-scp-plus.git
cd tabby-scp-plus
npm ci
npm run typecheck
npm test
```

`npm test` 会先编译 TypeScript 并复制界面资源，再运行 Node.js 测试。单独运行某个协议的测试时，先执行 `npm run build`，再执行 `node --test test/scp.test.cjs` 或 `node --test test/sftp.test.cjs`。

要在桌面版中检查交互，可在 POSIX shell 从项目根目录运行 `TABBY_PLUGINS="$PWD" tabby`。也可以执行 `npm pack`，按 README 中的步骤将生成的安装包装入 Tabby。[安装与升级](README.md#安装与升级)

## 提交改动

在自己的 fork 中新建分支，每个 Pull Request 聚焦一个问题。说明原有行为、改动后的结果和实际运行的验证命令。如果修复的是传输问题，尽量为出错的回执、文件状态或传输结果增加回归用例。界面改动可以附经过脱敏的截图。需要特定固件或桌面版本才能验证的行为，请在 PR 中注明测试环境。
