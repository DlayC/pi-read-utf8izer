// pi-read-utf8izer: Multi-encoding text decoder & NUL (U+0000) sanitizer extension for Pi (v0.5.0).
//
// 1. When `read` hits a non-UTF-8 text file (UTF-32LE/BE, UTF-16LE/BE with or without BOM,
//    GB18030/GBK/GB2312, Big5, Shift_JIS, EUC-JP, EUC-KR, Windows-1252), detects and
//    re-decodes raw bytes cleanly into UTF-8 using zero external dependencies.
// 2. Strips U+0000 from any `tool_result` text block and `structuredContent` (`bash`, `rtk read`,
//    MCP tools, binary output, etc.) so NUL characters never enter the session transcript.
// 3. As a final safety net in `context_with_system`, strips lingering U+0000 across all Pi message
//    roles (including `system`, `bashExecution`, `branchSummary`, `compactionSummary`, and toolCall
//    arguments) right before sending to the LLM provider (no-op when clean to preserve cache).
// 4. Configurable via `~/.pi/agent/pi-read-utf8izer.json` and `/utf8izer` slash command.

import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open as fsOpen } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_LINES = 2000;
const MAX_BYTES = 50 * 1024;
const MAX_DECODE_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB cap for whole-file re-decode
const DETECT_SAMPLE_BYTES = 16 * 1024; // 16 KiB window for heuristic detection
const ASCII_SCAN_CHUNK_BYTES = 64 * 1024; // 64 KiB chunk size when seeking past pure-ASCII headers
const CONFIG_FILE_NAME = "pi-read-utf8izer.json";

export interface SanitizerConfig {
	decodeNonUtf8: boolean;
	stripNul: boolean;
}

export interface ReadTruncationMetadata {
	truncated: boolean;
	truncatedBy: "lines" | "bytes" | null;
	totalLines: number;
	totalBytes: number;
	outputLines: number;
	outputBytes: number;
	lastLinePartial: boolean;
	firstLineExceedsLimit: boolean;
	maxLines: number;
	maxBytes: number;
}

const DEFAULT_CONFIG: SanitizerConfig = {
	decodeNonUtf8: true,
	stripNul: true,
};

export function getConfigPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent");
	return path.join(agentDir, CONFIG_FILE_NAME);
}

let cachedConfigPath = "";
let cachedConfigMtime = -1;
let cachedConfigSize = -1;
let cachedConfig: SanitizerConfig = { ...DEFAULT_CONFIG };
let cachedExtraFields: Record<string, unknown> = {};
let lastWarnedError = "";

function parseConfigObject(raw: unknown): { config: SanitizerConfig; extra: Record<string, unknown> } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { config: { ...DEFAULT_CONFIG }, extra: {} };
	}
	const obj = raw as Record<string, unknown>;
	const extra: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(obj)) {
		if (k !== "decodeNonUtf8" && k !== "stripNul") {
			extra[k] = v;
		}
	}
	return {
		config: {
			decodeNonUtf8: typeof obj.decodeNonUtf8 === "boolean" ? obj.decodeNonUtf8 : DEFAULT_CONFIG.decodeNonUtf8,
			stripNul: typeof obj.stripNul === "boolean" ? obj.stripNul : DEFAULT_CONFIG.stripNul,
		},
		extra,
	};
}

export function loadConfig(forceReload = false, configPath = getConfigPath()): SanitizerConfig {
	try {
		const stats = statSync(configPath);
		if (
			!forceReload &&
			cachedConfigPath === configPath &&
			cachedConfigMtime === stats.mtimeMs &&
			cachedConfigSize === stats.size
		) {
			return cachedConfig;
		}
		const rawText = readFileSync(configPath, "utf8");
		const parsed = JSON.parse(rawText);
		const { config, extra } = parseConfigObject(parsed);
		cachedConfig = config;
		cachedExtraFields = extra;
		cachedConfigPath = configPath;
		cachedConfigMtime = stats.mtimeMs;
		cachedConfigSize = stats.size;
		lastWarnedError = "";
		return cachedConfig;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") {
			cachedConfig = { ...DEFAULT_CONFIG };
			cachedExtraFields = {};
			cachedConfigPath = configPath;
			cachedConfigMtime = -1;
			cachedConfigSize = -1;
			lastWarnedError = "";
			return cachedConfig;
		}
		const msg = err instanceof Error ? err.message : String(err);
		if (msg !== lastWarnedError) {
			lastWarnedError = msg;
			console.warn(`[pi-read-utf8izer] Failed to read ${configPath}, using defaults: ${msg}`);
		}
		return cachedConfigPath === configPath ? cachedConfig : { ...DEFAULT_CONFIG };
	}
}

export function saveConfig(config: SanitizerConfig, configPath = getConfigPath()): SanitizerConfig {
	// Read existing extra fields (such as `$schema`) before writing so they are never lost.
	let extra = cachedConfigPath === configPath ? { ...cachedExtraFields } : {};
	try {
		if (existsSync(configPath)) {
			const existing = JSON.parse(readFileSync(configPath, "utf8"));
			extra = parseConfigObject(existing).extra;
		}
	} catch {
		// Ignore malformed existing file when overwriting with valid config
	}

	const normalized = parseConfigObject(config).config;
	const merged = {
		...extra,
		decodeNonUtf8: normalized.decodeNonUtf8,
		stripNul: normalized.stripNul,
	};
	const serialized = `${JSON.stringify(merged, null, 2)}\n`;

	const dir = path.dirname(configPath);
	mkdirSync(dir, { recursive: true });
	const tmpPath = `${configPath}.${process.pid}.${Date.now()}.tmp`;
	try {
		writeFileSync(tmpPath, serialized, "utf8");
		renameSync(tmpPath, configPath);
	} catch {
		try {
			rmSync(tmpPath, { force: true });
		} catch {
			// Ignore temp cleanup failure
		}
		writeFileSync(configPath, serialized, "utf8");
	}

	const stats = statSync(configPath);
	cachedConfig = normalized;
	cachedExtraFields = extra;
	cachedConfigPath = configPath;
	cachedConfigMtime = stats.mtimeMs;
	cachedConfigSize = stats.size;
	lastWarnedError = "";
	return normalized;
}

export type DetectedEncoding =
	| "utf-32le"
	| "utf-32be"
	| "utf-16le"
	| "utf-16be"
	| "gb18030"
	| "big5"
	| "shift_jis"
	| "euc-jp"
	| "euc-kr"
	| "windows-1252";

type LegacyEncoding = "gb18030" | "big5" | "shift_jis" | "euc-jp" | "euc-kr" | "windows-1252";

const LEGACY_CANDIDATES: readonly LegacyEncoding[] = [
	"gb18030",
	"big5",
	"shift_jis",
	"euc-jp",
	"euc-kr",
	"windows-1252",
];

// Compact high-frequency character sets to separate Simplified (GB18030) vs Traditional (Big5)
// when both pass strict TextDecoder validation due to overlapping double-byte ranges.
const COMMON_CJK_SHARED = new Set(
	"的一是不了在人有我他中来上大为和地到以说时要就出会可也你对生能而子那得于着下自之年过发后作里用道行所然家种事成方多去法学如都同现当没动面起看定天分还进好小部其些主样理心她本前开但因只从想实日者意无力它与长把十民第公此已工使情明性知全三又关点正业外将两高间由问很最重并物手应向头文体政美相见被利二等产或新己制身果加西月话合回特代内信表化老给世位次度门任常先海通教儿原东声提立及比员解水名真论处走义各入几口认条平系气题活尔更别打女变四神总何电数安少报才结反受目太量再感建务做接察张配置件包含志信息行完功版本更设确统运正常测试成功失败错误警告提示路径目录保存打开关闭删除添加修改更新状态安装卸载，。！？；：“”（）【】《》、—…·",
);

