---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.6"
locale: "en"
translations:
  zh-CN: CHANGELOG.zh-CN.md
---
# Changelog

## [0.3.6]

### Changed

- Use wire 3 and envelope 2. Start the matching ContextLedger service with a fresh archive.
- Preserve request and response evidence, host timing, usage and charges, capture flags and the compact request-plugin summary. Flatten the channel and plugin instance to IDs and omit request path, attempt, response content type, and response byte count.
