// UTF-16 decoder & NUL (U+0000) sanitizer extension for Pi.
//
// 1. When `read` hits a UTF-16LE / UTF-16BE (BOM) file, re-decodes the raw bytes
//    cleanly into UTF-8 so Chinese/Unicode text is readable and contains no NULs.
// 2. Strips U+0000 from any `tool_result` text block (e.g. `bash` `cat`, `rtk read`,
//    or binary output) so NUL characters never enter the session transcript.
// 3. As a final safety net in `context`, strips any lingering U+0000 from older
//    resumed sessions right before sending messages to the LLM provider.

import { open as fsOpen } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
const MAX_UTF16_READ_BYTES = 20 * 1024 * 1024; // 20 MiB cap for whole-file UTF-16 decode

export type Utf16Encoding = "utf-16le" | "utf-16be";

export function detectUtf16Bom(buf: Uint8Array): Utf16Encoding | null {
	if (buf.length < 2) return null;
	// Exclude UTF-32LE BOM (FF FE 00 00)
	if (buf[0] === 0xff && buf[1] === 0xfe) {
		if (buf.length >= 4 && buf[2] === 0x00 && buf[3] === 0x00) return null;
		return "utf-16le";
	}
	if (buf[0] === 0xfe && buf[1] === 0xff) {
		return "utf-16be";
	}
	return null;
}

function resolveReadPath(rawPath: string, cwd: string): string {
	let p = rawPath.trim();
	if (p.startsWith("@")) p = p.slice(1);
	if (p === "~") {
		p = os.homedir();
	} else if (p.startsWith("~/") || p.startsWith("~\\")) {
		p = path.join(os.homedir(), p.slice(2));
	}
	return path.isAbsolute(p) ? p : path.resolve(cwd, p);
}