// Top common Korean Hangul syllables (avoids awarding high scores to random Hangul Mojibake like 숌/벵/휑)
const COMMON_HANGUL = new Set(
	"이가은는을를의에에서으로와과도만하다되있없그것수들년월일시분초전후중위안밖앞뒤때곳말글사람집문길물하늘산일한국어본중영설치완료성공실패오류경고정보로그파일설정테스트시스템프로그램실행종료시작저장열기닫기읽쓰편집삭제추가변경수정검색찾선입출력결과내용목록항목옵션메뉴화면창버전업데이트사용계정권한관리서버클라이언트네트워크주소포트경로폴더이름크기날짜시간상태입니다습니다합니다됩니다하세요주세요",
);

const SIMPLIFIED_DISTINCT = new Set(
	"这们为国说时会对能发经么学现当没动起开还进些样实军无长机第体战头产制话变电报结务张个从仅传优关兴养写决创则区单卖卫厂历压号听启周响图团园围场块坚增处备复够夹夺奖套妈审宽导层岁币师带帮广应废异强录归总态惊惨惯户执扩扫扬护拟拥择括挤挥损换据捷掌排控推插搜摘播操数整断显晋晓暂术杂权条来杨极构标栈树档桥检欢残气汇汉汤沟沧泽洁浅测济浑浓涂涉涌润涨涩添渐渡温港游湾湿满源滤滥演激濒点炼烂烧热焕烦营爱爷牵猎猫独狮狱环画畅疗疯症监盘确码矿砖础硕硬离种积称税稳稿穷窃竞笔笼筑简节范荣药获萨蓝藏补装观规视览觉计订认讨让议讯记讲许论设访证评识诉词译试诗诚诞询详语误请诸诺读课调谈谋谢谨谣谦谱贝财责贤败账货质贪贫购贮贯贰贱贴贵贷贸费贺贼贾资赋赌赏赐赔赖赚赛赞赠赢赵赶趋跃车轧轨轩转轮软轰轻载较辅辆辈辉辑输辞农边达迁过迈运返还远违连迟选逊递途通适逃透逻逼遇遍遗遥遮遵邓邮邻郑酿释鉴针钉钙钛钝钞钟钠钢钦钧钩钮钱钳钻铁铅铭铬链销锁锅锋错锡锦键锯镇镜长门闪闭问闯闲间闷闹闻阀阁阅阉阎阐阔队阳阴阵阶阻附际陆陈陋陌降限陕险隐随难雏雕雾霸静韵页顶项顺须顽顾顿颁颂预颅领颇颈频颗题颜额风飘飞食饭饮饰饱饲饶饺饼饿馆马驱驳驴驶驻驼驾骂骄骆骇验骑骗骚骤鱼鲁鲜鸟鸡鸣鸭鹅鸿齐齿龄龙龟",
);

const TRADITIONAL_DISTINCT = new Set(
	"這們為國說時會對能發經麼學現當沒動起開還進些樣實軍無長機第體戰頭產製話變電報結務張個從僅傳優關興養寫決創則區單賣衛廠歷壓號聽啟周響圖團園圍場塊堅增處備復夠夾奪獎套媽審寬導層歲幣師帶幫廣應廢異強錄歸總態驚慘慣戶執擴掃揚護擬擁擇括擠揮損換據捷掌排控推插搜摘播操數整斷顯晉曉暫術雜權條來楊極構標棧樹檔橋檢歡殘氣匯漢湯溝滄澤潔淺測濟渾濃塗涉湧潤漲澀添漸渡溫港遊灣濕滿源濾濫演激瀕點煉爛燒熱煥煩營愛爺牽獵貓獨獅獄環畫暢療瘋症監盤確碼礦磚礎碩硬離種積稱稅穩稿窮竊競筆籠築簡節範榮藥獲薩藍藏補裝觀規視覽覺計訂認討讓議訊記講許論設訪證評識訴詞譯試詩誠誕詢詳語誤請諸諾讀課調談謀謝謹謠謙譜貝財責賢敗賬貨質貪貧購貯貫貳賤貼貴貸貿費賀賊賈資賦賭賞賜賠賴賺賽贊贈贏趙趕趨躍車軋軌軒轉輪軟轟輕載較輔輛輩輝輯輸辭農邊達遷過邁運返還遠違連遲選遜遞途通適逃透邏逼遇遍遺遙遮遵鄧郵鄰鄭釀釋鑑針釘鈣鈦鈍鈔鐘鈉鋼欽鈞鉤鈕錢鉗鑽鐵鉛銘鉻鏈銷鎖鍋鋒錯錫錦鍵鋸鎮鏡長門閃閉問闖閒間悶鬧聞閥閣閱閹閻闡闊隊陽陰陣階阻附際陸陳陋陌降限陝險隱隨難雛雕霧霸靜韻頁頂項順須頑顧頓頒頌預顱領頗頸頻顆題顏額風飄飛食飯飲飾飽飼饒餃餅餓館馬驅駁驢駛駐駝駕罵驕駱駭驗騎騙騷驟魚魯鮮鳥雞鳴鴨鵝鴻齊齒齡龍龜",
);

export function detectBom(buf: Uint8Array): { encoding: DetectedEncoding | "utf-8"; bomLength: number } | null {
	if (buf.length >= 4) {
		if (buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00) {
			return { encoding: "utf-32le", bomLength: 4 };
		}
		if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff) {
			return { encoding: "utf-32be", bomLength: 4 };
		}
	}
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		return { encoding: "utf-8", bomLength: 3 };
	}
	if (buf.length >= 2) {
		if (buf[0] === 0xff && buf[1] === 0xfe) {
			return { encoding: "utf-16le", bomLength: 2 };
		}
		if (buf[0] === 0xfe && buf[1] === 0xff) {
			return { encoding: "utf-16be", bomLength: 2 };
		}
	}
	return null;
}

function looksLikeKnownBinary(buf: Uint8Array): boolean {
	if (buf.length < 4) return false;
	const b0 = buf[0],
		b1 = buf[1],
		b2 = buf[2],
		b3 = buf[3];
	// ELF
	if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return true;
	// ZIP / Office / JAR
	if (b0 === 0x50 && b1 === 0x4b && (b2 === 0x03 || b2 === 0x05 || b2 === 0x07)) return true;
	// PNG
	if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return true;
	// JPEG
	if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true;
	// GIF
	if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) return true;
	// GZIP
	if (b0 === 0x1f && b1 === 0x8b) return true;
	// 7z
	if (b0 === 0x37 && b1 === 0x7a && b2 === 0xbc && b3 === 0xaf) return true;
	// RAR
	if (b0 === 0x52 && b1 === 0x61 && b2 === 0x72 && b3 === 0x21) return true;
	// WASM
	if (b0 === 0x00 && b1 === 0x61 && b2 === 0x73 && b3 === 0x6d) return true;
	// PDF
	if (buf.length >= 5 && b0 === 0x25 && b1 === 0x50 && b2 === 0x44 && b3 === 0x46 && buf[4] === 0x2d) return true;
	// SQLite
	if (
		buf.length >= 16 &&
		b0 === 0x53 &&
		b1 === 0x51 &&
		b2 === 0x4c &&
		b3 === 0x69 &&
		buf[4] === 0x74 &&
		buf[5] === 0x65 &&
		buf[15] === 0x00
	) {
		return true;
	}
	// PE/MZ executable (only when NUL bytes exist in header region)
	if (b0 === 0x4d && b1 === 0x5a && buf.subarray(0, Math.min(buf.length, 256)).includes(0x00)) {
		return true;
	}
	// Mach-O / Java class
	if (
		(b0 === 0xca && b1 === 0xfe && b2 === 0xba && b3 === 0xbe) ||
		(b0 === 0xcf && b1 === 0xfa && b2 === 0xed && b3 === 0xfe) ||
		(b0 === 0xce && b1 === 0xfa && b2 === 0xed && b3 === 0xfe)
	) {
		return true;
	}
	return false;
}

