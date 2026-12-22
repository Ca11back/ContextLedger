---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.4.0"
locale: "zh-CN"
---
# Changelog

## [0.4.0]

### Added

- 支持按实例选择图片和其他附件，服务端可压缩归档副本。

### Migration

- 先升级服务至 1.2.0，确认健康后在 new-api RC53 安装 0.4.0，最后按需开启额外采集。旧版服务会拒收带附件计划的整份报告。
