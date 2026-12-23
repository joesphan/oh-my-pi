/**
 * On-demand Collab open control for interactive omp sessions.
 *
 * Every interactive session publishes a private local IPC endpoint even when
 * it is not hosting a room. An authenticated local caller (for example the
 * dashboard, or `omp collab open <pid>`) can request that the session start
 * a Collab room, which then publishes itself through the normal host registry.
 *
 * Metadata carries no capability: only pid, session id, endpoint, and a random
 * per-publication bearer token in an owner-only directory. The endpoint dies
 * with the process.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { IpcConnection, IpcServer, ipcEndpoint } from "@oh-my-pi/pi-natives";
import { getBaseConfigRoot, isEnoent, isFsError } from "@oh-my-pi/pi-utils";
import type { CollabAccess } from "./registry";

export const COLLAB_CONTROL_VERSION = 1;

const MAX_REQUEST_BYTES = 4 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_FIELD_CHARS = 1024;
const DEFAULT_QUERY_TIMEOUT_MS = 1_500;
const OPEN_TIMEOUT_MS = 30_000;

export interface CollabControlSnapshot {
	pid: number;
	sessionId: string;
	sessionName: string | null;
	cwd: string;
	model: { provider: string; id: string } | null;
	/** Whether the session is currently hosting a Collab room. */
	collab: boolean;
	instanceId: string | null;
	access: CollabAccess | null;
}

export interface CollabControlSource {
	snapshot(): CollabControlSnapshot;
	open(access: CollabAccess): Promise<CollabControlSnapshot>;
}

export interface CollabControlPublication {
	readonly endpoint: string;
	close(): Promise<void>;
}

export interface CollabControlOptions {
	dir?: string;
}

export type CollabControlErrorCode = "not_found" | "ambiguous" | "unreachable" | "open_failed" | "unsupported";

export class CollabControlError extends Error {
	readonly code: CollabControlErrorCode;
	constructor(code: CollabControlErrorCode, message: string) {
		super(message);
		this.name = "CollabControlError";
		this.code = code;
	}
}

/** Discovery metadata directory for live-session control endpoints. */
export function collabControlRuntimeDir(): string {
	return path.join(getBaseConfigRoot(), "run", "collab-control");
}

interface DiscoveryMetadata {
	version: number;
	pid: number;
	endpoint: string;
	createdAt: number;
	token: string;
}

const Access = type("'view' | 'control'");
const ModelShape = type({ "+": "delete", provider: "string", id: "string" });

const SnapshotShape = type({
	"+": "delete",
	pid: "number.integer > 0",
	sessionId: "string",
	sessionName: "string | null",
	cwd: "string",
	model: ModelShape.or("null"),
	collab: "boolean",
	instanceId: "string | null",
	access: "'view' | 'control' | null",
});

const MetadataShape = type({
	"+": "delete",
	version: "number",
	pid: "number.integer > 0",
	endpoint: "string > 0",
	createdAt: "number",
	token: "string > 0",
});

function parseMetadata(text: string): DiscoveryMetadata | null {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return null;
	}
	const meta = MetadataShape(raw);
	return meta instanceof type.errors ? null : meta;
}

function parseSnapshot(raw: unknown): CollabControlSnapshot | null {
	const snapshot = SnapshotShape(raw);
	return snapshot instanceof type.errors ? null : snapshot;
}

function boundField(value: string): string {
	return value.length > MAX_FIELD_CHARS ? value.slice(0, MAX_FIELD_CHARS) : value;
}

function boundSnapshot(snapshot: CollabControlSnapshot): CollabControlSnapshot {
	return {
		...snapshot,
		sessionId: boundField(snapshot.sessionId),
		sessionName: snapshot.sessionName === null ? null : boundField(snapshot.sessionName),
		cwd: boundField(snapshot.cwd),
		model: snapshot.model
			? { provider: boundField(snapshot.model.provider), id: boundField(snapshot.model.id) }
			: null,
		instanceId: snapshot.instanceId === null ? null : boundField(snapshot.instanceId),
	};
}