/**
 * Control characters that legitimately appear in logs/reports:
 * - 0x09 (\t), 0x0A (\n), 0x0D (\r)
 * - 0x0B (\v), 0x0C (\f), 0x1B (ANSI ESC in colored terminal logs)
 */
function isAllowedTextControl(cp: number): boolean {
	return cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x0b || cp === 0x0c || cp === 0x1b;
}

function isBadControlCodePoint(cp: number): boolean {
	if (cp === 0x00 || cp === 0x7f) return true;
	if (cp < 0x20 && !isAllowedTextControl(cp)) return true;
	// C1 control characters
	if (cp >= 0x80 && cp <= 0x9f) return true;
	return false;
}

function isWithinAllowedControlBudget(badControl: number, total: number): boolean {
	if (badControl === 0) return true;
	if (total < 500) return false;
	return badControl / total <= 0.002;
}

function isReasonableTextCodePoint(cp: number): boolean {
	if (isAllowedTextControl(cp)) return true;
	if (cp >= 0x20 && cp <= 0x7e) return true; // ASCII printable
	if (cp >= 0x00a0 && cp <= 0x024f) return true; // Latin-1 / Extended
	if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xfeff) return true; // ZWJ, Variation Selectors, BOM
	if (cp >= 0x2000 && cp <= 0x27bf) return true; // General punct, arrows, math, box drawing, symbols, dingbats
	if (cp >= 0x3000 && cp <= 0x30ff) return true; // CJK punct + Hiragana + Katakana
	if (cp >= 0x3400 && cp <= 0x4dbf) return true; // CJK Extension A
	if (cp >= 0x4e00 && cp <= 0x9fff) return true; // CJK Unified Ideographs
	if (cp >= 0xac00 && cp <= 0xd7af) return true; // Hangul
	if (cp >= 0xff00 && cp <= 0xffef) return true; // Fullwidth forms
	if (cp >= 0x1f000 && cp <= 0x1faff) return true; // Emoji & supplemental symbols
	if (cp >= 0x20000 && cp <= 0x323af) return true; // CJK Extensions B-I
	return false;
}

export function decodeUtf32(
	buf: Uint8Array,
	littleEndian: boolean,
	options: { fatal?: boolean; stripBom?: boolean } = {},
): string {
	const alignedLen = buf.byteLength & ~3;
	const view = new DataView(buf.buffer, buf.byteOffset, alignedLen);
	const chunks: string[] = [];
	let current: number[] = [];
	let start = 0;

	if (options.stripBom !== false && alignedLen >= 4) {
		if (view.getUint32(0, littleEndian) === 0xfeff) {
			start = 4;
		}
	}

	for (let i = start; i < alignedLen; i += 4) {
		const cp = view.getUint32(i, littleEndian);
		if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
			if (options.fatal) {
				throw new RangeError(`Invalid UTF-32 code point: 0x${cp.toString(16)}`);
			}
			current.push(0xfffd);
		} else {
			current.push(cp);
		}
		if (current.length >= 4096) {
			chunks.push(String.fromCodePoint(...current));
			current = [];
		}
	}
	if (current.length > 0) {
		chunks.push(String.fromCodePoint(...current));
	}
	return chunks.join("");
}

function scoreUtfText(text: string): { ok: boolean; score: number; highConfidenceCjkOrKanaRatio: number } {
	let total = 0;
	let fatalInvalid = 0;
	let badControl = 0;
	let reasonable = 0;
	let highConfidenceCjkOrKana = 0;
	let score = 0;

	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		total++;
		if (cp === 0x00 || cp === 0xfffd) {
			fatalInvalid++;
			continue;
		}
		if (isBadControlCodePoint(cp)) {
			badControl++;
			score -= 6;
			continue;
		}
		if ((cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xf900 && cp <= 0xfaff)) {
			score -= 6;
			continue;
		}
		if (isReasonableTextCodePoint(cp)) {
			reasonable++;
		}
		if (isAllowedTextControl(cp) || (cp >= 0x20 && cp <= 0x7e)) {
			score += 2;
		} else if (COMMON_CJK_SHARED.has(ch) || SIMPLIFIED_DISTINCT.has(ch) || TRADITIONAL_DISTINCT.has(ch)) {
			highConfidenceCjkOrKana++;
			score += 3.5;
		} else if (cp >= 0x3040 && cp <= 0x30ff) {
			highConfidenceCjkOrKana++;
			score += 3.5; // Kana
		} else if (cp >= 0xac00 && cp <= 0xd7af) {
			if (COMMON_HANGUL.has(ch)) {
				highConfidenceCjkOrKana++;
				score += 3;
			} else {
				score += 0.5;
			}
		} else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x323af)) {
			score += 0.8;
		} else if (cp >= 0x3000 && cp <= 0x303f) {
			highConfidenceCjkOrKana++;
			score += 2;
		} else if (cp >= 0xff00 && cp <= 0xff5e) {
			highConfidenceCjkOrKana++;
			score += 2;
		} else if ((cp >= 0x2000 && cp <= 0x27bf) || (cp >= 0x1f000 && cp <= 0x1faff)) {
			score += 1.5;
		} else {
			score -= 2;
		}
	}

	if (total === 0 || fatalInvalid > 0) {
		return { ok: false, score: -Infinity, highConfidenceCjkOrKanaRatio: 0 };
	}
	if (!isWithinAllowedControlBudget(badControl, total)) {
		return { ok: false, score: -Infinity, highConfidenceCjkOrKanaRatio: 0 };
	}
	if (reasonable / total < 0.85) {
		return { ok: false, score: -Infinity, highConfidenceCjkOrKanaRatio: 0 };
	}
	return {
		ok: true,
		score: score / total,
		highConfidenceCjkOrKanaRatio: highConfidenceCjkOrKana / total,
	};
}

function detectBomlessUtf32(sample: Uint8Array, fileSize: number): "utf-32le" | "utf-32be" | null {
	if (fileSize < 4 || fileSize % 4 !== 0) return null;
	const slice = sample.subarray(0, Math.min(sample.length, 4096) & ~3);
	if (slice.length < 4) return null;

	const candidates: Array<{ enc: "utf-32le" | "utf-32be"; le: boolean }> = [
		{ enc: "utf-32le", le: true },
		{ enc: "utf-32be", le: false },
	];

	let best: { enc: "utf-32le" | "utf-32be"; score: number } | null = null;
	for (const c of candidates) {
		try {
			const text = decodeUtf32(slice, c.le, { fatal: true, stripBom: false });
			const res = scoreUtfText(text);
			if (res.ok && res.score > 0.5 && (!best || res.score > best.score)) {
				best = { enc: c.enc, score: res.score };
			}
		} catch {
			// Invalid UTF-32 code point
		}
	}
	return best?.enc ?? null;
}

