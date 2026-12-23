import type { CollabUiRequest } from "@oh-my-pi/pi-wire";
import { ImagePlus, Mic, MicOff, SendHorizontal, Square, X } from "lucide-react";
import type { ClipboardEvent, DragEvent, KeyboardEvent, ReactNode, RefObject } from "react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ConnectionPhase, GuestClient } from "../../lib/client";
import { blobToBase64, type PreparedImage, prepareImageFile } from "../../lib/media";
import { AskOptions } from "./AskOptions";

const MAX_IMAGES = 4;
const SLASH_COMMANDS: ReadonlyArray<{ name: string; description: string }> = [
	{ name: "model", description: "switch host model" },
	{ name: "effort", description: "set thinking level" },
	{ name: "compact", description: "compact host context" },
	{ name: "fresh", description: "reset provider session" },
	{ name: "rename", description: "rename this session" },
	{ name: "shake", description: "drop heavy context" },
	{ name: "session", description: "session info" },
	{ name: "context", description: "context usage" },
	{ name: "jobs", description: "background jobs" },
	{ name: "help", description: "list collab commands" },
];

export interface ComposerProps {
	client: GuestClient;
	phase: ConnectionPhase;
	readOnly: boolean;
	/** Pending host-side UI request this guest can answer. */
	uiRequest: CollabUiRequest | null;
	/** Host agent turn in flight. */
	working: boolean;
	/** Prompts queued behind the running turn. */
	queuedMessageCount: number;
	/** Driving mode trades transcript space for a larger dedicated microphone control. */
	driving?: boolean;
}

/** Textarea metrics: line-height 20px + 8px vertical padding × 2 (kept in sync with shell.css). */
const LINE_PX = 20;
const PAD_Y = 16;
const MAX_ROWS = 8;

function autosize(el: HTMLTextAreaElement | null): void {
	if (!el) return;
	el.style.height = "0px";
	const max = MAX_ROWS * LINE_PX + PAD_Y;
	el.style.height = `${Math.max(LINE_PX + PAD_Y, Math.min(el.scrollHeight, max))}px`;
	el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
}

/**
 * Decides whether an Enter keydown should commit the composer. Returns `false` while an IME
 * composition is active so the keystroke confirms the composition instead of submitting.
 * `nativeEvent.isComposing` covers most browsers; `composing` bridges WebKit, which fires the
 * confirming Enter keydown *after* `compositionend`.
 */
export function shouldSubmitOnEnter(
	e: KeyboardEvent<HTMLTextAreaElement>,
	composing: boolean,
	coarsePointer = false,
): boolean {
	if (e.key !== "Enter" || e.shiftKey || coarsePointer) return false;
	return !(e.nativeEvent.isComposing || composing);
}

/**
 * Tracks IME composition state via a ref the keydown handler reads synchronously. The
 * `compositionend` reset is deferred a tick because WebKit dispatches the confirming Enter
 * keydown after `compositionend`, when `nativeEvent.isComposing` is already `false`.
 */
function useCompositionGuard(): {
	composingRef: RefObject<boolean>;
	onCompositionStart(): void;
	onCompositionEnd(): void;
} {
	const composingRef = useRef(false);
	const onCompositionStart = useCallback((): void => {
		composingRef.current = true;
	}, []);
	const onCompositionEnd = useCallback((): void => {
		setTimeout(() => {
			composingRef.current = false;
		}, 0);
	}, []);
	return { composingRef, onCompositionStart, onCompositionEnd };
}

interface AskEditorProps {
	prefill: string | undefined;
	onSubmit(value: string): void;
}

/**
 * Editor ask input. Rendered with `key={reqId}` so a new request remounts it with a fresh
 * draft seeded from `prefill`, while re-sends of the same request never clobber a half-typed
 * draft. Submits verbatim — whitespace-only responses are intentional.
 */
