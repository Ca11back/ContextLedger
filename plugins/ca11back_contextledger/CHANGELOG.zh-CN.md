---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.7"
locale: "zh-CN"
---
# Changelog

## [0.3.7]

### Added

- 增加「请求类别」选项。默认保持采集范围，可选「仅会话相关请求」。

### Fixed

- 按客户端入口识别 Responses 流和 Codex 预热。保留上游格式用于解释用量，仅发送入口类别，省略请求路径。

### Migration

- 先升级 ContextLedger 服务，确认 `/healthz` 支持 wire 3 且 `entryCategory` 为 `true`，再启用此插件。已有 schema 12 可沿用。
