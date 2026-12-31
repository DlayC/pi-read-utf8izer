# utf16-nul-sanitizer

一个轻量级 [Pi](https://pi.dev/) 扩展，用于解决 Windows 下读取 UTF-16LE / UTF-16BE 文本文件出现乱码，以及工具输出携带 NUL (`U+0000`) 字符导致上游模型接口返回 `HTTP 400: Prompt text cannot contain a NUL (U+0000) character` 的问题。

## 功能

1. **`read` 工具自动解码 UTF-16（`tool_result` 钩子）**
   - 检测到 `read` 返回内容含 `\u0000` 或 UTF-16 BOM 乱码时，从磁盘读取原始字节识别 UTF-16LE / UTF-16BE BOM（排除 UTF-32LE），按 UTF-16 干净解码为 UTF-8 文本返回。
   - 支持 `offset` / `limit` 分页及 2000 行 / 50KB 截断。
   - 普通 UTF-8 文件直接跳过，无额外 I/O 开销。
2. **全工具兜底清理 `\u0000`（`tool_result` 钩子）**
   - 自动剥离 `bash`、`rtk read` 或其他工具输出中的 `\u0000`，防止污染会话历史。
   - 若非 `read` 工具输出疑似 UTF-16 BOM 乱码，会附加提示引导模型改用 `read`。
3. **请求发送前兜底清洗（`context` 钩子）**
   - 发给供应商前再清理一次残留的 `\u0000`（也可挽救已混入 `\u0000` 的旧会话）。
   - 未检测到 `\u0000` 时原样返回 `undefined`，不影响 Prompt Cache 命中。

## 安装

作为 Pi Package 安装：

```bash
pi install git:github.com/DlayC/utf16-nul-sanitizer
```

或直接将 `extensions/utf16-nul-sanitizer.ts` 复制到 `~/.pi/agent/extensions/` 后执行 `/reload`。
