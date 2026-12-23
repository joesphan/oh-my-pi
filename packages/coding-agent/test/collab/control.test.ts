import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type CollabControlPublication,
	type CollabControlSnapshot,
	type CollabControlSource,
	CollabControlError,
	openCollabControl,
	publishCollabControl,
} from "@oh-my-pi/pi-coding-agent/collab/control";
import type { CollabAccess } from "@oh-my-pi/pi-coding-agent/collab/registry";

const cleanupDirs: string[] = [];
const openPublications: CollabControlPublication[] = [];

afterEach(async () => {
	for (const pub of openPublications.splice(0)) await pub.close().catch(() => {});
	for (const dir of cleanupDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collab-control-"));
	cleanupDirs.push(dir);
	return dir;
}

function fixture(sessionId = "01a2b3c4-d5e6-7f80-9abc-def012345678") {
	const state: { snapshot: CollabControlSnapshot; opens: CollabAccess[] } = {
		snapshot: {
			pid: process.pid,
			sessionId,
			sessionName: "control fixture",
			cwd: "/tmp/control-fixture",
			model: { provider: "test", id: "model" },
			collab: false,
			instanceId: null,
			access: null,
		},
		opens: [],
	};
	const source: CollabControlSource = {
		snapshot: () => state.snapshot,
		open: async access => {
			state.opens.push(access);
			state.snapshot = { ...state.snapshot, collab: true, instanceId: "instance1234", access };
			return state.snapshot;
		},
	};
	return { source, state };
}

describe("collab live control", () => {
	it("opens a room by pid or session id and returns the updated snapshot", async () => {
		const dir = await tempDir();
		const f = fixture();
		openPublications.push(await publishCollabControl(f.source, { dir }));

		const opened = await openCollabControl(String(process.pid), "control", { dir });
		expect(opened.collab).toBe(true);
		expect(opened.instanceId).toBe("instance1234");
		expect(opened.access).toBe("control");
		expect(f.state.opens).toEqual(["control"]);

		const bySession = await openCollabControl(f.state.snapshot.sessionId, "view", { dir });
		expect(bySession.access).toBe("view");
		expect(f.state.opens).toEqual(["control", "view"]);
	});

	it("reports a missing live session without leaking stale entries", async () => {
		const dir = await tempDir();
		const f = fixture();
		const pub = await publishCollabControl(f.source, { dir });
		await pub.close();
		await expect(openCollabControl(String(process.pid), "control", { dir })).rejects.toBeInstanceOf(
			CollabControlError,
		);
		await expect(openCollabControl("missing-session", "control", { dir })).rejects.toMatchObject({
			code: "not_found",
		});
	});
});
