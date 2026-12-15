---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.6"
locale: "zh-CN"
---
# Changelog

## [0.3.6]

### Changed

- 使用 wire 3 和 envelope 2。配套 ContextLedger 服务使用新库。
- 保留请求与回复证据、宿主时间、用量和费用、采集标记与请求处理插件摘要。渠道和实例只保留 ID，移除请求路径、尝试编号、响应内容类型与响应字节数。