function detectBomlessUtf16(
	sample: Uint8Array,
	fileSize: number,
	requireHighCjkConfidence = false,
): { enc: "utf-16le" | "utf-16be"; score: number } | null {
	if (fileSize < 2 || fileSize % 2 !== 0) return null;
	const sliceLen = Math.min(sample.length, 4096) & ~1;
	const slice = sample.subarray(0, sliceLen);
	if (slice.length < 2) return null;
	const sliceIsPrefix = slice.length < fileSize;

	let evenNuls = 0;
	let oddNuls = 0;
	const pairs = slice.length / 2;
	for (let i = 0; i < slice.length; i += 2) {
		if (slice[i] === 0x00) evenNuls++;
		if (slice[i + 1] === 0x00) oddNuls++;
	}

	const candidates: Array<{ enc: "utf-16le" | "utf-16be"; nulBias: number; tieBreak: number }> = [
		{ enc: "utf-16le", nulBias: (oddNuls - evenNuls) / pairs, tieBreak: 0.05 },
		{ enc: "utf-16be", nulBias: (evenNuls - oddNuls) / pairs, tieBreak: 0 },
	];

	let best: { enc: "utf-16le" | "utf-16be"; score: number } | null = null;
	for (const c of candidates) {
		try {
			// Pass `stream: sliceIsPrefix` so a trailing high surrogate at the 4KB boundary is not falsely rejected.
			const text = new TextDecoder(c.enc, { fatal: true, ignoreBOM: true }).decode(slice, {
				stream: sliceIsPrefix,
			});
			const res = scoreUtfText(text);
			if (!res.ok) continue;
			if (requireHighCjkConfidence && res.highConfidenceCjkOrKanaRatio < 0.6) continue;
			const totalScore = res.score + c.nulBias * 2 + c.tieBreak;
			if (totalScore > 0.5 && (!best || totalScore > best.score)) {
				best = { enc: c.enc, score: totalScore };
			}
		} catch {
			// Invalid surrogate sequence
		}
	}
	return best;
}

function scoreLegacyCandidate(enc: LegacyEncoding, text: string): number {
	let total = 0;
	let nonAscii = 0;
	let fatalInvalid = 0;
	let badControl = 0;
	let score = 0;
	let hiragana = 0;
	let fullKatakana = 0;
	let halfKatakana = 0;
	let hangul = 0;
	let commonHangul = 0;
	let hanja = 0;
	let latinAccent = 0;

	for (const ch of text) {
		const cp = ch.codePointAt(0)!;
		total++;
		if (cp === 0x00 || cp === 0xfffd) {
			fatalInvalid++;
			continue;
		}
		if (cp < 0x80) {
			if (isBadControlCodePoint(cp)) badControl++;
			continue;
		}
		nonAscii++;
		if (isBadControlCodePoint(cp)) {
			badControl++;
			score -= 6;
			continue;
		}
		// Private Use Area & CJK Compatibility Ideographs are strong Mojibake footprints
		if ((cp >= 0xe000 && cp <= 0xf8ff) || (cp >= 0xf900 && cp <= 0xfaff)) {
			score -= 8;
			continue;
		}

		// Kana (Japanese strong signal)
		if (cp >= 0x3040 && cp <= 0x309f) {
			hiragana++;
			score += enc === "shift_jis" || enc === "euc-jp" ? 5.5 : -2;
			continue;
		}
		if (cp >= 0x30a0 && cp <= 0x30ff) {
			fullKatakana++;
			score += enc === "shift_jis" || enc === "euc-jp" ? 4.5 : -1.5;
			continue;
		}
		if (cp >= 0xff61 && cp <= 0xff9f) {
			// Half-width Katakana: very common false artifact when Shift_JIS misreads Chinese
			halfKatakana++;
			score -= 4;
			continue;
		}

		// Hangul (Korean strong signal — distinguish frequent syllables from random Hangul Mojibake)
		if (cp >= 0xac00 && cp <= 0xd7af) {
			hangul++;
			if (enc === "euc-kr") {
				if (COMMON_HANGUL.has(ch)) {
					commonHangul++;
					score += 4.5;
				} else {
					score += 0.5;
				}
			} else {
				score -= 2;
			}
			continue;
		}

		// Simplified / Traditional Chinese & shared high-frequency CJK
		if (enc === "gb18030") {
			if (SIMPLIFIED_DISTINCT.has(ch)) {
				score += 4.5;
				continue;
			}
			if (COMMON_CJK_SHARED.has(ch)) {
				score += 3.5;
				continue;
			}
			if (cp >= 0x4e00 && cp <= 0x9fff) {
				score += 0.3;
				continue;
			}
		} else if (enc === "big5") {
			if (TRADITIONAL_DISTINCT.has(ch)) {
				score += 4.5;
				continue;
			}
			if (COMMON_CJK_SHARED.has(ch)) {
				score += 3.5;
				continue;
			}
			if (cp >= 0x4e00 && cp <= 0x9fff) {
				score += 0.3;
				continue;
			}
		} else if (enc === "shift_jis" || enc === "euc-jp") {
			if (COMMON_CJK_SHARED.has(ch)) {
				score += 1.5;
				continue;
			}
			if (cp >= 0x4e00 && cp <= 0x9fff) {
				score += 0.2;
				continue;
			}
		} else if (enc === "euc-kr") {
			if (cp >= 0x4e00 && cp <= 0x9fff) {
				hanja++;
				score -= 0.5;
				continue;
			}
		} else if (enc === "windows-1252") {
			// Genuine Western European characters & typographic punctuation
			if (
				(cp >= 0x00c0 && cp <= 0x00ff && cp !== 0x00d7 && cp !== 0x00f7) ||
				cp === 0x2013 ||
				cp === 0x2014 ||
				cp === 0x2018 ||
				cp === 0x2019 ||
				cp === 0x201c ||
				cp === 0x201d ||
				cp === 0x2026 ||
				cp === 0x20ac ||
				cp === 0x00a0 ||
				cp === 0x00a9 ||
				cp === 0x00ae ||
				cp === 0x00b0
			) {
				latinAccent++;
				score += 1.2;
				continue;
			}
			score -= 2;
			continue;
		}

		// CJK / fullwidth punctuation
		if ((cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xff5e) || (cp >= 0x2010 && cp <= 0x2027)) {
			score += 2;
			continue;
		}

		// Box drawing / Greek / Cyrillic / rare extension characters -> mild penalty
		score -= 2;
	}

	if (nonAscii === 0 || fatalInvalid > 0 || !isWithinAllowedControlBudget(badControl, total)) {
		return -Infinity;
	}

	let avg = score / nonAscii;

	// If Shift_JIS has lots of half-width Katakana and zero Hiragana, strongly penalize
	if (enc === "shift_jis" && halfKatakana > 0 && hiragana === 0) {
		avg -= 3;
	}
	// If Japanese encoding has Kana, give extra coherence boost
	if ((enc === "shift_jis" || enc === "euc-jp") && hiragana + fullKatakana >= 2) {
		avg += 1.0;
	}
	// If Korean encoding has predominantly Hangul (especially common syllables), boost;
	// if Hanja dominates over Hangul (typical GBK-as-EUC-KR Mojibake), penalize heavily.
	if (enc === "euc-kr") {
		if (hanja > hangul) {
			avg -= 3.5;
		} else if (commonHangul >= 2 && hangul / nonAscii >= 0.5) {
			avg += 1.0;
		}
	}
	// For Windows-1252, penalize if non-ASCII density looks like Mojibake (>35% dense Latin-1 accents)
	if (enc === "windows-1252") {
		const nonAsciiRatio = nonAscii / Math.max(1, text.length);
		if (nonAsciiRatio > 0.35 || latinAccent / nonAscii < 0.7) {
			avg -= 2.5;
		}
	}

	// Small deterministic tie-breaker favoring Chinese Windows defaults (gb18030 > big5 > ...)
	const priorityTieBreak: Record<LegacyEncoding, number> = {
		gb18030: 0.15,
		big5: 0.1,
		shift_jis: 0.06,
		"euc-jp": 0.04,
		"euc-kr": 0.03,
		"windows-1252": 0.0,
	};

	return avg + priorityTieBreak[enc];
}

