import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AgentDrawer } from "./components/agents/AgentDrawer";
import { AgentsPanel } from "./components/agents/AgentsPanel";
import { Banners } from "./components/shell/Banners";
import { Composer } from "./components/shell/Composer";
import { ConnectScreen } from "./components/shell/ConnectScreen";
import { HeaderBar } from "./components/shell/HeaderBar";
import { Toasts } from "./components/shell/Toasts";
import { Transcript } from "./components/transcript/Transcript";
import { GuestClient } from "./lib/client";
import { useGuestSnapshot } from "./lib/use-guest";
import type { ToolRenderHost } from "./tool-render";
import "./components/shell/shell.css";

const NAME_KEY = "omp.collab.name";

interface Creds {
	link: string;
	name: string;
}

function storedName(): string {
	try {
		return localStorage.getItem(NAME_KEY) ?? "guest";
	} catch {
		return "guest";
	}
}

/** Deep link = everything after the FIRST `#` (legacy links carry a second `#` inside the fragment). */
function hashLink(): string | null {
	const href = window.location.href;
	const i = href.indexOf("#");
	if (i < 0 || i + 1 >= href.length) return null;
	return href.slice(i + 1);
}

export function App(): ReactNode {
	const [client, setClient] = useState<GuestClient | null>(null);
	const [connectError, setConnectError] = useState<string | null>(null);
	const credsRef = useRef<Creds | null>(null);

	const connect = useCallback((link: string, name: string): void => {
		let next: GuestClient;
		try {
			next = new GuestClient(link, name);
		} catch (err) {
			setConnectError(err instanceof Error ? err.message : String(err));
			return;
		}
		next.connect();
		try {
			localStorage.setItem(NAME_KEY, name);
		} catch {
			// storage unavailable (private mode) — non-fatal
		}
		credsRef.current = { link, name };
		window.location.hash = link;
		setConnectError(null);
		setClient(prev => {
			prev?.close();
			return next;
		});
	}, []);

	const leave = useCallback((): void => {
		setClient(prev => {
			prev?.close();
			return null;
		});
		history.replaceState(null, "", window.location.pathname + window.location.search);
	}, []);

	const rejoin = useCallback((): void => {
		const creds = credsRef.current;
		if (creds) connect(creds.link, creds.name);
	}, [connect]);

	// Visual Viewport: adjust app height to fit screen space when mobile keyboard opens.
	useEffect(() => {
		const vv = window.visualViewport;
		if (!vv) return;

		const updateHeight = () => {
			document.documentElement.style.setProperty("--viewport-height", `${vv.height}px`);
			window.scrollTo(0, 0);
		};

		updateHeight();
		vv.addEventListener("resize", updateHeight);
		vv.addEventListener("scroll", updateHeight);

		return () => {
			vv.removeEventListener("resize", updateHeight);
			vv.removeEventListener("scroll", updateHeight);
		};
	}, []);

	// Deep link: a page load with a hash auto-connects.
	useEffect(() => {
		const link = hashLink();
		if (link) connect(link, storedName());
	}, [connect]);

	useEffect(() => {
		if (!client) document.title = "omp collab";
	}, [client]);

	if (!client) {
		return <ConnectScreen defaultName={storedName()} error={connectError} onConnect={connect} />;
	}
	return <Session client={client} onLeave={leave} onRejoin={rejoin} />;
}

interface SessionProps {
	client: GuestClient;
	onLeave(): void;
	onRejoin(): void;
}

