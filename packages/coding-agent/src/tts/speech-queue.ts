/**
 * Cross-process turn queue for yield speech. OMP processes on one machine share
 * an atomic lock file; the lock is held from the first audio chunk until the
 * native player has drained, so two finished turns cannot play over each other.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";

const RETRY_MS = 50;
const STALE_MS = 30_000;

interface LockOwner {
	pid: number;
	token: string;
	at: number;
}

export interface SpeechQueueLease {
	release(): void;
}

function ownerAlive(pid: number): boolean {
	if (pid === process.pid) return true;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readOwner(file: string): LockOwner | null {
	try {
		const owner = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<LockOwner>;
		if (typeof owner.pid !== "number" || typeof owner.token !== "string" || typeof owner.at !== "number") return null;
		return owner as LockOwner;
	} catch {
		// A writer can be between create and write; retry rather than remove it.
		return null;
	}
}

function removeIfOwner(file: string, token: string): void {
	const owner = readOwner(file);
	if (owner?.token !== token) return;
	try {
		fs.unlinkSync(file);
	} catch {
		// Another release or stale cleanup won the race; either is fine.
	}
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const done = () => {
		clearTimeout(timer);
		signal.removeEventListener("abort", done);
		resolve();
	};
	const timer = setTimeout(done, ms);
	timer.unref?.();
	signal.addEventListener("abort", done, { once: true });
	return promise;
}

/** Acquire the machine-local speech lock, or null when aborted while waiting. */
export async function acquireSpeechQueue(
	signal: AbortSignal,
	directory = process.env.OMP_SPEECH_QUEUE_DIR || path.join(os.tmpdir(), "omp-speech-queue"),
): Promise<SpeechQueueLease | null> {
	if (signal.aborted) return null;
	fs.mkdirSync(directory, { recursive: true });
	const file = path.join(directory, "turn.lock");
	for (;;) {
		if (signal.aborted) return null;
		const owner: LockOwner = { pid: process.pid, token: randomUUID(), at: Date.now() };
		let fd: number | undefined;
		try {
			fd = fs.openSync(file, "wx");
			fs.writeFileSync(fd, JSON.stringify(owner));
			fs.closeSync(fd);
			fd = undefined;
			return { release: () => removeIfOwner(file, owner.token) };
		} catch (error) {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {
					// Best effort; the file may still be released by token below.
				}
			}
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}

		const current = readOwner(file);
		if (current && !ownerAlive(current.pid) && Date.now() - current.at > STALE_MS) {
			removeIfOwner(file, current.token);
			continue;
		}
		// A missing/partial owner file may be a writer in progress, but it must
		// not wait forever if the writer died before writing its JSON.
		let stale = false;
		try {
			const stat = fs.statSync(file);
			stale = Date.now() - stat.mtimeMs > STALE_MS;
		} catch {
			// Another acquirer released it between read and stat; retry now.
			continue;
		}
		if (stale) {
			try {
				fs.unlinkSync(file);
			} catch {
				// Another acquirer won the stale cleanup; retry the create.
			}
			continue;
		}
		await wait(RETRY_MS, signal);
	}
}
