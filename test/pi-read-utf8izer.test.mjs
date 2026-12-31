import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import registerExtension, {
	decodeUtf32,
	detectBom,
	detectNonUtf8Encoding,
	loadConfig,
	resolveReadPath,
	sanitizeMessageInPlace,
	saveConfig,
	sliceUtf8Cleanly,
	tryDecodeNonUtf8File,
} from "../extensions/pi-read-utf8izer.ts";

// Helper to build exact encoded byte buffers without external dependencies
function encodeUtf16(str, bigEndian, withBom) {
	const units = [];
	if (withBom) units.push(0xfeff);
	for (let i = 0; i < str.length; i++) {
		units.push(str.charCodeAt(i));
	}
	const buf = Buffer.alloc(units.length * 2);
	for (let i = 0; i < units.length; i++) {
		if (bigEndian) buf.writeUInt16BE(units[i], i * 2);
		else buf.writeUInt16LE(units[i], i * 2);
	}
	return buf;
}

function encodeUtf32(str, bigEndian, withBom) {
	const points = [];
	if (withBom) points.push(0xfeff);
	for (const ch of str) {
		points.push(ch.codePointAt(0));
	}
	const buf = Buffer.alloc(points.length * 4);
	for (let i = 0; i < points.length; i++) {
		if (bigEndian) buf.writeUInt32BE(points[i], i * 4);
		else buf.writeUInt32LE(points[i], i * 4);
	}
	return buf;
}

// Known exact byte sequences for legacy encodings:
// GB18030 / GBK: "这是一个简体中文 GB18030 配置文件，包含设置与日志信息。\n安装成功，版本已更新"
const GB18030_BYTES = Buffer.from(
	"d5e2cac7d2bbb8f6bcf2cce5d6d0cec4204742313830333020c5e4d6c3cec4bcfea3acb0fcbaacc9e8d6c3d3ebc8d5d6bed0c5cfa2a1a30ab0b2d7b0b3c9b9a6a3acb0e6b1bed2d1b8fcd0c2",
	"hex",
);
// Short GBK: "安装成功，版本已更新"
const GBK_SHORT_BYTES = Buffer.from("b0b2d7b0b3c9b9a6a3acb0e6b1bed2d1b8fcd0c2", "hex");
// Big5: "這是繁體中文 Big5 設定檔案，確認系統運作正常。"
const BIG5_BYTES = Buffer.from(
	"b36fac4fc163c5e9a4a4a4e5204269673520b35da977c0c9aed7a141bd54bb7ba874b2ceb942a740a5bfb160a143",
	"hex",
);
// Shift_JIS: "これは日本語のShift_JISテストファイルです。"
const SHIFT_JIS_BYTES = Buffer.from(
	"82b182ea82cd93fa967b8cea82cc53686966745f4a4953836583588367837483408343838b82c582b78142",
	"hex",
);
// EUC-JP: "これは日本語のEUC-JPテストファイルです。"
const EUC_JP_BYTES = Buffer.from(
	"a4b3a4eca4cfc6fccbdcb8eca4ce4555432d4a50a5c6a5b9a5c8a5d5a5a1a5a4a5eba4c7a4b9a1a3",
	"hex",
);
// EUC-KR: "이것은 한국어 EUC-KR 테스트 파일입니다. 설정을 확인하세요."
const EUC_KR_BYTES = Buffer.from(
	"c0ccb0cdc0ba20c7d1b1b9beee204555432d4b5220c5d7bdbac6ae20c6c4c0cfc0d4b4cfb4d92e20bcb3c1a4c0bb20c8aec0cec7cfbcbcbfe42e",
	"hex",
);
// Windows-1252: "Café naïve résumé — “smart quotes” €100"
const WIN1252_BYTES = Buffer.from(
	"436166e9206e61ef76652072e973756de920972093736d6172742071756f746573942080313030",
	"hex",
);