function formatUtf16Lines(decoded: string, offset?: number, limit?: number): string {
	const normalized = decoded.replace(/\r\n/g, "\n").replace(/\0/g, "");
	const allLines = normalized.split("\n");
	// Avoid counting a trailing empty element after final newline as an extra line if file ends with \n
	const totalFileLines =
		allLines.length > 1 && allLines[allLines.length - 1] === ""
			? allLines.length - 1
			: allLines.length;

	const startLine =
		typeof offset === "number" && Number.isFinite(offset) && offset > 0
			? Math.floor(offset) - 1
			: 0;
	const startLineDisplay = startLine + 1;

	if (startLine >= totalFileLines) {
		return `[Offset ${offset} is beyond end of file (${totalFileLines} lines total)]`;
	}

	const endLimit =
		typeof limit === "number" && Number.isFinite(limit) && limit >= 0
			? Math.min(startLine + Math.floor(limit), totalFileLines)
			: totalFileLines;

	const outLines: string[] = [];
	let outBytes = 0;
	let truncatedBy: "lines" | "bytes" | null = null;

	for (let i = startLine; i < endLimit; i++) {
		if (outLines.length >= MAX_LINES) {
			truncatedBy = "lines";
			break;
		}
		const line = allLines[i] ?? "";
		const lineBytes = Buffer.byteLength(line, "utf8") + (outLines.length > 0 ? 1 : 0);
		if (outBytes + lineBytes > MAX_BYTES) {
			if (outLines.length === 0) {
				// Truncate oversized single line cleanly
				outLines.push(Buffer.from(line, "utf8").subarray(0, MAX_BYTES).toString("utf8"));
			}
			truncatedBy = "bytes";
			break;
		}
		outLines.push(line);
		outBytes += lineBytes;
	}

	const body = outLines.join("\n");
	if (truncatedBy) {
		const endDisplay = startLineDisplay + outLines.length - 1;
		const nextOffset = endDisplay + 1;
		const suffix =
			truncatedBy === "lines"
				? `\n\n[Showing lines ${startLineDisplay}-${endDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`
				: `\n\n[Showing lines ${startLineDisplay}-${endDisplay} of ${totalFileLines} (${MAX_BYTES / 1024}KB limit). Use offset=${nextOffset} to continue.]`;
		return body + suffix;
	}

	if (endLimit < totalFileLines) {
		const remaining = totalFileLines - endLimit;
		const nextOffset = endLimit + 1;
		return `${body}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
	}

	return body;
}

export async function tryDecodeUtf16File(
	rawPath: string,
	cwd: string,
	offset?: number,
	limit?: number,
): Promise<{ encoding: Utf16Encoding; text: string } | null> {
	const fullPath = resolveReadPath(rawPath, cwd);
	const handle = await fsOpen(fullPath, "r");
	try {
		const header = Buffer.alloc(4);
		const { bytesRead } = await handle.read(header, 0, 4, 0);
		const encoding = detectUtf16Bom(header.subarray(0, bytesRead));
		if (!encoding) return null;

		const stats = await handle.stat();
		const readLen = Math.min(stats.size, MAX_UTF16_READ_BYTES) & ~1;
		if (readLen < 2) return { encoding, text: "" };

		const fullBuf = Buffer.alloc(readLen);
		let totalRead = 0;
		while (totalRead < readLen) {
			const res = await handle.read(fullBuf, totalRead, readLen - totalRead, totalRead);
			if (res.bytesRead === 0) break;
			totalRead += res.bytesRead;
		}

		const slice = fullBuf.subarray(0, totalRead & ~1);
		const decoder = new TextDecoder(encoding, { ignoreBOM: false });
		const decoded = decoder.decode(slice);
		let text = formatUtf16Lines(decoded, offset, limit);
		if (stats.size > MAX_UTF16_READ_BYTES) {
			text += `\n\n[utf16-nul-sanitizer: file exceeded ${MAX_UTF16_READ_BYTES / (1024 * 1024)}MB UTF-16 decode cap; decoded prefix only.]`;
		}
		return { encoding, text };
	} catch {
		return null;
	} finally {
		await handle.close();
	}
}

function stripNulFromString(value: string): { value: string; changed: boolean } {
	if (!value.includes("\0")) return { value, changed: false };
	return { value: value.replace(/\0/g, ""), changed: true };
}

function sanitizeMessageInPlace(msg: unknown): boolean {
	if (!msg || typeof msg !== "object") return false;
	const record = msg as Record<string, unknown>;
	let changed = false;

	if (typeof record.content === "string") {
		const res = stripNulFromString(record.content);
		if (res.changed) {
			record.content = res.value;
			changed = true;
		}
	} else if (Array.isArray(record.content)) {
		for (const block of record.content) {
			if (!block || typeof block !== "object") continue;
			const b = block as Record<string, unknown>;
			if (typeof b.text === "string") {
				const res = stripNulFromString(b.text);
				if (res.changed) {
					b.text = res.value;
					changed = true;
				}
			}
			if (typeof b.thinking === "string") {
				const res = stripNulFromString(b.thinking);
				if (res.changed) {
					b.thinking = res.value;
					changed = true;
				}
			}
		}
	}

	if (typeof record.reasoning_content === "string") {
		const res = stripNulFromString(record.reasoning_content);
		if (res.changed) {
			record.reasoning_content = res.value;
			changed = true;
		}
	}

	return changed;
}

export default function (pi: ExtensionAPI) {
	// Layer 1: Clean tool outputs as soon as they are produced.
	pi.on("tool_result", async (event, ctx) => {
		try {
			const content = event.content;
			if (!Array.isArray(content) || content.length === 0) return;

			const hasSuspiciousText = content.some(
				(block) =>
					block &&
					block.type === "text" &&
					typeof block.text === "string" &&
					(block.text.includes("\0") || block.text.startsWith("\uFFFD\uFFFD")),
			);
			if (!hasSuspiciousText) return;

			// For `read`, re-decode UTF-16LE/BE files cleanly from raw bytes on disk.
			if (
				event.toolName === "read" &&
				!event.isError &&
				event.input &&
				typeof event.input === "object"
			) {
				const input = event.input as { path?: unknown; offset?: unknown; limit?: unknown };
				if (typeof input.path === "string" && input.path.trim() !== "") {
					const offset = typeof input.offset === "number" ? input.offset : undefined;
					const limit = typeof input.limit === "number" ? input.limit : undefined;
					const decoded = await tryDecodeUtf16File(input.path, ctx.cwd, offset, limit);
					if (decoded) {
						return {
							content: [{ type: "text", text: decoded.text }],
							structuredContent: decoded.text,
						};
					}
				}
			}

			// Fallback for all tools (`bash`, `rtk read`, binary output, etc.): strip U+0000.
			let changed = false;
			const nextContent = content.map((block) => {
				if (block && block.type === "text" && typeof block.text === "string" && block.text.includes("\0")) {
					changed = true;
					const lookedLikeUtf16Bom = block.text.startsWith("\uFFFD\uFFFD");
					let cleaned = block.text.replace(/\0/g, "");
					if (lookedLikeUtf16Bom && event.toolName !== "read") {
						cleaned +=
							"\n\n[utf16-nul-sanitizer: NUL characters removed; output looked like UTF-16 bytes decoded as UTF-8. Use the read tool on the file to decode UTF-16 cleanly.]";
					}
					return { ...block, text: cleaned };
				}
				return block;
			});

			if (changed) {
				return { content: nextContent };
			}
		} catch (err) {
			// Fail open: never break tool execution.
			console.warn("[utf16-nul-sanitizer] tool_result handler error:", err);
		}
	});

	// Layer 2: Safety net before every LLM request (also rescues older corrupted sessions).
	pi.on("context", (event) => {
		try {
			if (!Array.isArray(event.messages)) return;
			let changed = false;
			for (const msg of event.messages) {
				if (sanitizeMessageInPlace(msg)) {
					changed = true;
				}
			}
			// Only return modified messages when NULs were actually removed,
			// so unchanged conversations keep their cached prefix intact.
			if (changed) {
				return { messages: event.messages };
			}
		} catch (err) {
			console.warn("[utf16-nul-sanitizer] context handler error:", err);
		}
	});
}