export function detectNonUtf8Encoding(
	sample: Uint8Array,
	fileSize = sample.length,
	options: { isPrefix?: boolean; skipBom?: boolean } = {},
): DetectedEncoding | null {
	if (sample.length === 0) return null;

	// Layer 1: Exact BOM match (only at file offset 0)
	if (!options.skipBom) {
		const bom = detectBom(sample);
		if (bom) {
			return bom.encoding === "utf-8" ? null : bom.encoding;
		}
		if (looksLikeKnownBinary(sample)) return null;
	}

	// Layer 2: NUL bytes present -> test BOM-less UTF-32 then BOM-less UTF-16
	if (sample.includes(0x00)) {
		const utf32 = detectBomlessUtf32(sample, fileSize);
		if (utf32) return utf32;
		const utf16 = detectBomlessUtf16(sample, fileSize, false);
		if (utf16) return utf16.enc;
		// Otherwise treat as binary (do not garble-decode)
		return null;
	}

	// Confirm sample is NOT valid UTF-8 before running legacy heuristics
	const isPrefix = options.isPrefix ?? sample.length < fileSize;
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: isPrefix });
		return null; // Valid UTF-8
	} catch {
		// Confirmed non-UTF-8
	}

	// Layer 3: Strict-decode + score legacy encodings (plus pure-CJK BOM-less UTF-16 without 0x00 bytes)
	let best: { enc: DetectedEncoding; score: number } | null = null;
	for (const enc of LEGACY_CANDIDATES) {
		let decoded: string;
		try {
			decoded = new TextDecoder(enc, { fatal: true }).decode(sample, { stream: isPrefix });
		} catch {
			continue;
		}
		const score = scoreLegacyCandidate(enc, decoded);
		if (score > 0.5 && (!best || score > best.score)) {
			best = { enc, score };
		}
	}

	// Check BOM-less pure-CJK UTF-16 (where every code unit has non-zero high & low bytes, so no 0x00 appeared)
	if (fileSize >= 4 && fileSize % 2 === 0 && sample.length % 2 === 0) {
		const pureUtf16 = detectBomlessUtf16(sample, fileSize, true);
		if (pureUtf16 && (!best || pureUtf16.score > best.score)) {
			best = pureUtf16;
		}
	}

	return best?.enc ?? null;
}

export function decodeBufferWithEncoding(
	buf: Uint8Array,
	encoding: DetectedEncoding,
	options: { stream?: boolean } = {},
): string {
	if (encoding === "utf-32le") {
		return decodeUtf32(buf, true, { fatal: false, stripBom: true });
	}
	if (encoding === "utf-32be") {
		return decodeUtf32(buf, false, { fatal: false, stripBom: true });
	}
	if (encoding === "utf-16le" || encoding === "utf-16be") {
		const aligned = buf.subarray(0, buf.byteLength & ~1);
		return new TextDecoder(encoding, { ignoreBOM: false }).decode(aligned, { stream: options.stream ?? false });
	}
	return new TextDecoder(encoding, { fatal: false }).decode(buf, { stream: options.stream ?? false });
}

function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) {
		return filePath;
	}
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\") ?? "";
	return `${match[1].toUpperCase()}:\\${suffix}`;
}

function normalizeSinglePath(rawPath: string, cwd: string): string {
	let p = rawPath;
	if (process.platform === "win32") {
		p = normalizeWindowsShellPath(p);
	}
	if (p === "~") {
		p = os.homedir();
	} else if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) {
		p = path.join(os.homedir(), p.slice(2));
	} else if (/^file:\/\//i.test(p)) {
		try {
			p = fileURLToPath(p);
		} catch {
			// Fall back to raw path if file URL is malformed
		}
	}
	const normCwd = process.platform === "win32" ? normalizeWindowsShellPath(cwd) : cwd;
	return path.isAbsolute(p) ? path.resolve(p) : path.resolve(normCwd, p);
}

const UNICODE_SPACES_RE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

