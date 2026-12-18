---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.7"
locale: "en"
translations:
  zh-CN: CHANGELOG.zh-CN.md
---
# Changelog

## [0.3.7]

### Added

- Choose **Conversation requests only** under **Request categories** to narrow reporting. The default keeps the existing scope.

### Fixed

- Use the client route to identify Responses streams and Codex prewarm acknowledgements. Keep the upstream format for usage and send only the route category, omitting the request path.

### Migration

- Upgrade ContextLedger first. Check that `/healthz` supports wire 3 and returns `entryCategory: true` before enabling this plugin. Existing schema 12 databases remain compatible.
