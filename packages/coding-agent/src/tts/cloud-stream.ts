/**
 * Cloud speech session for the vocalizer: the {@link TtsStreamHandle} contract
 * of the local worker stream, backed by the vocalizer's speech chain.
 *
 * Segments are synthesized as WAV through the active candidate in push order;
 * synthesis of the next segment overlaps playback of the current one. Transient
 * failures (including OOM/5xx/429/network) retry the same candidate with backoff
 * before moving on; a `local-inference` candidate synthesizes on-device. When
 * every candidate has failed the stream closes, so playback ends instead of stalling.
 *
 * The player runs at one rate per utterance, so every chunk is resampled to the
 * rate of the utterance's first chunk.
 */
import type { Api, ApiKeyResolver, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { synthesizeSpeech } from "@oh-my-pi/pi-ai/speech";
import { logger } from "@oh-my-pi/pi-utils";
import { AudioChunkChannel, type TtsAudio, type TtsStreamHandle, ttsClient } from "./tts-client";
import { decodeWav, resamplePcm } from "./wav";

export interface CloudSpeechStreamOptions {
	/** Candidates in attempt order: cloud speech models, optionally followed by local ones. */
	chain: readonly Model<Api>[];
	resolveApiKey(model: Model<Api>): ApiKeyResolver;
	/** Voice and speed for a local candidate. */
	localVoice: string;
	localSpeed: number;
	/** A cloud model failed in a way that retrying cannot fix without a configuration change. */
	onPermanentFailure(model: Model<Api>): void;
	signal: AbortSignal;
}

/** Thrown when a candidate answered with audio the vocalizer cannot decode. */
class UndecodableSpeechError extends Error {
	override readonly name = "UndecodableSpeechError";
}

/** Client statuses that may succeed when the same request is sent again. */
const TRANSIENT_CLIENT_STATUSES = new Set([408, 425, 429]);
/** Total attempts for a transient speech failure (initial request plus five retries). */
const SPEECH_MAX_ATTEMPTS = 6;
/** First retry delay; doubles on each failed attempt, capped for a bounded wait. */
const SPEECH_RETRY_BASE_DELAY_MS = 150;
const SPEECH_RETRY_MAX_DELAY_MS = 4_000;

/**
 * Missing key, undecodable audio, or a non-transient 4xx. A `ValidationError`
 * is not permanent: it can come from one segment (a length limit), not the model.
 */
function isPermanentSpeechFailure(error: unknown): boolean {
	if (error instanceof AIError.MissingApiKeyError || error instanceof UndecodableSpeechError) return true;
	if (!(error instanceof AIError.ProviderHttpError)) return false;
	return error.status >= 400 && error.status < 500 && !TRANSIENT_CLIENT_STATUSES.has(error.status);
}

/** Wait before a retry; resolves false if the utterance was aborted while waiting. */
function waitForRetry(ms: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return Promise.resolve(false);
	return new Promise(resolve => {
		let timer: NodeJS.Timeout | undefined;
		const onAbort = () => {
			clearTimeout(timer);
			resolve(false);
		};
		timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve(true);
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

const modelLabel = (model: Model<Api>): string => `${model.provider}/${model.id}`;

export function createCloudSpeechStream(options: CloudSpeechStreamOptions): TtsStreamHandle {
	const { chain, signal } = options;
	const channel = new AudioChunkChannel(() => signal.removeEventListener("abort", close));
	let active = 0;
	let index = 0;
	let sampleRate: number | undefined;
	let tail = Promise.resolve();
	function close(): void {
		channel.close();
	}
	if (signal.aborted) close();
	else signal.addEventListener("abort", close, { once: true });

	const synthesizeWith = async (model: Model<Api>, text: string): Promise<TtsAudio> => {
		if (model.api === "local-inference") {
			const audio = await ttsClient.synthesize(model.id, text, {
				voice: options.localVoice,
				speed: options.localSpeed,
				signal,
			});
			if (!audio) throw new Error("local synthesis returned no audio");
			return audio;
		}
		const { audio } = await synthesizeSpeech(
			model,
			{ text, format: "wav" },
			{ apiKey: options.resolveApiKey(model), signal },
		);
		try {
			return decodeWav(audio);
		} catch (error) {
			throw new UndecodableSpeechError(error instanceof Error ? error.message : String(error));
		}
	};

	const synthesizeSegment = async (text: string): Promise<TtsAudio | null> => {
		for (; active < chain.length; active += 1) {
			const model = chain[active]!;
			let lastError: unknown;
			for (let attempt = 1; attempt <= SPEECH_MAX_ATTEMPTS; attempt += 1) {
				try {
					return await synthesizeWith(model, text);
				} catch (error) {
					if (signal.aborted) return null;
					lastError = error;
					const retryable = !isPermanentSpeechFailure(error) && !(error instanceof AIError.ValidationError);
					if (!retryable || attempt >= SPEECH_MAX_ATTEMPTS) break;
					const delayMs = Math.min(SPEECH_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), SPEECH_RETRY_MAX_DELAY_MS);
					logger.debug("vocalizer: speech candidate failed; retrying", {
						model: modelLabel(model),
						attempt,
						maxAttempts: SPEECH_MAX_ATTEMPTS,
						delayMs,
						error: error instanceof Error ? error.message : String(error),
					});
					if (!(await waitForRetry(delayMs, signal))) return null;
				}
			}
			const message = lastError instanceof Error ? lastError.message : String(lastError);
			if (model.api !== "local-inference" && isPermanentSpeechFailure(lastError)) {
				options.onPermanentFailure(model);
				logger.warn("vocalizer: speech model failed permanently", { model: modelLabel(model), error: message });
			} else {
				logger.debug("vocalizer: speech candidate failed", { model: modelLabel(model), error: message });
			}
		}
		logger.warn("vocalizer: every speech model failed; the rest of the utterance is silent", {
			chain: chain.map(modelLabel),
		});
		return null;
	};

	return {
		push(text: string): void {
			if (signal.aborted || active >= chain.length) return;
			const segmentIndex = index++;
			tail = tail.then(async () => {
				if (signal.aborted || active >= chain.length) return;
				const audio = await synthesizeSegment(text);
				if (!audio) {
					close();
					return;
				}
				sampleRate ??= audio.sampleRate;
				channel.push({
					index: segmentIndex,
					text,
					pcm: resamplePcm(audio.pcm, audio.sampleRate, sampleRate),
					sampleRate,
				});
			});
		},
		end(): void {
			tail = tail.then(close);
		},
		chunks: channel.iterator(),
	};
}