function buildPathSpellingVariants(filePath: string): string[] {
	const baseVariants = (s: string): string[] => {
		const nfd = s.normalize("NFD");
		return [
			s,
			s.replace(/ (AM|PM)\./gi, "\u202F$1."),
			nfd,
			s.replace(/'/g, "\u2019"),
			nfd.replace(/'/g, "\u2019"),
		];
	};
	return [...baseVariants(filePath), ...baseVariants(filePath.replace(UNICODE_SPACES_RE, " "))];
}

export function resolveReadPath(rawPath: string, cwd: string): string {
	const trimmed = rawPath.trim();
	const candidates: string[] = [];
	const seen = new Set<string>();

	const pushVariants = (input: string) => {
		for (const variant of buildPathSpellingVariants(input)) {
			const resolved = normalizeSinglePath(variant, cwd);
			if (!seen.has(resolved)) {
				seen.add(resolved);
				candidates.push(resolved);
			}
		}
	};

	// Try exact path (including `@scope/pkg/...` relative paths!) first
	pushVariants(trimmed);
	// Only fall back to stripping a leading `@` mention prefix if `@...` itself does not exist
	if (trimmed.startsWith("@") && trimmed.length > 1) {
		pushVariants(trimmed.slice(1));
	}

	for (const candidate of candidates) {
		try {
			lstatSync(candidate);
			return candidate;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code && code !== "ENOENT") {
				return candidate;
			}
		}
	}

	return candidates[0] ?? normalizeSinglePath(trimmed, cwd);
}

/**
 * Slice a UTF-8 string to at most `maxBytes` without splitting a multi-byte UTF-8 character in half.
 */
export function sliceUtf8Cleanly(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;

	let end = maxBytes;
	// If `buf[end]` is a UTF-8 continuation byte (10xxxxxx), walk back to its lead byte and drop the incomplete sequence.
	if ((buf[end] & 0xc0) === 0x80) {
		while (end > 0 && (buf[end] & 0xc0) === 0x80) {
			end--;
		}
	}
	return buf.subarray(0, end).toString("utf8");
}

interface FormattedReadOutput {
	body: string;
	isError: boolean;
	truncation?: ReadTruncationMetadata;
}

function formatDecodedLines(
	decoded: string,
	offset?: number,
	limit?: number,
	stripNul = true,
	capped = false,
): FormattedReadOutput {
	let normalized = decoded.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	if (stripNul) {
		normalized = normalized.replace(/\0/g, "");
	}

	const allLines = normalized.length === 0 ? [""] : normalized.split("\n");
	const totalFileLines =
		allLines.length > 1 && allLines[allLines.length - 1] === ""
			? allLines.length - 1
			: allLines.length;
	const totalLabel = capped ? `${totalFileLines}+` : `${totalFileLines}`;

	const startLine =
		typeof offset === "number" && Number.isFinite(offset) && offset > 0
			? Math.floor(offset) - 1
			: 0;
	const startLineDisplay = startLine + 1;

	if (startLine >= totalFileLines) {
		return {
			body: `Offset ${offset} is beyond end of file (${totalLabel} lines total)`,
			isError: true,
		};
	}

	if (typeof limit === "number" && Number.isFinite(limit) && Math.floor(limit) <= 0) {
		return {
			body: "",
			isError: false,
		};
	}

	const endLimit =
		typeof limit === "number" && Number.isFinite(limit) && limit > 0
			? Math.min(startLine + Math.floor(limit), totalFileLines)
			: totalFileLines;

	const selectedSlice = allLines.slice(startLine, endLimit);
	const selectedJoinedBytes = Buffer.byteLength(selectedSlice.join("\n"), "utf8");
	const selectedLineCount = selectedSlice.length;

	const outLines: string[] = [];
	let outBytes = 0;
	let truncatedBy: "lines" | "bytes" | null = null;
	let lastLinePartial = false;

	for (let i = startLine; i < endLimit; i++) {
		if (outLines.length >= MAX_LINES) {
			truncatedBy = "lines";
			break;
		}
		const line = allLines[i] ?? "";
		const lineBytes = Buffer.byteLength(line, "utf8") + (outLines.length > 0 ? 1 : 0);
		if (outBytes + lineBytes > MAX_BYTES) {
			if (outLines.length === 0) {
				const sliced = sliceUtf8Cleanly(line, MAX_BYTES);
				outLines.push(sliced);
				outBytes = Buffer.byteLength(sliced, "utf8");
				lastLinePartial = true;
			}
			truncatedBy = "bytes";
			break;
		}
		outLines.push(line);
		outBytes += lineBytes;
	}

	const rawContent = outLines.join("\n");
	if (truncatedBy) {
		const endDisplay = startLineDisplay + outLines.length - 1;
		const nextOffset = endDisplay + 1;
		const suffix =
			truncatedBy === "lines"
				? `\n\n[Showing lines ${startLineDisplay}-${endDisplay} of ${totalLabel}. Use offset=${nextOffset} to continue.]`
				: lastLinePartial
					? `\n\n[Line ${startLineDisplay} exceeds ${MAX_BYTES / 1024}KB limit; showing clean UTF-8 prefix of line ${startLineDisplay} (${totalLabel} lines total).]`
					: `\n\n[Showing lines ${startLineDisplay}-${endDisplay} of ${totalLabel} (${MAX_BYTES / 1024}KB limit). Use offset=${nextOffset} to continue.]`;
		return {
			body: rawContent + suffix,
			isError: false,
			truncation: {
				truncated: true,
				truncatedBy,
				totalLines: selectedLineCount,
				totalBytes: selectedJoinedBytes,
				outputLines: outLines.length,
				outputBytes: Buffer.byteLength(rawContent, "utf8"),
				lastLinePartial,
				firstLineExceedsLimit: false,
				maxLines: MAX_LINES,
				maxBytes: MAX_BYTES,
			},
		};
	}

	if (endLimit < totalFileLines) {
		const remaining = totalFileLines - endLimit;
		const nextOffset = endLimit + 1;
		return {
			body: `${rawContent}\n\n[${remaining}${capped ? "+" : ""} more lines in file. Use offset=${nextOffset} to continue.]`,
			isError: false,
		};
	}

	return {
		body: rawContent,
		isError: false,
	};
}

function isPureAsciiNotNul(buf: Uint8Array): boolean {
	for (let i = 0; i < buf.length; i++) {
		const b = buf[i];
		if (b === 0x00 || b >= 0x80) return false;
	}
	return true;
}

async function readExactRange(
	handle: Awaited<ReturnType<typeof fsOpen>>,
	position: number,
	length: number,
): Promise<Buffer> {
	const buf = Buffer.alloc(length);
	let total = 0;
	while (total < length) {
		const res = await handle.read(buf, total, length - total, position + total);
		if (res.bytesRead === 0) break;
		total += res.bytesRead;
	}
	return total === length ? buf : buf.subarray(0, total);
}

/**
 * When the first 16 KiB of a file is pure 7-bit ASCII, scan forward up to `maxScanBytes`
 * to find the first non-ASCII or NUL byte and return a 16 KiB detection window around it.
 */
async function seekFirstNonAsciiWindow(
	handle: Awaited<ReturnType<typeof fsOpen>>,
	startOffset: number,
	fileSize: number,
): Promise<{ window: Uint8Array; isPrefix: boolean } | null> {
	const scanLimit = Math.min(fileSize, MAX_DECODE_FILE_BYTES);
	const chunkBuf = Buffer.alloc(Math.min(ASCII_SCAN_CHUNK_BYTES, Math.max(1, scanLimit - startOffset)));
	let pos = startOffset;

	while (pos < scanLimit) {
		const toRead = Math.min(chunkBuf.length, scanLimit - pos);
		const res = await handle.read(chunkBuf, 0, toRead, pos);
		if (res.bytesRead === 0) break;

		for (let i = 0; i < res.bytesRead; i++) {
			const b = chunkBuf[i];
			if (b === 0x00 || b >= 0x80) {
				// Align window start to 4 bytes with up to 64 bytes of preceding ASCII context
				const hitOffset = pos + i;
				const winStart = Math.max(0, (hitOffset - 64) & ~3);
				const winLen = Math.min(DETECT_SAMPLE_BYTES, fileSize - winStart);
				const win = await readExactRange(handle, winStart, winLen);
				return {
					window: win,
					isPrefix: winStart + win.length < fileSize,
				};
			}
		}
		pos += res.bytesRead;
	}

	return null;
}

export interface DecodedFileResult {
	encoding: DetectedEncoding;
	/** Display text including optional cap notice and `[pi-read-utf8izer: decoded from ...]` footer. */
	text: string;
	/** Clean decoded body without extension footer annotations (safe for programmatic `structuredContent`). */
	cleanBody: string;
	isError: boolean;
	truncation?: ReadTruncationMetadata;
}

export async function tryDecodeNonUtf8File(
	rawPath: string,
	cwd: string,
	offset?: number,
	limit?: number,
	stripNul = true,
): Promise<DecodedFileResult | null> {
	const fullPath = resolveReadPath(rawPath, cwd);
	const handle = await fsOpen(fullPath, "r");
	try {
		const stats = await handle.stat();
		if (stats.size === 0) return null;

		const sampleLen = Math.min(stats.size, DETECT_SAMPLE_BYTES);
		const sample = await readExactRange(handle, 0, sampleLen);
		if (sample.length === 0) return null;

		let encoding = detectNonUtf8Encoding(sample, stats.size, {
			isPrefix: sample.length < stats.size,
			skipBom: false,
		});

		// Fix #2: If the leading 16 KiB was pure ASCII, scan ahead for the first non-ASCII / NUL byte
		if (
			!encoding &&
			stats.size > sample.length &&
			!detectBom(sample) &&
			!looksLikeKnownBinary(sample) &&
			isPureAsciiNotNul(sample)
		) {
			const sought = await seekFirstNonAsciiWindow(handle, sample.length, stats.size);
			if (sought) {
				encoding = detectNonUtf8Encoding(sought.window, stats.size, {
					isPrefix: sought.isPrefix,
					skipBom: true,
				});
			}
		}

		if (!encoding) return null;

		// Read full file (up to cap), reusing sample if entire file already fits in sample
		let fileSlice: Uint8Array;
		let capped = false;
		if (stats.size <= sample.length) {
			fileSlice = sample;
		} else {
			let readLen = Math.min(stats.size, MAX_DECODE_FILE_BYTES);
			capped = stats.size > MAX_DECODE_FILE_BYTES;
			if (encoding === "utf-32le" || encoding === "utf-32be") {
				readLen = readLen & ~3;
			} else if (encoding === "utf-16le" || encoding === "utf-16be") {
				readLen = readLen & ~1;
			}
			fileSlice = await readExactRange(handle, 0, readLen);
		}

		const decoded = decodeBufferWithEncoding(fileSlice, encoding, { stream: capped });
		const formatted = formatDecodedLines(decoded, offset, limit, stripNul, capped);
		if (formatted.isError) {
			return {
				encoding,
				text: formatted.body,
				cleanBody: formatted.body,
				isError: true,
			};
		}

		let displayText = formatted.body;
		if (capped) {
			displayText += `\n\n[pi-read-utf8izer: file exceeded ${MAX_DECODE_FILE_BYTES / (1024 * 1024)}MB decode cap; decoded prefix only.]`;
		}
		displayText += `\n\n[pi-read-utf8izer: decoded from ${encoding} to UTF-8]`;

		return {
			encoding,
			text: displayText,
			cleanBody: formatted.body,
			isError: false,
			truncation: formatted.truncation,
		};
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

/**
 * Recursively strip U+0000 from strings inside arbitrary JSON-like values (e.g. `toolCall.arguments`
 * or `structuredContent`), returning `{ value, changed }` without mutating untouched subtrees.
 */
function sanitizeStructuredValue(value: unknown, depth = 0): { value: unknown; changed: boolean } {
	if (depth > 32 || value === null || value === undefined) {
		return { value, changed: false };
	}
	if (typeof value === "string") {
		return stripNulFromString(value);
	}
	if (Array.isArray(value)) {
		let changed = false;
		const copy = value.map((item) => {
			const res = sanitizeStructuredValue(item, depth + 1);
			if (res.changed) changed = true;
			return res.value;
		});
		return changed ? { value: copy, changed: true } : { value, changed: false };
	}
	if (typeof value === "object") {
		const obj = value as Record<string, unknown>;
		let changed = false;
		const next: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(obj)) {
			const kl = stripNulFromString(k);
			const vr = sanitizeStructuredValue(v, depth + 1);
			if (kl.changed || vr.changed) changed = true;
			next[kl.value] = vr.value;
		}
		return changed ? { value: next, changed: true } : { value, changed: false };
	}
	return { value, changed: false };
}

function sanitizeStringField(record: Record<string, unknown>, field: string): boolean {
	const val = record[field];
	if (typeof val !== "string") return false;
	const res = stripNulFromString(val);
	if (res.changed) {
		record[field] = res.value;
		return true;
	}
	return false;
}

/**
 * Sanitize U+0000 across all Pi `AgentMessage` shapes (`system`, `user`, `assistant`, `toolResult`,
 * `bashExecution`, `custom`, `branchSummary`, `compactionSummary`) while leaving opaque provider
 * cryptographic signatures (`textSignature`, `thinkingSignature`, `thoughtSignature`) untouched.
 */
export function sanitizeMessageInPlace(msg: unknown): boolean {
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
			if (b.type === "image") continue; // Base64 image data never needs text stripping
			if (sanitizeStringField(b, "text")) changed = true;
			if (sanitizeStringField(b, "thinking")) changed = true;
			if (b.type === "toolCall" && b.arguments && typeof b.arguments === "object") {
				const argRes = sanitizeStructuredValue(b.arguments);
				if (argRes.changed) {
					b.arguments = argRes.value;
					changed = true;
				}
			}
		}
	}

	// SystemMessage.sections: Record<string, string | null> (includes AGENTS.md / skills / rules)
	if (record.sections && typeof record.sections === "object" && !Array.isArray(record.sections)) {
		const sections = record.sections as Record<string, unknown>;
		for (const [k, v] of Object.entries(sections)) {
			if (typeof v === "string") {
				const res = stripNulFromString(v);
				if (res.changed) {
					sections[k] = res.value;
					changed = true;
				}
			}
		}
	}

	// BashExecutionMessage (`!cmd` in TUI / RPC bash)
	if (sanitizeStringField(record, "output")) changed = true;
	if (sanitizeStringField(record, "command")) changed = true;

	// BranchSummaryMessage & CompactionSummaryMessage
	if (sanitizeStringField(record, "summary")) changed = true;

	// Assistant / legacy fields
	if (sanitizeStringField(record, "reasoning_content")) changed = true;
	if (sanitizeStringField(record, "errorMessage")) changed = true;

	return changed;
}

