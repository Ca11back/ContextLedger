---
changelogVersion: 1
plugin: "ca11back_contextledger"
version: "0.3.5"
locale: "en"
translations:
  zh-CN: CHANGELOG.zh-CN.md
---
# Changelog

## [0.3.5]

### Changed

- Archive up to 12 request-plugin summary entries for offline diagnosis, with plugin keys, stages, rejection or unchecked status, and available counts. Omit raw plugin diagnostics and unrecognized report wrapper fields.
- Keep the request path, final attempt number, response content type and byte count alongside request and response evidence, usage and charges. Continue to use wire 2.