function AskEditor({ prefill, onSubmit }: AskEditorProps): ReactNode {
	const [draft, setDraft] = useState(prefill ?? "");
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();

	useLayoutEffect(() => {
		autosize(taRef.current);
	}, [draft]);

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
		if (shouldSubmitOnEnter(e, composingRef.current)) {
			e.preventDefault();
			onSubmit(draft);
		}
	};

	return (
		<div className="sh-composer-inner">
			<textarea
				ref={taRef}
				className="sh-composer-input"
				value={draft}
				onChange={e => setDraft(e.target.value)}
				onKeyDown={onKeyDown}
				onCompositionStart={onCompositionStart}
				onCompositionEnd={onCompositionEnd}
				placeholder="type your response…"
				rows={1}
				spellCheck={false}
			/>
			<div className="sh-composer-actions">
				<button
					type="button"
					className="sh-btn sh-btn-primary"
					onClick={() => onSubmit(draft)}
					title="submit response"
				>
					<SendHorizontal size={12} /> <span className="sh-btn-label">Submit</span>
				</button>
			</div>
		</div>
	);
}

/** Memoized on its snapshot fields, so streaming frames that leave them untouched skip it. */
export const Composer = memo(function Composer({
	client,
	phase,
	readOnly,
	uiRequest,
	working,
	queuedMessageCount,
	driving = false,
}: ComposerProps): ReactNode {
	const [text, setText] = useState("");
	const [images, setImages] = useState<PreparedImage[]>([]);
	const [attachError, setAttachError] = useState<string | null>(null);
	const [voiceError, setVoiceError] = useState<string | null>(null);
	const [recording, setRecording] = useState(false);
	const [transcribing, setTranscribing] = useState(false);
	const taRef = useRef<HTMLTextAreaElement | null>(null);
	const fileRef = useRef<HTMLInputElement | null>(null);
	const recorderRef = useRef<MediaRecorder | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const { composingRef, onCompositionStart, onCompositionEnd } = useCompositionGuard();

	const live = phase === "live";
	const canPrompt = live && !readOnly;
	// Typing stays available while the relay reconnects or a resync is in flight;
	// only sending is gated on a live room. Disabling the textarea here would
	// blur it and throw away a half-typed prompt exactly when the link blips.
	const editable = !readOnly;
	const busy = working;
	const queued = queuedMessageCount;
	const canSend = canPrompt && (text.trim().length > 0 || images.length > 0);
	// On phones/tablets the virtual keyboard Enter key inserts a newline; only
	// the Send button submits. Desktop Enter keeps its existing send behavior.
	const coarsePointer =
		typeof window !== "undefined" &&
		typeof window.matchMedia === "function" &&
		window.matchMedia("(any-pointer: coarse)").matches;

	useLayoutEffect(() => {
		autosize(taRef.current);
	}, [text, uiRequest?.reqId]);

	useEffect(() => {
		return () => {
			const rec = recorderRef.current;
			recorderRef.current = null;
			if (rec && rec.state !== "inactive") {
				try {
					rec.stop();
				} catch {
					// already stopped
				}
			}
			for (const track of streamRef.current?.getTracks() ?? []) track.stop();
			streamRef.current = null;
		};
	}, []);

	const send = useCallback((): void => {
		const trimmed = text.trim();
		const outgoing = images.map(image => image.content);
		if ((!trimmed && outgoing.length === 0) || !live || readOnly) return;
		client.sendPrompt(trimmed, outgoing);
		setText("");
		setImages([]);
		setAttachError(null);
	}, [client, images, live, readOnly, text]);

	const addFiles = useCallback(async (files: File[]): Promise<void> => {
		const incoming = files.filter(file => file.type.startsWith("image/"));
		if (incoming.length === 0) return;
		const prepared: PreparedImage[] = [];
		let error: string | null = null;
		for (const file of incoming) {
			try {
				prepared.push(await prepareImageFile(file));
			} catch (err) {
				error = err instanceof Error ? err.message : String(err);
			}
		}
		if (prepared.length > 0) {
			setImages(prev => {
				const next = [...prev];
				for (const image of prepared) {
					if (next.length >= MAX_IMAGES) break;
					next.push(image);
				}
				return next;
			});
		}
		setAttachError(error ?? null);
	}, []);

	const onPaste = useCallback(
		(event: ClipboardEvent<HTMLTextAreaElement>): void => {
			if (!editable) return;
			const files = Array.from(event.clipboardData.files ?? []);
			if (!files.some(file => file.type.startsWith("image/"))) return;
			event.preventDefault();
			void addFiles(files);
		},
		[addFiles, editable],
	);

	const onDrop = useCallback(
		(event: DragEvent<HTMLDivElement>): void => {
			if (!editable) return;
			const files = Array.from(event.dataTransfer.files ?? []);
			if (!files.some(file => file.type.startsWith("image/"))) return;
			event.preventDefault();
			void addFiles(files);
		},
		[addFiles, editable],
	);

	const toggleRecording = useCallback(async (): Promise<void> => {
		if (recorderRef.current && recording) {
			recorderRef.current.stop();
			return;
		}
		if (!live || readOnly || transcribing) return;
		setVoiceError(null);
		try {
			if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
				throw new Error("microphone recording is not supported in this browser");
			}
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			const mime = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find(candidate =>
				MediaRecorder.isTypeSupported(candidate),
			);
			const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
			const chunks: Blob[] = [];
			streamRef.current = stream;
			recorderRef.current = recorder;
			recorder.ondataavailable = event => {
				if (event.data.size > 0) chunks.push(event.data);
			};
			recorder.onstop = () => {
				for (const track of stream.getTracks()) track.stop();
				streamRef.current = null;
				recorderRef.current = null;
				setRecording(false);
				const blob = new Blob(chunks, { type: recorder.mimeType || mime || "audio/webm" });
				if (blob.size === 0) {
					setVoiceError("nothing was recorded");
					return;
				}
				setTranscribing(true);
				void blobToBase64(blob)
					.then(data => client.transcribeAudio(data, blob.type || "audio/webm"))
					.then(transcript => {
						const clean = transcript.trim();
						if (!clean) {
							setVoiceError("no speech recognized");
							return;
						}
						setText(prev => {
							const base = prev.replace(/\s+$/, "");
							return base ? `${base} ${clean}` : clean;
						});
					})
					.catch(err => setVoiceError(err instanceof Error ? err.message : String(err)))
					.finally(() => setTranscribing(false));
			};
			recorder.start();
			setRecording(true);
		} catch (err) {
			for (const track of streamRef.current?.getTracks() ?? []) track.stop();
			streamRef.current = null;
			recorderRef.current = null;
			setRecording(false);
			setVoiceError(err instanceof Error ? err.message : String(err));
		}
	}, [client, live, readOnly, recording, transcribing]);

	const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
		if (shouldSubmitOnEnter(e, composingRef.current, coarsePointer)) {
			e.preventDefault();
			send();
		}
	};

	const slashPrefix =
		editable && live && text.startsWith("/") && !/[\s\n]/.test(text.slice(1)) ? text.slice(1).toLowerCase() : null;
	const slashMatches =
		slashPrefix === null ? [] : SLASH_COMMANDS.filter(command => command.name.startsWith(slashPrefix)).slice(0, 8);
	const pickSlash = (name: string): void => {
		setText(`/${name} `);
		requestAnimationFrame(() => {
			taRef.current?.focus();
			const end = taRef.current?.value.length ?? 0;
			taRef.current?.setSelectionRange(end, end);
		});
	};

	if (uiRequest && canPrompt) {
		return (
			<div className="sh-composer sh-composer-ask">
				<div className="sh-ask-title">{uiRequest.title}</div>
				{uiRequest.kind === "select" ? (
					<AskOptions request={uiRequest} onPick={label => client.sendUiResponse(uiRequest.reqId, label)} />
				) : (
					<AskEditor
						key={uiRequest.reqId}
						prefill={uiRequest.prefill}
						onSubmit={value => client.sendUiResponse(uiRequest.reqId, value)}
					/>
				)}
				<div className="sh-composer-actions sh-ask-actions">
					<button type="button" className="sh-btn" onClick={() => client.sendUiResponse(uiRequest.reqId)}>
						Cancel
					</button>
					{busy && (
						<button
							type="button"
							className="sh-btn sh-btn-stop"
							onClick={() => client.sendAbort()}
							disabled={!live}
							title="stop the current turn"
						>
							<Square size={11} /> <span className="sh-btn-label">Stop</span>
						</button>
					)}
				</div>
			</div>
		);
	}

	return (
		<div
			className={driving ? "sh-composer sh-composer-driving" : "sh-composer"}
			onDragOver={e => editable && e.preventDefault()}
			onDrop={onDrop}
		>
			{slashMatches.length > 0 && (
				<div className="sh-slash-menu" role="listbox" aria-label="slash commands">
					{slashMatches.map(command => (
						<button
							key={command.name}
							type="button"
							className="sh-slash-item"
							onMouseDown={e => e.preventDefault()}
							onClick={() => pickSlash(command.name)}
						>
							<span className="sh-slash-name">/{command.name}</span>
							<span className="sh-slash-desc">{command.description}</span>
						</button>
					))}
				</div>
			)}
			{(images.length > 0 || attachError || voiceError || recording || transcribing) && (
				<div className="sh-composer-meta">
					{images.map(image => (
						<div key={image.id} className="sh-attachment">
							<img src={image.preview} alt={image.name} />
							<button
								type="button"
								className="sh-attachment-remove"
								onClick={() => setImages(prev => prev.filter(item => item.id !== image.id))}
								title="remove image"
							>
								<X size={11} />
							</button>
						</div>
					))}
					{recording && <span className="sh-composer-status">Recording… tap mic to stop</span>}
					{transcribing && <span className="sh-composer-status">Transcribing…</span>}
					{(attachError || voiceError) && <span className="sh-composer-error">{attachError || voiceError}</span>}
				</div>
			)}
			<div className="sh-composer-inner">
				<textarea
					ref={taRef}
					className="sh-composer-input"
					value={text}
					onChange={e => setText(e.target.value)}
					onKeyDown={onKeyDown}
					onPaste={onPaste}
					onCompositionStart={onCompositionStart}
					onCompositionEnd={onCompositionEnd}
					placeholder={
						readOnly
							? "Read-only session — watching only"
							: live
								? "Prompt the host agent…"
								: phase === "reconnecting"
									? "Reconnecting — keep typing; send when live…"
									: "Waiting for the session…"
					}
					disabled={!editable}
					rows={1}
					spellCheck={false}
				/>
				{driving && editable && (
					<div className="sh-driving-mic-row">
						<button
							type="button"
							className={recording ? "sh-driving-mic sh-driving-mic-on" : "sh-driving-mic"}
							onClick={() => void toggleRecording()}
							disabled={!live || transcribing}
							aria-pressed={recording}
							title={recording ? "stop recording" : "dictate with microphone"}
						>
							{recording ? <MicOff size={30} /> : <Mic size={30} />}
						</button>
						<div className="sh-driving-mic-hint">
							{recording ? "Recording… tap to stop" : transcribing ? "Transcribing…" : "Tap to dictate"}
						</div>
					</div>
				)}
				<div className="sh-composer-actions">
					{editable && (
						<>
							<input
								ref={fileRef}
								type="file"
								accept="image/*"
								multiple
								hidden
								onChange={event => {
									const files = Array.from(event.target.files ?? []);
									event.target.value = "";
									void addFiles(files);
								}}
							/>
							<button
								type="button"
								className="sh-btn sh-btn-icon"
								onClick={() => fileRef.current?.click()}
								disabled={images.length >= MAX_IMAGES}
								title="Attach image"
							>
								<ImagePlus size={14} />
							</button>
							{!driving && (
								<button
									type="button"
									className={recording ? "sh-btn sh-btn-icon sh-btn-on" : "sh-btn sh-btn-icon"}
									onClick={() => void toggleRecording()}
									disabled={!live || transcribing}
									title={recording ? "stop recording" : "dictate with microphone"}
								>
									{recording ? <MicOff size={14} /> : <Mic size={14} />}
								</button>
							)}
						</>
					)}
					{busy && queued > 0 && (
						<span className="sh-queued">
							<span className="sh-queued-label">queued </span>×{queued}
						</span>
					)}
					{busy && !readOnly && (
						<button
							type="button"
							className="sh-btn sh-btn-stop"
							onClick={() => client.sendAbort()}
							disabled={!live}
							title="stop the current turn"
						>
							<Square size={11} /> <span className="sh-btn-label">Stop</span>
						</button>
					)}
					<button
						type="button"
						className="sh-btn sh-btn-primary"
						onClick={send}
						disabled={!canSend}
						title="send (Enter)"
					>
						<SendHorizontal size={12} /> <span className="sh-btn-label">Send</span>
					</button>
				</div>
			</div>
		</div>
	);
});
