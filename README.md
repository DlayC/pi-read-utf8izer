# utf16-nul-sanitizer

一个零依赖的 [Pi](https://pi.dev/) 扩展，用于解决 Windows / 跨平台下读取非 UTF-8 文本文件出现乱码，以及工具输出携带 NUL (`U+0000`) 字符导致上游模型接口返回 `HTTP 400: Prompt text cannot contain a NUL (U+0000) character` 的问题。

## 功能

1. **`read` 工具自动检测并转码非 UTF-8 文件（`tool_result` 钩子，受 `decodeNonUtf8` 控制）**
   - 仅当 `read` 返回中出现 `\u0000` 或 `\uFFFD` 时触发，普通 UTF-8 文件（含合法 `` 字符的 UTF-8）直接跳过，零额外 I/O。
   - **支持编码（零第三方依赖）**：
     - **BOM 精确识别**：UTF-32LE / UTF-32BE / UTF-16LE / UTF-16BE
     - **无 BOM Unicode 探测**：UTF-32LE / UTF-32BE / UTF-16LE / UTF-16BE
     - **传统多字节 / 单字节编码**：GB18030（兼容 GBK / GB2312）、Big5、Shift_JIS、EUC-JP、EUC-KR、Windows-1252（通过 `fatal: true` 严格校验 + 字符特征打分避免重叠误判）
   - 内置常见二进制文件魔数门禁（PE/EXE、ELF、ZIP、PDF、SQLite、PNG/JPEG/GIF、WASM 等），避免把二进制文件误解为文本。
   - 支持 `offset` / `limit` 分页及 2000 行 / 50KB 截断，并在输出末尾附一行编码标注 `[utf16-nul-sanitizer: decoded from <encoding> to UTF-8]`，提醒模型原文件编码。
2. **全工具兜底清理 `\u0000`（`tool_result` 钩子，受 `stripNul` 控制）**
   - 自动剥离 `bash`、`rtk read`、二进制输出等任意工具结果中的 `\u0000`，防止污染会话历史。
   - 若非 `read` 工具输出疑似 UTF-16 BOM 乱码，会附加提示引导模型改用 `read`。
3. **请求发送前兜底清洗（`context` 钩子，受 `stripNul` 控制）**
   - 发给供应商前再清理一次残留的 `\u0000`（也可挽救已混入 `\u0000` 的旧会话）。
   - 未检测到 `\u0000` 时原样返回 `undefined`，不影响 Prompt Cache 命中。

## 配置与斜杠命令

### 配置文件

全局配置文件路径：`~/.pi/agent/utf16-nul-sanitizer.json`（若设置了 `PI_CODING_AGENT_DIR` 则位于该目录下），修改文件后**热生效**，无需重启或 `/reload`：

```json
{
  "decodeNonUtf8": true,
  "stripNul": true
}
```

- `stripNul`（默认 `true`）：单独控制是否清理工具输出（`tool_result`）与上下文（`context`）中的 NUL (`U+0000`) 字符。
- `decodeNonUtf8`（默认 `true`）：单独控制 `read` 工具是否自动检测并转码非 UTF-8 文件。

### 斜杠命令（带 Tab 补全，修改后自动写入配置文件）

- `/nul-sanitizer` — 打开交互式开关菜单（无 UI 模式下输出当前状态）
- `/nul-sanitizer on` — 开启 NUL (`U+0000`) 清理
- `/nul-sanitizer off` — 关闭 NUL (`U+0000`) 清理
- `/nul-sanitizer toggle` — 切换 NUL (`U+0000`) 清理开关
- `/nul-sanitizer decode on|off|toggle` — 单独开启/关闭/切换 `read` 非 UTF-8 解码
- `/nul-sanitizer status` — 查看当前开关状态与配置文件路径
- `/nul-sanitizer reload` — 立即从磁盘重载配置文件

## 安装

作为 Pi Package 安装：

```bash
pi install git:github.com/DlayC/utf16-nul-sanitizer
```

或直接将 `extensions/utf16-nul-sanitizer.ts` 复制到 `~/.pi/agent/extensions/` 后执行 `/reload`。
