---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.1"
locale: "en"
translations:
  zh-CN: CHANGELOG.zh-CN.md
---
# Changelog

## [0.3.1]

### Added

- Send a fixed failure stage and code to ContextLedger when the report hook catches an error and has an available HTTP call. The diagnostic contains no request or response content.