const ALTERNATING_UTF16_NUL_RE = /(?:[^\0]\0){4,}|(?:\0[^\0]){4,}/;

function looksLikeMisdecodedUtf16Or32Text(text: string): boolean {
	if (!text.includes("\0")) return false;
	if (text.includes("\uFFFD\uFFFD")) return true;
	return ALTERNATING_UTF16_NUL_RE.test(text);
}

function formatStatusLine(cfg: SanitizerConfig, configPath: string): string {
	return `pi-read-utf8izer: stripNul=${cfg.stripNul ? "ON" : "OFF"}, decodeNonUtf8=${cfg.decodeNonUtf8 ? "ON" : "OFF"} (${configPath})`;
}

const COMMAND_COMPLETIONS = [
	{ value: "strip on", label: "strip on", description: "Enable NUL (U+0000) stripping for tool results & context" },
	{ value: "strip off", label: "strip off", description: "Disable NUL (U+0000) stripping for tool results & context" },
	{ value: "strip toggle", label: "strip toggle", description: "Toggle NUL (U+0000) stripping on/off" },
	{ value: "decode on", label: "decode on", description: "Enable non-UTF-8 decoding for read" },
	{ value: "decode off", label: "decode off", description: "Disable non-UTF-8 decoding for read" },
	{ value: "decode toggle", label: "decode toggle", description: "Toggle non-UTF-8 decoding for read" },
	{ value: "status", label: "status", description: "Show current settings and config file path" },
	{ value: "reload", label: "reload", description: "Reload config from pi-read-utf8izer.json" },
];