function createMockPi() {
	const handlers = new Map();
	const commands = new Map();
	const pi = {
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
			return () => {};
		},
		registerCommand(name, opts) {
			commands.set(name, { name, ...opts });
		},
	};
	registerExtension(pi);
	return { handlers, commands };
}

describe("pi-read-utf8izer v0.5.0", () => {
	let tmpDir;
	let agentDir;
	let prevAgentDir;

	before(() => {
		prevAgentDir = process.env.PI_CODING_AGENT_DIR;
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-utf8izer-suite-"));
		agentDir = path.join(tmpDir, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	after(() => {
		if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it("detects and decodes BOM and BOM-less UTF-16/UTF-32 plus legacy encodings", () => {
		assert.equal(detectBom(encodeUtf16("hi", false, true))?.encoding, "utf-16le");
		assert.equal(detectBom(encodeUtf16("hi", true, true))?.encoding, "utf-16be");
		assert.equal(detectBom(encodeUtf32("hi", false, true))?.encoding, "utf-32le");
		assert.equal(detectBom(encodeUtf32("hi", true, true))?.encoding, "utf-32be");

		assert.equal(detectNonUtf8Encoding(encodeUtf16("2026-12-31 安装完成\n", false, false)), "utf-16le");
		assert.equal(detectNonUtf8Encoding(encodeUtf16("2026-12-31 安装完成\n", true, false)), "utf-16be");
		assert.equal(detectNonUtf8Encoding(encodeUtf32("2026-12-31 安装完成\n", false, false)), "utf-32le");
		assert.equal(detectNonUtf8Encoding(encodeUtf32("2026-12-31 安装完成\n", true, false)), "utf-32be");
		assert.equal(decodeUtf32(encodeUtf32("测试🎉", false, true), true), "测试🎉");
		assert.equal(decodeUtf32(encodeUtf32("测试🎉", true, true), false), "测试🎉");

		assert.equal(detectNonUtf8Encoding(GB18030_BYTES), "gb18030");
		assert.equal(detectNonUtf8Encoding(GBK_SHORT_BYTES), "gb18030");
		assert.equal(detectNonUtf8Encoding(BIG5_BYTES), "big5");
		assert.equal(detectNonUtf8Encoding(SHIFT_JIS_BYTES), "shift_jis");
		assert.equal(detectNonUtf8Encoding(EUC_JP_BYTES), "euc-jp");
		assert.equal(detectNonUtf8Encoding(EUC_KR_BYTES), "euc-kr");
		assert.equal(detectNonUtf8Encoding(WIN1252_BYTES), "windows-1252");
	});

	it("Fix #7: detects pure-Chinese BOM-less UTF-16 without any 0x00 bytes, Emoji surrogates at 4KB boundary, and box-drawing/Emoji text", () => {
		// Pure Chinese + fullwidth punctuation: zero ASCII, zero newlines => zero 0x00 bytes!
		const pureChinese = "安装已经全部完成，所有系统配置均运行正常。";
		const leNoNul = encodeUtf16(pureChinese, false, false);
		const beNoNul = encodeUtf16(pureChinese, true, false);
		assert.equal(leNoNul.includes(0x00), false, "Fixture should contain zero 0x00 bytes");
		assert.equal(detectNonUtf8Encoding(leNoNul), "utf-16le");
		assert.equal(detectNonUtf8Encoding(beNoNul), "utf-16be");

		// Emoji split across the 4096-byte BOM-less UTF-16 sample boundary (high surrogate at 4094..4095)
		const prefixChars = "a".repeat(2047); // 2047 * 2 = 4094 bytes
		const boundaryStr = prefixChars + "🎉后续中文内容";
		const boundaryBuf = encodeUtf16(boundaryStr, false, false);
		assert.equal(detectNonUtf8Encoding(boundaryBuf, boundaryBuf.length), "utf-16le");

		// Short BOM-less UTF-16 with emojis & box-drawing characters
		const emojiBox = encodeUtf16("┌──┐\n│🎉│ 成功\n└──┘", false, false);
		assert.equal(detectNonUtf8Encoding(emojiBox), "utf-16le");
	});

	it("Fix #4: decodes logs containing ANSI color escapes (ESC 0x1B) and Form Feed (0x0C)", () => {
		const ansiPrefix = Buffer.from("\x1b[31m[ERROR]\x1b[0m \x0c ");
		const ansiGbk = Buffer.concat([ansiPrefix, GBK_SHORT_BYTES]);
		assert.equal(detectNonUtf8Encoding(ansiGbk), "gb18030");

		const ansiUtf16 = encodeUtf16("\x1b[32m安装成功\x1b[0m\f下一段\n", false, false);
		assert.equal(detectNonUtf8Encoding(ansiUtf16), "utf-16le");
	});

	it("Fix #2: detects GBK Chinese appearing after >16KB of pure ASCII header", async () => {
		const header = Buffer.from("INFO: startup ok - pure ascii log line 1234567890\n".repeat(400), "ascii"); // ~20KB > 16KB
		assert.ok(header.length > 18 * 1024);
		const filePath = path.join(tmpDir, "ascii-head-then-gbk.log");
		fs.writeFileSync(filePath, Buffer.concat([header, GBK_SHORT_BYTES]));

		const res = await tryDecodeNonUtf8File(filePath, tmpDir);
		assert.ok(res, "Should detect GB18030 past 16KB ASCII prefix");
		assert.equal(res.encoding, "gb18030");
		assert.ok(res.cleanBody.includes("安装成功，版本已更新"));
	});

	it("Fix #3: resolves @scope/pkg paths, @mention fallback, file:// URLs, and Windows Git Bash /c/... paths", async () => {
		const scopedDir = path.join(tmpDir, "@scope", "pkg");
		fs.mkdirSync(scopedDir, { recursive: true });
		const scopedFile = path.join(scopedDir, "note.txt");
		fs.writeFileSync(scopedFile, encodeUtf16("作用域目录文件", false, true));

		// Relative `@scope/pkg/note.txt` must NOT strip `@`!
		assert.equal(resolveReadPath("@scope/pkg/note.txt", tmpDir), scopedFile);
		const resScoped = await tryDecodeNonUtf8File("@scope/pkg/note.txt", tmpDir);
		assert.ok(resScoped?.cleanBody.includes("作用域目录文件"));

		// `@note-mention.txt` fallback when `@note-mention.txt` doesn't exist but `note-mention.txt` does
		const plainFile = path.join(tmpDir, "note-mention.txt");
		fs.writeFileSync(plainFile, encodeUtf16("提及路径回退", false, true));
		assert.equal(resolveReadPath("@note-mention.txt", tmpDir), plainFile);

		// `file://` URL resolution
		const fileUrl = pathToFileURL(plainFile).href;
		const resUrl = await tryDecodeNonUtf8File(fileUrl, tmpDir);
		assert.ok(resUrl?.cleanBody.includes("提及路径回退"));

		// Git Bash `/c/...` style path on Windows
		if (process.platform === "win32") {
			const m = plainFile.match(/^([A-Za-z]):\\(.*)$/);
			if (m) {
				const bashPath = `/${m[1].toLowerCase()}/${m[2].replaceAll("\\", "/")}`;
				assert.equal(resolveReadPath(bashPath, tmpDir).toLowerCase(), plainFile.toLowerCase());
			}
		}
	});

	it("Fix #5 & #6: clears stale details.truncation, keeps structuredContent pure JSON, preserves structuredContent on fallback, and sets isError on out-of-bounds offset", async () => {
		const { handlers } = createMockPi();
		const toolResult = handlers.get("tool_result")[0];

		const jsonFile = path.join(tmpDir, "data-utf16.json");
		fs.writeFileSync(jsonFile, encodeUtf16('{"version":"1.16.3","status":"已完成"}', false, true));

		// Simulate read.js passing stale truncation metadata from raw UTF-8 pass
		const patched = await toolResult(
			{
				type: "tool_result",
				toolName: "read",
				toolCallId: "t1",
				input: { path: jsonFile },
				content: [{ type: "text", text: "\uFFFD\uFFFD{\0" }],
				details: { truncation: { truncated: true, truncatedBy: "bytes", outputLines: 1, totalLines: 99 } },
				isError: false,
			},
			{ cwd: tmpDir },
		);

		assert.ok(patched);
		// details must be non-undefined and have no stale `truncation`
		assert.deepEqual(patched.details, { decodedFrom: "utf-16le" });
		// structuredContent must be pure valid JSON without footer tag!
		assert.deepEqual(JSON.parse(patched.structuredContent), { version: "1.16.3", status: "已完成" });
		// content[0].text still carries footer tag for the model
		assert.ok(patched.content[0].text.includes("[pi-read-utf8izer: decoded from utf-16le to UTF-8]"));
		assert.equal(patched.isError, false);

		// Out-of-bounds offset (e.g. when `上` U+4E0A had 0x0A byte fooling read.js line counter) -> must set isError: true
		const oob = await toolResult(
			{
				type: "tool_result",
				toolName: "read",
				toolCallId: "t2",
				input: { path: jsonFile, offset: 10 },
				content: [{ type: "text", text: "\0" }],
				isError: false,
			},
			{ cwd: tmpDir },
		);
		assert.equal(oob.isError, true);
		assert.ok(oob.content[0].text.includes("beyond end of file"));

		// Fallback NUL strip on custom/MCP tool preserves & sanitizes structuredContent
		const mcpPatched = await toolResult(
			{
				type: "tool_result",
				toolName: "mcp_custom",
				toolCallId: "t3",
				input: {},
				content: [{ type: "text", text: "hello\0world" }],
				structuredContent: { result: "val\0ue", count: 2 },
				isError: false,
			},
			{ cwd: tmpDir },
		);
		assert.equal(mcpPatched.content[0].text, "helloworld");
		assert.deepEqual(mcpPatched.structuredContent, { result: "value", count: 2 });
	});

	it("Fix #8: slices oversized UTF-8 single lines cleanly on code-point boundary without U+FFFD and handles limit=0", async () => {
		const repeated = "中文测试"; // 12 UTF-8 bytes
		// Cut at 10 bytes -> should back off to 3 full chars (9 bytes: "中文测"), zero U+FFFD
		const sliced = sliceUtf8Cleanly(repeated, 10);
		assert.equal(sliced, "中文测");
		assert.equal(sliced.includes("\uFFFD"), false);

		const longLineFile = path.join(tmpDir, "long-single-line.txt");
		fs.writeFileSync(longLineFile, encodeUtf16("中".repeat(20000), false, true)); // 60KB in UTF-8 > 50KB
		const res = await tryDecodeNonUtf8File(longLineFile, tmpDir);
		assert.ok(res);
		assert.equal(res.cleanBody.includes("\uFFFD"), false, "Oversized line truncation must not produce U+FFFD");
		assert.equal(res.truncation?.truncated, true);
		assert.equal(res.truncation?.lastLinePartial, true);

		// limit = 0 must not loop with `Use offset=1 to continue.`
		const lim0 = await tryDecodeNonUtf8File(longLineFile, tmpDir, 1, 0);
		assert.equal(lim0?.cleanBody, "");
	});

	it("Fix #1: context_with_system sanitizes system sections, bashExecution, summaries, and toolCall arguments while preserving signatures & clean no-op", () => {
		const { handlers } = createMockPi();
		const ctxSys = handlers.get("context_with_system")[0];
		assert.ok(ctxSys, "Should register context_with_system");

		// Clean transcript -> must return undefined (no-op)
		const cleanTranscript = [
			{ role: "system", content: "", sections: { project: "clean" } },
			{ role: "user", content: "hello" },
		];
		assert.equal(ctxSys({ type: "context_with_system", messages: cleanTranscript }), undefined);

		// Dirty transcript covering every Pi AgentMessage role
		const dirtyTranscript = [
			{ role: "system", content: "sys\0prompt", sections: { agentsMd: "rule\0one", empty: null } },
			{ role: "bashExecution", command: "cat\x00 a", output: "2\x000\x002\x006\x00" },
			{ role: "branchSummary", summary: "branch\0sum" },
			{ role: "compactionSummary", summary: "compact\0sum" },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "th\0ink", thinkingSignature: "sig\0must_not_touch" },
					{ type: "text", text: "ans\0wer", textSignature: "tsig\0must_not_touch" },
					{
						type: "toolCall",
						id: "c1",
						name: "write",
						arguments: { content: "a\0b", nested: ["x\0y"] },
						thoughtSignature: "thsig\0must_not_touch",
					},
				],
			},
			{ role: "custom", content: [{ type: "text", text: "cus\0tom" }] },
		];

		const res = ctxSys({ type: "context_with_system", messages: dirtyTranscript });
		assert.ok(res?.messages);
		assert.equal(dirtyTranscript[0].content, "sysprompt");
		assert.equal(dirtyTranscript[0].sections.agentsMd, "ruleone");
		assert.equal(dirtyTranscript[1].command, "cat a");
		assert.equal(dirtyTranscript[1].output, "2026");
		assert.equal(dirtyTranscript[2].summary, "branchsum");
		assert.equal(dirtyTranscript[3].summary, "compactsum");
		assert.equal(dirtyTranscript[4].content[0].thinking, "think");
		assert.equal(dirtyTranscript[4].content[0].thinkingSignature, "sig\0must_not_touch");
		assert.equal(dirtyTranscript[4].content[1].text, "answer");
		assert.equal(dirtyTranscript[4].content[1].textSignature, "tsig\0must_not_touch");
		assert.deepEqual(dirtyTranscript[4].content[2].arguments, { content: "ab", nested: ["xy"] });
		assert.equal(dirtyTranscript[4].content[2].thoughtSignature, "thsig\0must_not_touch");
		assert.equal(dirtyTranscript[5].content[0].text, "custom");
	});

	it("Fix #9 & #10: preserves extra config fields ($schema) on atomic save, detects size/mtime changes, and hints on BOM-less/mid-output UTF-16 bash results", async () => {
		const cfgFile = path.join(agentDir, "pi-read-utf8izer.json");
		fs.writeFileSync(
			cfgFile,
			JSON.stringify({ $schema: "https://example.com/schema.json", decodeNonUtf8: true, stripNul: true }, null, 2),
		);

		const { handlers, commands } = createMockPi();
		const cmd = commands.get("utf8izer");
		const toolResult = handlers.get("tool_result")[0];

		await cmd.handler("strip off", { hasUI: false, cwd: tmpDir, ui: { notify() {}, select: async () => null } });
		const rawSaved = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
		assert.equal(rawSaved.$schema, "https://example.com/schema.json", "$schema should be preserved");
		assert.equal(rawSaved.stripNul, false);
		assert.equal(loadConfig().stripNul, false);

		await cmd.handler("strip on", { hasUI: false, cwd: tmpDir, ui: { notify() {}, select: async () => null } });
		assert.equal(loadConfig().stripNul, true);

		// Mid-output BOM-less alternating NULs from `echo ---; cat utf16-nobom.txt` -> should trigger UTF-16/32 hint!
		const bashRes = await toolResult(
			{
				type: "tool_result",
				toolName: "bash",
				toolCallId: "b99",
				input: { command: "echo ---; cat f" },
				content: [{ type: "text", text: "---\n2\x000\x002\x006\x00-\x001\x002\x00" }],
				isError: false,
			},
			{ cwd: tmpDir },
		);
		assert.ok(bashRes.content[0].text.includes("Use the read tool on the file to decode it cleanly."));
		assert.equal(bashRes.content[0].text.includes("\0"), false);
	});
});
