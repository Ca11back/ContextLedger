---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.3"
locale: "zh-CN"
---
# Changelog

## [0.3.3]

### Added

- 每个 ContextLedger 实例可按用户 ID 或令牌 ID 设置记录白名单或黑名单。

### Removed

- 上报前移除 Responses 流式增量里的随机填充。截断或中断时保留的流式片段也适用。
