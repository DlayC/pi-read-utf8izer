# Changelog

## 0.2.0 - 2026-12-31

- Added zero-dependency multi-encoding detection and decoding for `read`:
  - UTF-32LE / UTF-32BE (BOM and BOM-less, pure JS decoder)
  - UTF-16LE / UTF-16BE (BOM and BOM-less)
  - Legacy encodings via strict `TextDecoder` + script/frequency scoring: `gb18030` (GBK/GB2312), `big5`, `shift_jis`, `euc-jp`, `euc-kr`, and `windows-1252`
- Added binary file magic-byte guard so executables/archives/databases are never mis-decoded as text while still stripping NUL bytes.
- Appended a compact `[utf16-nul-sanitizer: decoded from <encoding> to UTF-8]` footer note on decoded `read` outputs.

## 0.1.0 - 2026-12-31

- Initial release with UTF-16LE/BE (BOM) decoding for `read` and U+0000 NUL sanitization across `tool_result` and `context`.