function Session({ client, onLeave, onRejoin }: SessionProps): ReactNode {
	const snap = useGuestSnapshot(client);
	const [railOpen, setRailOpen] = useState(false);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [ttsEnabled, setTtsEnabled] = useState(() => {
		try {
			return localStorage.getItem("omp.collab.tts") === "1";
		} catch {
			return false;
		}
	});
	const [ttsError, setTtsError] = useState<string | null>(null);
	const [driving, setDriving] = useState(() => {
		try {
			return localStorage.getItem("omp.collab.driving") === "1";
		} catch {
			return false;
		}
	});
	const autoOpenedRef = useRef(false);
	const audioCtxRef = useRef<AudioContext | null>(null);
	const audioSourceRef = useRef<AudioBufferSourceNode | null>(null);
	const lastSpokenRef = useRef<string | null>(null);

	const subCount = useMemo(() => snap.agents.filter(a => a.kind === "sub").length, [snap.agents]);
	const lastAssistant = useMemo(() => {
		for (let i = snap.entries.length - 1; i >= 0; i--) {
			const entry = snap.entries[i]!;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const text = entry.message.content
				.map(block => (block.type === "text" ? block.text : ""))
				.filter(Boolean)
				.join("\n")
				.trim();
			if (text) return { id: entry.id, text };
		}
		return null;
	}, [snap.entries]);

	const toggleDriving = useCallback((): void => {
		setDriving(prev => {
			const next = !prev;
			try {
				localStorage.setItem("omp.collab.driving", next ? "1" : "0");
			} catch {
				// storage unavailable
			}
			return next;
		});
	}, []);

	const toggleTts = useCallback((): void => {
		const next = !ttsEnabled;
		setTtsEnabled(next);
		setTtsError(null);
		try {
			localStorage.setItem("omp.collab.tts", next ? "1" : "0");
		} catch {
			// storage unavailable
		}
		if (next) {
			lastSpokenRef.current = lastAssistant?.id ?? null;
			try {
				audioCtxRef.current ??= new AudioContext();
				void audioCtxRef.current.resume();
			} catch {
				// AudioContext unavailable; playback will report on first use.
			}
		} else {
			audioSourceRef.current?.stop();
			audioSourceRef.current = null;
		}
	}, [lastAssistant, ttsEnabled]);

	useEffect(() => {
		if (!ttsEnabled) {
			lastSpokenRef.current = lastAssistant?.id ?? null;
			return;
		}
		if (!lastAssistant) return;
		if (lastSpokenRef.current === null) {
			// Enabling speaks only messages that arrive after the toggle.
			lastSpokenRef.current = lastAssistant.id;
			return;
		}
		if (lastSpokenRef.current === lastAssistant.id) return;
		lastSpokenRef.current = lastAssistant.id;
		if (snap.readOnly) return;
		const text = lastAssistant.text.slice(0, 8000);
		void (async () => {
			try {
				const audio = await client.synthesizeSpeech(text);
				const ctx = (audioCtxRef.current ??= new AudioContext());
				if (ctx.state === "suspended") await ctx.resume();
				const binary = atob(audio.data);
				const bytes = new Uint8Array(binary.length);
				for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
				const buffer = await ctx.decodeAudioData(bytes.buffer);
				audioSourceRef.current?.stop();
				const source = ctx.createBufferSource();
				source.buffer = buffer;
				source.connect(ctx.destination);
				audioSourceRef.current = source;
				source.start();
			} catch (err) {
				setTtsError(err instanceof Error ? err.message : String(err));
				window.setTimeout(() => setTtsError(null), 4000);
			}
		})();
	}, [client, lastAssistant, snap.readOnly, ttsEnabled]);

	// Task-card agent chips drill into the same drawer the rail uses.
	const agentIds = useMemo(() => new Set(snap.agents.map(a => a.id)), [snap.agents]);
	const toolHost = useMemo<ToolRenderHost>(
		() => ({
			hasAgent: id => agentIds.has(id),
			openAgent: id => {
				if (agentIds.has(id)) setSelectedId(id);
			},
		}),
		[agentIds],
	);

	// Auto-open the rail the first time a subagent appears.
	useEffect(() => {
		if (subCount > 0 && !autoOpenedRef.current) {
			autoOpenedRef.current = true;
			setRailOpen(true);
		}
	}, [subCount]);

	const title = snap.header?.title ?? snap.state?.sessionName ?? "session";
	useEffect(() => {
		document.title = `${title} · omp collab`;
	}, [title]);

	const drawerAgent = selectedId != null ? snap.agents.find(a => a.id === selectedId) : undefined;
	const toggleRail = useCallback(() => setRailOpen(open => !open), []);
	const closeDrawer = useCallback(() => setSelectedId(null), []);

	return (
		<div className={driving ? "sh-app sh-driving" : "sh-app"}>
			<div className="sh-ambient" />
			<HeaderBar
				header={snap.header}
				state={snap.state}
				phase={snap.phase}
				readOnly={snap.readOnly}
				subCount={subCount}
				railOpen={railOpen}
				ttsEnabled={ttsEnabled}
				driving={driving}
				onToggleTts={toggleTts}
				onToggleDriving={toggleDriving}
				onToggleRail={toggleRail}
				onLeave={onLeave}
			/>
			<main className="sh-main">
				<section className="sh-panel" data-rail={railOpen ? "true" : "false"}>
					<div className="sh-transcript">
						<Transcript
							entries={snap.entries}
							stream={snap.stream}
							streamDone={snap.streamDone}
							activeTools={snap.activeTools}
							working={snap.working}
							host={toolHost}
							phase={snap.phase}
							hasEarlier={snap.hasEarlier}
							loadingEarlier={snap.loadingEarlier}
							onLoadEarlier={() => {
								void client.loadEarlier();
							}}
						/>
					</div>
					<Composer
						client={client}
						phase={snap.phase}
						readOnly={snap.readOnly}
						uiRequest={snap.uiRequest}
						working={snap.working}
						queuedMessageCount={snap.state?.queuedMessageCount ?? 0}
						driving={driving}
					/>
				</section>
				{railOpen && (
					<>
						<div className="sh-rail-backdrop" onClick={() => setRailOpen(false)} />
						<aside className="sh-rail">
							<AgentsPanel
								agents={snap.agents}
								progress={snap.progress}
								lifecycle={snap.lifecycle}
								selectedId={selectedId}
								onSelect={setSelectedId}
							/>
						</aside>
					</>
				)}
			</main>
			{drawerAgent && (
				<>
					<div className="ag-drawer-backdrop" onClick={closeDrawer} />
					<AgentDrawer
						agent={drawerAgent}
						progress={snap.progress.get(drawerAgent.id)}
						lifecycle={snap.lifecycle.get(drawerAgent.id)}
						client={client}
						readOnly={snap.readOnly}
						host={toolHost}
						onClose={closeDrawer}
					/>
				</>
			)}
			<Banners
				phase={snap.phase}
				endedReason={snap.endedReason}
				loading={snap.loading}
				onRejoin={onRejoin}
				onNewLink={onLeave}
			/>
			{ttsError && (
				<div className="sh-banner sh-banner-error" role="status">
					TTS: {ttsError}
				</div>
			)}
			<Toasts notices={snap.notices} />
		</div>
	);
}
