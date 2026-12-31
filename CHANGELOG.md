# Changelog

## 0.4.0 - 2026-12-31

- Renamed package, extension file, config file, and slash command to align with repository name `pi-read-utf8izer`:
  - Extension: `extensions/pi-read-utf8izer.ts`
  - Config: `~/.pi/agent/pi-read-utf8izer.json`
  - Command: `/utf8izer` (`strip on|off|toggle`, `decode on|off|toggle`, `status`, `reload`)

## 0.3.1 - 2026-12-31

- Renamed `/nul-sanitizer on|off|toggle` subcommands to `/nul-sanitizer strip on|off|toggle` for clear symmetry with `/nul-sanitizer decode on|off|toggle`.

## 0.3.0 - 2026-12-31

- Added persistent configuration file `~/.pi/agent/utf16-nul-sanitizer.json` (respects `PI_CODING_AGENT_DIR`, hot-reloads on file modification) with independent toggles:
  - `stripNul` (default `true`): independently enable/disable NUL (`U+0000`) stripping across `tool_result` and `context`.
  - `decodeNonUtf8` (default `true`): independently enable/disable non-UTF-8 file decoding for `read`.
- Added `/nul-sanitizer` slash command with interactive menu and argument completions (`on`, `off`, `toggle`, `status`, `reload`, `decode on|off|toggle`).

## 0.2.0 - 2026-12-31

- Added zero-dependency multi-encoding detection and decoding for `read`:
  - UTF-32LE / UTF-32BE (BOM and BOM-less, pure JS decoder)
  - UTF-16LE / UTF-16BE (BOM and BOM-less)
  - Legacy encodings via strict `TextDecoder` + script/frequency scoring: `gb18030` (GBK/GB2312), `big5`, `shift_jis`, `euc-jp`, `euc-kr`, and `windows-1252`
- Added binary file magic-byte guard so executables/archives/databases are never mis-decoded as text while still stripping NUL bytes.
- Appended a compact `[utf16-nul-sanitizer: decoded from <encoding> to UTF-8]` footer note on decoded `read` outputs.

## 0.1.0 - 2026-12-31

- Initial release with UTF-16LE/BE (BOM) decoding for `read` and U+0000 NUL sanitization across `tool_result` and `context`.
