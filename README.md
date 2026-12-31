# pi-read-utf8izer

一个零依赖的 [Pi](https://pi.dev/) 扩展，用于解决 Windows / 跨平台下读取非 UTF-8 文本文件出现乱码，以及工具输出或上下文携带 NUL (`U+0000`) 字符导致上游模型接口返回 `HTTP 400: Prompt text cannot contain a NUL (U+0000) character` 的问题。

## 功能

1. **`read` 工具自动检测并转码非 UTF-8 文件（`tool_result` 钩子，受 `decodeNonUtf8` 控制）**
   - 仅当 `read` 返回中出现 `\u0000` 或 `\uFFFD` 时触发，普通 UTF-8 文件（含合法 `` 字符的 UTF-8）直接跳过，零额外 I/O。
   - **支持编码（零第三方依赖）**：
     - **BOM 精确识别**：UTF-32LE / UTF-32BE / UTF-16LE / UTF-16BE
     - **无 BOM Unicode 探测**：UTF-32LE / UTF-32BE / UTF-16LE / UTF-16BE（支持纯中文无 `0x00` 字节文件及 Emoji/扩充汉字）
     - **传统多字节 / 单字节编码**：GB18030（兼容 GBK / GB2312）、Big5、Shift_JIS、EUC-JP、EUC-KR、Windows-1252（支持长纯英文头 >16KB 后的中文窗口定位，兼容 ANSI 颜色码与换页符日志）
   - 内置常见二进制文件魔数门禁（PE/EXE、ELF、ZIP、PDF、SQLite、PNG/JPEG/GIF、WASM 等），避免把二进制文件误解为文本。
   - 路径解析对齐 Pi 内置 `read`（支持 `@scope/pkg` 相对路径、`@` 提及回退、`file://` URL、Windows Git Bash `/c/...` 路径及 Unicode 空格变体）。
   - 支持 `offset` / `limit` 分页及 2000 行 / 50KB 按 UTF-8 码点边界安全截断：
     - 面向模型的 `content` 末尾附带 `[pi-read-utf8izer: decoded from <encoding> to UTF-8]`；
     - 面向 Codemode / 脚本的 `structuredContent` 保持无注脚的纯净正文；
     - `details` 同步更新真实 `truncation` 与 `decodedFrom`，清除原版误算的截断状态。
2. **全工具兜底清理 `\u0000`（`tool_result` 钩子，受 `stripNul` 控制）**
   - 自动剥离 `bash`、`rtk read`、MCP 工具、二进制输出等任意工具结果 `content` 与 `structuredContent` 中的 `\u0000`。
   - 若非 `read` 工具输出疑似 UTF-16 / UTF-32 文本乱码（含 BOM 或连续隔字符 `\0`），自动附加提示引导模型改用 `read`。
3. **请求发送前全消息角色兜底清洗（`context_with_system` 钩子，受 `stripNul` 控制）**
   - 覆盖 `system`（含 `AGENTS.md` / `sections`）、`user`、`assistant`（含 `toolCall.arguments`，不触碰签名字段）、`toolResult`、`bashExecution`（TUI `!` 命令）、`custom`、`branchSummary`、`compactionSummary`。
   - 未检测到 `\u0000` 时原样返回 `undefined`，不影响 Prompt Cache 命中。

## 配置与斜杠命令

### 配置文件

全局配置文件路径：`~/.pi/agent/pi-read-utf8izer.json`（若设置了 `PI_CODING_AGENT_DIR` 则位于该目录下），原子落盘、保留自定义额外字段（如 `$schema`），修改文件后**热生效**：

```json
{
  "decodeNonUtf8": true,
  "stripNul": true
}
```

- `stripNul`（默认 `true`）：单独控制是否清理工具输出（`tool_result`）与全量上下文（`context_with_system`）中的 NUL (`U+0000`) 字符。
- `decodeNonUtf8`（默认 `true`）：单独控制 `read` 工具是否自动检测并转码非 UTF-8 文件。

### 斜杠命令（带 Tab 补全，修改后自动写入配置文件）

- `/utf8izer` — 打开交互式开关菜单（无 UI 模式下输出当前状态）
- `/utf8izer strip on|off|toggle` — 单独开启/关闭/切换 NUL (`U+0000`) 清理
- `/utf8izer decode on|off|toggle` — 单独开启/关闭/切换 `read` 非 UTF-8 解码
- `/utf8izer status` — 查看当前开关状态与配置文件路径
- `/utf8izer reload` — 立即从磁盘重载配置文件

## 安装与测试

作为 Pi Package 安装：

```bash
pi install git:github.com/DlayC/pi-read-utf8izer
```

或直接将 `extensions/pi-read-utf8izer.ts` 复制到 `~/.pi/agent/extensions/` 后执行 `/reload`。

运行内置零依赖测试套件（Node.js >= 22.6 / 24）：

```bash
npm test
```
