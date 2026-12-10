---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.5"
locale: "zh-CN"
---
# Changelog

## [0.3.5]

### Changed

- 归档最多 12 项请求处理插件摘要，保留插件标识、阶段、拒绝或未检查状态与可用计数，供离线排查。省略原样插件诊断和未识别的报告顶层字段。
- 保留请求路径、最后一次尝试的编号、响应内容类型和字节数，以及请求、回复、用量和扣费，继续使用 wire 2。
