---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.1"
locale: "zh-CN"
---
# Changelog

## [0.3.1]

### Added

- 上报出错且还有 HTTP 调用额度时，向 ContextLedger 发送固定的失败阶段和错误码。诊断内容只包含状态信息。