function tokenMatches(expected: string, presented: unknown): boolean {
	if (typeof presented !== "string") return false;
	const a = Buffer.from(expected, "utf8");
	const b = Buffer.from(presented, "utf8");
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

function handleConnection(
	connection: IpcConnection,
	token: string,
	source: CollabControlSource,
	onClose: () => void,
): void {
	let handled = false;
	const respond = (payload: object): void => {
		handled = true;
		connection.send(JSON.stringify(payload));
		connection.end();
	};
	const fail = (error: string): void => respond({ ok: false, v: COLLAB_CONTROL_VERSION, error });
	connection.start(line => {
		if (handled) return;
		handled = true;
		let request: unknown;
		try {
			request = JSON.parse(line.trim());
		} catch {
			fail("malformed_request");
			return;
		}
		if (typeof request !== "object" || request === null) {
			fail("malformed_request");
			return;
		}
		const { v, token: presented, op, access } = request as Record<string, unknown>;
		if (v !== COLLAB_CONTROL_VERSION) {
			fail("unsupported_protocol");
			return;
		}
		if (!tokenMatches(token, presented)) {
			fail("authentication_failed");
			return;
		}
		if (op === "snapshot") {
			try {
				respond({ ok: true, v: COLLAB_CONTROL_VERSION, snapshot: boundSnapshot(source.snapshot()) });
			} catch {
				fail("snapshot_unavailable");
			}
			return;
		}
		if (op !== "open") {
			fail("invalid_operation");
			return;
		}
		if (!Access.allows(access)) {
			fail("invalid_access");
			return;
		}
		Promise.resolve()
			.then(() => source.open(access))
			.then(
				snapshot => respond({ ok: true, v: COLLAB_CONTROL_VERSION, snapshot: boundSnapshot(snapshot) }),
				err => fail(`open_failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 500)),
			);
	}, onClose);
}

async function ensurePrivateDir(dir: string): Promise<void> {
	await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
	const stat = await fs.promises.lstat(dir);
	if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`invalid collab control directory: ${dir}`);
	if (process.platform === "win32") return;
	const uid = process.getuid?.();
	if (uid !== undefined && stat.uid !== uid) {
		throw new Error(`collab control directory is not owned by the current user: ${dir}`);
	}
	if ((stat.mode & 0o077) !== 0) await fs.promises.chmod(dir, 0o700);
}

function endpointFiles(endpoint: string): string[] {
	return process.platform === "win32" ? [] : [endpoint, `${endpoint}.bind.lock`];
}

function removeFilesSync(files: string[]): void {
	for (const file of files) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
}

export async function publishCollabControl(
	source: CollabControlSource,
	options?: CollabControlOptions,
): Promise<CollabControlPublication> {
	const dir = options?.dir ?? collabControlRuntimeDir();
	await ensurePrivateDir(dir);
	const entryId = crypto.randomBytes(8).toString("hex");
	const token = crypto.randomBytes(32).toString("hex");
	const endpoint = ipcEndpoint(dir, entryId);
	const metaPath = path.join(dir, `${entryId}.json`);

	const liveConnections = new Set<IpcConnection>();
	const server = await IpcServer.listen(
		endpoint,
		{ framing: "lines", maxFrameBytes: MAX_REQUEST_BYTES },
		connection => {
			liveConnections.add(connection);
			handleConnection(connection, token, source, () => liveConnections.delete(connection));
		},
	);
	try {
		const meta: DiscoveryMetadata = {
			version: COLLAB_CONTROL_VERSION,
			pid: process.pid,
			endpoint,
			createdAt: Date.now(),
			token,
		};
		const tmpPath = `${metaPath}.tmp`;
		const handle = await fs.promises.open(tmpPath, "wx", 0o600);
		try {
			try {
				await handle.writeFile(JSON.stringify(meta), "utf8");
			} finally {
				await handle.close();
			}
			await fs.promises.rename(tmpPath, metaPath);
		} catch (err) {
			fs.rmSync(tmpPath, { force: true });
			throw err;
		}
	} catch (err) {
		await server.close();
		removeFilesSync(endpointFiles(endpoint));
		throw err;
	}

	const removeArtifactsOnExit = (): void => removeFilesSync([metaPath, ...endpointFiles(endpoint)]);
	process.once("exit", removeArtifactsOnExit);

	let closed = false;
	return {
		endpoint,
		async close(): Promise<void> {
			if (closed) return;
			closed = true;
			process.off("exit", removeArtifactsOnExit);
			for (const connection of liveConnections) connection.destroy();
			removeFilesSync([metaPath]);
			await server.close();
			removeFilesSync(endpointFiles(endpoint));
		},
	};
}

type QueryResult = { status: "ok"; value: unknown } | { status: "dead" } | { status: "skip"; error?: string };

function query(meta: DiscoveryMetadata, request: object, timeoutMs: number): Promise<QueryResult> {
	const { promise, resolve } = Promise.withResolvers<QueryResult>();
	let connection: IpcConnection | undefined;
	let settled = false;
	const finish = (result: QueryResult): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		connection?.destroy();
		resolve(result);
	};
	const timer = setTimeout(() => finish({ status: "skip", error: "timeout" }), timeoutMs);
	const onLine = (line: string): void => {
		let response: unknown;
		try {
			response = JSON.parse(line);
		} catch {
			finish({ status: "skip" });
			return;
		}
		if (typeof response !== "object" || response === null) {
			finish({ status: "skip" });
			return;
		}
		const { ok, error } = response as Record<string, unknown>;
		if (ok !== true) {
			finish({ status: "skip", error: typeof error === "string" ? error : undefined });
			return;
		}
		finish({ status: "ok", value: response });
	};
	IpcConnection.connect(meta.endpoint, { framing: "lines", timeoutMs, maxFrameBytes: MAX_RESPONSE_BYTES }).then(
		conn => {
			if (settled) {
				conn.destroy();
				return;
			}
			connection = conn;
			conn.start(onLine, () => finish({ status: "skip" }));
			conn.send(JSON.stringify({ v: COLLAB_CONTROL_VERSION, token: meta.token, ...request }));
		},
		err => {
			const code = isFsError(err) ? err.code : undefined;
			finish({ status: code === "ENOENT" || code === "ECONNREFUSED" ? "dead" : "skip" });
		},
	);
	return promise;
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function pruneEntry(dir: string, name: string, meta: DiscoveryMetadata | null): Promise<void> {
	try {
		await fs.promises.rm(path.join(dir, name), { force: true });
		if (meta && process.platform !== "win32") {
			const ownsEndpoint =
				meta.endpoint.startsWith(dir + path.sep) ||
				meta.endpoint === ipcEndpoint(dir, path.basename(name, ".json"));
			if (ownsEndpoint) {
				for (const file of endpointFiles(meta.endpoint)) await fs.promises.rm(file, { force: true });
			}
		}
	} catch {
		// Best-effort cleanup.
	}
}

interface LiveControl {
	name: string;
	meta: DiscoveryMetadata;
	snapshot: CollabControlSnapshot;
}

async function listControls(dir: string, timeoutMs: number): Promise<LiveControl[]> {
	let names: string[];
	try {
		names = (await fs.promises.readdir(dir)).filter(name => name.endsWith(".json"));
	} catch (err) {
		if (isEnoent(err)) return [];
		throw err;
	}
	const results = await Promise.all(
		names.map(async name => {
			let text: string;
			try {
				text = await Bun.file(path.join(dir, name)).text();
			} catch {
				return null;
			}
			const meta = parseMetadata(text);
			if (!meta) {
				await pruneEntry(dir, name, null);
				return null;
			}
			if (meta.version !== COLLAB_CONTROL_VERSION) {
				if (!pidAlive(meta.pid)) await pruneEntry(dir, name, meta);
				return null;
			}
			const result = await query(meta, { op: "snapshot" }, timeoutMs);
			if (result.status === "dead") {
				await pruneEntry(dir, name, meta);
				return null;
			}
			if (result.status !== "ok") return null;
			const snapshot = parseSnapshot((result.value as Record<string, unknown>).snapshot);
			return snapshot ? ({ name, meta, snapshot } satisfies LiveControl) : null;
		}),
	);
	return results.filter((entry): entry is LiveControl => entry !== null);
}

/**
 * Ask a live interactive session to start hosting Collab.
 * Selector is a PID or a session id.
 */
export async function openCollabControl(
	selector: string,
	access: CollabAccess,
	options?: CollabControlOptions,
): Promise<CollabControlSnapshot> {
	const wanted = selector.trim();
	if (!wanted) throw new CollabControlError("not_found", "selector is required");
	const dir = options?.dir ?? collabControlRuntimeDir();
	const live = await listControls(dir, DEFAULT_QUERY_TIMEOUT_MS);
	const numeric = /^[1-9][0-9]*$/.test(wanted);
	const matches = live.filter(entry =>
		numeric ? entry.snapshot.pid === Number(wanted) : entry.snapshot.sessionId === wanted,
	);
	if (matches.length === 0) {
		throw new CollabControlError(
			"not_found",
			`no live collab control session matches ${wanted} (the process may predate on-demand collab or not be an interactive omp session)`,
		);
	}
	if (matches.length > 1) {
		throw new CollabControlError("ambiguous", `${wanted} matches more than one live omp session`);
	}
	const [{ meta, snapshot }] = matches;
	const result = await query(meta, { op: "open", access }, OPEN_TIMEOUT_MS);
	if (result.status !== "ok") {
		const error = result.status === "skip" ? result.error : undefined;
		if (error?.startsWith("open_failed:")) {
			throw new CollabControlError("open_failed", error.slice("open_failed:".length).trim());
		}
		throw new CollabControlError("unreachable", error || "session did not answer the open request");
	}
	const opened = parseSnapshot((result.value as Record<string, unknown>).snapshot);
	return opened ?? snapshot;
}
