/**
 * Host-side speech bridge for the collab web client. Audio and text cross the
 * encrypted collab socket, so the relay never sees them; the host forwards to
 * the local Qwen3-ASR/OmniVoice services when available, falling back to the
 * OpenAI-compatible joeAI gateway when running on another box.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ASR_LOCAL_URL = process.env.OMP_COLLAB_ASR_URL || "http://127.0.0.1:8102/transcribe";
const TTS_LOCAL_URL = process.env.OMP_COLLAB_TTS_URL || "http://127.0.0.1:8104/v1/audio/speech";
const SPEECH_GATEWAY = (process.env.OMP_COLLAB_SPEECH_GATEWAY || "https://api.joeai.live/v1").replace(/\/+$/, "");
const ASR_LANGUAGE = process.env.OMP_COLLAB_ASR_LANGUAGE || "";
const TTS_VOICE = process.env.OMP_COLLAB_TTS_VOICE || "scorpio-en";
const MAX_ASR_BYTES = 16 * 1024 * 1024;
const MAX_TTS_CHARS = 8000;

const AUDIO_EXTENSIONS: Record<string, string> = {
	"audio/webm": ".webm",
	"audio/ogg": ".ogg",
	"audio/wav": ".wav",
	"audio/x-wav": ".wav",
	"audio/wave": ".wav",
	"audio/mpeg": ".mp3",
	"audio/mp3": ".mp3",
	"audio/mp4": ".m4a",
	"audio/x-m4a": ".m4a",
	"audio/flac": ".flac",
};

export interface SynthesizedAudio {
	data: Buffer;
	mimeType: string;
}

function baseMime(mimeType: string | undefined): string {
	const clean = (mimeType || "audio/webm").split(";")[0]!.trim().toLowerCase();
	return clean || "audio/webm";
}

async function gatewayKey(): Promise<string | undefined> {
	const env = process.env.JOEAI_API_KEY || process.env.OMP_COLLAB_SPEECH_KEY;
	if (env?.trim()) return env.trim();
	try {
		const key = await fs.readFile(path.join(os.homedir(), ".omp", "agent", "joeai.key"), "utf8");
		return key.trim() || undefined;
	} catch {
		return undefined;
	}
}

async function responseDetail(res: Response): Promise<string> {
	try {
		const text = (await res.text()).trim();
		if (!text) return `HTTP ${res.status}`;
		try {
			const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
			const err = parsed.error;
			if (typeof err === "string") return `${res.status}: ${err}`;
			if (err && typeof err === "object" && "message" in err && typeof err.message === "string") {
				return `${res.status}: ${err.message}`;
			}
			if (typeof parsed.message === "string") return `${res.status}: ${parsed.message}`;
		} catch {
			// non-JSON error body
		}
		return `${res.status}: ${text.slice(0, 240)}`;
	} catch {
		return `HTTP ${res.status}`;
	}
}

/** Transcribe recorded browser audio. Local Qwen3-ASR first, then joeAI gateway. */
export async function transcribeAudio(data: Buffer, mimeType?: string): Promise<string> {
	if (data.byteLength === 0) throw new Error("empty audio recording");
	if (data.byteLength > MAX_ASR_BYTES) throw new Error("audio recording is too large");
	const mime = baseMime(mimeType);
	const filename = `voice${AUDIO_EXTENSIONS[mime] ?? ".webm"}`;

	let localResponse: Response | undefined;
	try {
		localResponse = await fetch(ASR_LOCAL_URL, {
			method: "POST",
			body: data,
			headers: {
				"Content-Type": mime,
				"X-Filename": filename,
				"X-Transcript-Mode": "clean",
				...(ASR_LANGUAGE ? { "X-Language": ASR_LANGUAGE } : {}),
			},
			signal: AbortSignal.timeout(120_000),
		});
	} catch {
		// No local service on this host; use the gateway.
	}
	if (localResponse) {
		if (!localResponse.ok) throw new Error(`ASR failed: ${await responseDetail(localResponse)}`);
		const parsed = (await localResponse.json()) as { text?: unknown };
		return typeof parsed.text === "string" ? parsed.text.trim() : "";
	}

	const key = await gatewayKey();
	if (!key) throw new Error("ASR unavailable: no local service and no joeAI API key");
	const form = new FormData();
	form.append("file", new Blob([data], { type: mime }), filename);
	if (ASR_LANGUAGE) form.append("language", ASR_LANGUAGE);
	const res = await fetch(`${SPEECH_GATEWAY}/audio/transcriptions`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}` },
		body: form,
		signal: AbortSignal.timeout(120_000),
	});
	if (!res.ok) throw new Error(`ASR failed: ${await responseDetail(res)}`);
	const parsed = (await res.json()) as { text?: unknown };
	return typeof parsed.text === "string" ? parsed.text.trim() : "";
}

/** Synthesize speech for a reply. Local OmniVoice first, then joeAI gateway. */
export async function synthesizeAudio(text: string): Promise<SynthesizedAudio> {
	const input = text.trim();
	if (!input) throw new Error("nothing to speak");
	if (input.length > MAX_TTS_CHARS) throw new Error(`text is too long to speak (max ${MAX_TTS_CHARS} characters)`);
	const payload = {
		model: "omnivoice",
		input,
		response_format: "wav",
		voice: TTS_VOICE,
	};

	let localResponse: Response | undefined;
	try {
		localResponse = await fetch(TTS_LOCAL_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
			signal: AbortSignal.timeout(120_000),
		});
	} catch {
		// No local TTS service on this host; use the gateway.
	}
	if (localResponse) {
		if (!localResponse.ok) throw new Error(`TTS failed: ${await responseDetail(localResponse)}`);
		const data = Buffer.from(await localResponse.arrayBuffer());
		return { data, mimeType: localResponse.headers.get("content-type") || "audio/wav" };
	}

	const key = await gatewayKey();
	if (!key) throw new Error("TTS unavailable: no local service and no joeAI API key");
	const res = await fetch(`${SPEECH_GATEWAY}/audio/speech`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(120_000),
	});
	if (!res.ok) throw new Error(`TTS failed: ${await responseDetail(res)}`);
	return {
		data: Buffer.from(await res.arrayBuffer()),
		mimeType: res.headers.get("content-type") || "audio/wav",
	};
}
