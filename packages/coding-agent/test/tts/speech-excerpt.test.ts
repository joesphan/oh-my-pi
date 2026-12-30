import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { speechSessionName, selectSpeechExcerpt } from "@oh-my-pi/pi-coding-agent/tts/speakable";
import { acquireSpeechQueue } from "@oh-my-pi/pi-coding-agent/tts/speech-queue";

const tempDirs: string[] = [];
function tempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-speech-excerpt-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("selectSpeechExcerpt", () => {
	test("long preserves the complete reply", () => {
		const text = "First sentence. Second sentence.";
		expect(selectSpeechExcerpt(text, "long")).toBe(text);
	});

	test("medium keeps only the first paragraph", () => {
		expect(selectSpeechExcerpt("First paragraph.\n\nSecond paragraph.", "medium")).toBe("First paragraph.");
		expect(selectSpeechExcerpt("First paragraph.\r\n \t\r\nSecond paragraph.", "medium")).toBe("First paragraph.");
	});

	test("short keeps one sentence and skips abbreviation periods", () => {
		expect(selectSpeechExcerpt("Dr. Silva agreed. Then she left.", "short")).toBe("Dr. Silva agreed.");
		expect(selectSpeechExcerpt("First sentence. Second sentence.", "short")).toBe("First sentence.");
		expect(selectSpeechExcerpt("Terminal sentence!", "short")).toBe("Terminal sentence!");
		expect(selectSpeechExcerpt("  Unpunctuated reply  ", "short")).toBe("Unpunctuated reply");
	});

	test("short stops before a bullet list after an unpunctuated opener", () => {
		expect(selectSpeechExcerpt("Here's what changed:\n- Fixed A\n- Fixed B", "short")).toBe("Here's what changed:");
		expect(selectSpeechExcerpt("Here's what changed:\n\n1. First\n2. Second", "short")).toBe("Here's what changed:");
		expect(selectSpeechExcerpt("Summary:\n### Details\nMore text", "short")).toBe("Summary:");
		expect(selectSpeechExcerpt("First item\n- Second item", "short")).toBe("First item");
	});

	test("short keeps the first sentence before a following list", () => {
		expect(selectSpeechExcerpt("I fixed it.\n- A\n- B", "short")).toBe("I fixed it.");
		expect(selectSpeechExcerpt("I fixed it.\n\n- A\n- B", "short")).toBe("I fixed it.");
		expect(selectSpeechExcerpt("- First item\n- Second item", "short")).toBe("- First item");
	});
});

describe("speechSessionName", () => {
	test("cleans tab prefixes to a pronounceable name", () => {
		expect(speechSessionName("🎙️ OMP: OMP voice")).toBe("OMP");
		expect(speechSessionName("⚡ SHIM: Implement dashboard channel editing path")).toBe("SHIM");
	});

	test("rejects empty and overlong names", () => {
		expect(speechSessionName("🎙️ :")).toBeUndefined();
		expect(speechSessionName("x".repeat(81))).toBeUndefined();
	});
});

describe("acquireSpeechQueue", () => {
	test("serializes owners and releases only its own lease", async () => {
		const dir = tempDir();
		const first = await acquireSpeechQueue(new AbortController().signal, dir);
		expect(first).not.toBeNull();
		const controller = new AbortController();
		const waiting = acquireSpeechQueue(controller.signal, dir);
		controller.abort();
		expect(await waiting).toBeNull();
		first!.release();
		first!.release();
		const second = await acquireSpeechQueue(new AbortController().signal, dir);
		expect(second).not.toBeNull();
		second!.release();
	});

	test("recovers a stale partial lock", async () => {
		const dir = tempDir();
		const file = path.join(dir, "turn.lock");
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(file, "{");
		const old = new Date(Date.now() - 60_000);
		fs.utimesSync(file, old, old);
		const lease = await acquireSpeechQueue(new AbortController().signal, dir);
		expect(lease).not.toBeNull();
		lease!.release();
	});
});
