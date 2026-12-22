---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.4.0"
locale: "en"
translations:
  zh-CN: CHANGELOG.zh-CN.md
---
# Changelog

## [0.4.0]

### Added

- Collect images and other attachments per instance with optional compression in the collector.

### Migration

- Upgrade ContextLedger to 1.2.0, check service health, then install 0.4.0 on new-api RC53 before enabling collection. Older services reject the entire report when it includes an attachment plan.