export default function (pi: ExtensionAPI) {
	// Prime config on extension load
	loadConfig(true);

	pi.registerCommand("utf8izer", {
		description: "Configure non-UTF-8 decoding and NUL (U+0000) stripping (strip on|off|toggle | decode on|off|toggle | status | reload)",
		getArgumentCompletions: (argumentPrefix) => {
			const needle = argumentPrefix.trim().toLowerCase();
			const filtered = COMMAND_COMPLETIONS.filter((item) => item.value.startsWith(needle));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const configPath = getConfigPath();
			const current = loadConfig(true, configPath);
			const tokens = args.trim().toLowerCase().split(/\s+/).filter(Boolean);

			const notify = (msg: string, level: "info" | "warning" | "error" = "info") => {
				if (ctx.hasUI) {
					ctx.ui.notify(msg, level);
				} else {
					console.log(msg);
				}
			};

			if (tokens.length === 0) {
				if (ctx.hasUI) {
					const optToggleNul = `stripNul: ${current.stripNul ? "ON -> OFF" : "OFF -> ON"} (清理工具输出与上下文中的 NUL U+0000)`;
					const optToggleDecode = `decodeNonUtf8: ${current.decodeNonUtf8 ? "ON -> OFF" : "OFF -> ON"} (read 自动解码非 UTF-8 文件)`;
					const optReload = `Reload config (${configPath})`;
					const choice = await ctx.ui.select("pi-read-utf8izer settings", [
						optToggleNul,
						optToggleDecode,
						optReload,
					]);
					if (!choice) return;
					if (choice === optToggleNul) {
						const next = saveConfig({ ...current, stripNul: !current.stripNul }, configPath);
						notify(`Saved: ${formatStatusLine(next, configPath)}`);
					} else if (choice === optToggleDecode) {
						const next = saveConfig({ ...current, decodeNonUtf8: !current.decodeNonUtf8 }, configPath);
						notify(`Saved: ${formatStatusLine(next, configPath)}`);
					} else if (choice === optReload) {
						const reloaded = loadConfig(true, configPath);
						notify(`Reloaded: ${formatStatusLine(reloaded, configPath)}`);
					}
					return;
				}
				notify(formatStatusLine(current, configPath));
				return;
			}

			const [cmd, sub] = tokens;
			if (cmd === "status") {
				notify(formatStatusLine(current, configPath));
				return;
			}
			if (cmd === "reload") {
				const reloaded = loadConfig(true, configPath);
				notify(`Reloaded: ${formatStatusLine(reloaded, configPath)}`);
				return;
			}
			if (cmd === "strip") {
				if (sub === "on" || sub === "enable" || sub === "true") {
					const next = saveConfig({ ...current, stripNul: true }, configPath);
					notify(`Saved: ${formatStatusLine(next, configPath)}`);
					return;
				}
				if (sub === "off" || sub === "disable" || sub === "false") {
					const next = saveConfig({ ...current, stripNul: false }, configPath);
					notify(`Saved: ${formatStatusLine(next, configPath)}`);
					return;
				}
				if (sub === "toggle") {
					const next = saveConfig({ ...current, stripNul: !current.stripNul }, configPath);
					notify(`Saved: ${formatStatusLine(next, configPath)}`);
					return;
				}
			}
			if (cmd === "decode") {
				if (sub === "on" || sub === "enable" || sub === "true") {
					const next = saveConfig({ ...current, decodeNonUtf8: true }, configPath);
					notify(`Saved: ${formatStatusLine(next, configPath)}`);
					return;
				}
				if (sub === "off" || sub === "disable" || sub === "false") {
					const next = saveConfig({ ...current, decodeNonUtf8: false }, configPath);
					notify(`Saved: ${formatStatusLine(next, configPath)}`);
					return;
				}
				if (sub === "toggle") {
					const next = saveConfig({ ...current, decodeNonUtf8: !current.decodeNonUtf8 }, configPath);
					notify(`Saved: ${formatStatusLine(next, configPath)}`);
					return;
				}
			}

			notify(
				"Usage: /utf8izer [strip on|off|toggle | decode on|off|toggle | status | reload]",
				"warning",
			);
		},
	});

	// Layer 1: Clean tool outputs as soon as they are produced.
	pi.on("tool_result", async (event, ctx) => {
		try {
			const cfg = loadConfig();
			if (!cfg.decodeNonUtf8 && !cfg.stripNul) return;

			const content = event.content;
			const hasContentArray = Array.isArray(content) && content.length > 0;

			const hasSuspiciousText =
				hasContentArray &&
				content.some(
					(block) =>
						block &&
						block.type === "text" &&
						typeof block.text === "string" &&
						(block.text.includes("\0") || block.text.includes("\uFFFD")),
				);

			// For `read`, detect & re-decode non-UTF-8 files cleanly from raw bytes on disk.
			if (
				hasSuspiciousText &&
				cfg.decodeNonUtf8 &&
				event.toolName === "read" &&
				!event.isError &&
				event.input &&
				typeof event.input === "object"
			) {
				const input = event.input as { path?: unknown; file_path?: unknown; offset?: unknown; limit?: unknown };
				const rawPath = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : "";
				if (rawPath.trim() !== "") {
					const offset = typeof input.offset === "number" ? input.offset : undefined;
					const limit = typeof input.limit === "number" ? input.limit : undefined;
					const decoded = await tryDecodeNonUtf8File(rawPath, ctx.cwd, offset, limit, cfg.stripNul);
					if (decoded) {
						const nextDetails = decoded.truncation
							? { decodedFrom: decoded.encoding, truncation: decoded.truncation }
							: { decodedFrom: decoded.encoding };
						return {
							content: [{ type: "text", text: decoded.text }],
							details: nextDetails,
							structuredContent: decoded.cleanBody,
							isError: decoded.isError,
						};
					}
				}
			}

			if (!cfg.stripNul) return;

			// Fallback for all tools (`bash`, `rtk read`, MCP tools, binary output, etc.): strip U+0000
			// from both `content` blocks and `structuredContent` (preserving `structuredContent` on patch).
			let contentChanged = false;
			const nextContent = hasContentArray
				? content.map((block) => {
						if (block && block.type === "text" && typeof block.text === "string" && block.text.includes("\0")) {
							contentChanged = true;
							const looksUtf16Or32 = looksLikeMisdecodedUtf16Or32Text(block.text);
							let cleaned = block.text.replace(/\0/g, "");
							if (looksUtf16Or32 && event.toolName !== "read") {
								cleaned +=
									"\n\n[pi-read-utf8izer: NUL characters removed; output looked like UTF-16/UTF-32 text decoded as UTF-8. Use the read tool on the file to decode it cleanly.]";
							}
							return { ...block, text: cleaned };
						}
						return block;
					})
				: content;

			const hasStructured = event.structuredContent !== undefined;
			const structuredRes = hasStructured
				? sanitizeStructuredValue(event.structuredContent)
				: { value: undefined, changed: false };

			if (contentChanged || structuredRes.changed) {
				const patch: Record<string, unknown> = {};
				if (contentChanged) {
					patch.content = nextContent;
				}
				if (hasStructured) {
					// Always include structuredContent whenever content changes so runner.js does not delete it
					patch.structuredContent = structuredRes.value;
				}
				return patch;
			}
		} catch (err) {
			// Fail open: never break tool execution.
			console.warn("[pi-read-utf8izer] tool_result handler error:", err);
		}
	});

	// Layer 2: Final safety net before every LLM request (runs after all `context` handlers and includes `system`).
	pi.on("context_with_system", (event) => {
		try {
			const cfg = loadConfig();
			if (!cfg.stripNul) return;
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
			console.warn("[pi-read-utf8izer] context_with_system handler error:", err);
		}
	});
}
