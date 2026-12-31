# Changelog

## 0.5.0 - 2026-12-31

- Switched outgoing sanitizer hook to `context_with_system` and expanded `sanitizeMessageInPlace` to cover `system` (`sections`), `bashExecution` (`output`/`command`), `branchSummary`/`compactionSummary` (`summary`), and `toolCall.arguments` while leaving provider signatures untouched.
- Added forward non-ASCII window seeking so files with >16KB pure-ASCII headers followed by GBK/Big5/Shift_JIS content are accurately detected.
- Aligned `resolveReadPath` with Pi's built-in `read`: preserved `@scope/pkg` paths (only falling back to `@`-strip when missing), supported `file://` URLs, Windows Git Bash `/c/...` paths, and Unicode space/NFD variants.
- Allowed ANSI escape (`0x1B`) and Form Feed / Vertical Tab (`0x0C` / `0x0B`) in text logs without false control-character rejection.
- Replaced stale `read` `details.truncation` properly via `{ decodedFrom, truncation? }`, kept `structuredContent` pure (without footer annotations) for Codemode callers, preserved `structuredContent` during fallback NUL stripping, and set `isError: true` on out-of-bounds `offset`.
- Added BOM-less pure-CJK UTF-16 detection (without `0x00` bytes), `{ stream: true }` on 4KB UTF-16 boundary checks, Emoji/Box-drawing/CJK-Ext codepoint support, and UTF-8 code-point-safe single-line byte truncation.
- Made config saves atomic (`.tmp` + `renameSync`), preserved unknown JSON fields (e.g. `$schema`), checked both `mtimeMs` and `size` for hot-reload, broadened non-`read` UTF-16/32 hints, and added `.gitattributes` plus a zero-dependency `npm test` suite.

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
