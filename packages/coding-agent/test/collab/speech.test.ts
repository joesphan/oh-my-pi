import { afterEach, describe, expect, it, vi } from "bun:test";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(async () => {
	await cleanupCollab();
	vi.restoreAllMocks();
});

describe("collab guest speech frames", () => {
	it("transcribes guest audio and returns text to the requester", async () => {
		installInMemoryRelay();
		const { ctx } = hostFixture();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ text: "hello there" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({
			t: "asr",
			reqId: 7,
			data: Buffer.from("fake-audio").toString("base64"),
			mimeType: "audio/webm",
		});
		await waitFor(
			() => guest.frames.some(frame => frame.t === "asr-result" && frame.reqId === 7),
			"missing asr-result",
		);
		expect(guest.frames.find(frame => frame.t === "asr-result" && frame.reqId === 7)).toMatchObject({
			t: "asr-result",
			reqId: 7,
			text: "hello there",
		});
	}, 20_000);

	it("synthesizes requested speech and returns base64 audio", async () => {
		installInMemoryRelay();
		const { ctx } = hostFixture();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(new Uint8Array([1, 2, 3]), {
				status: 200,
				headers: { "content-type": "audio/wav" },
			}),
		);
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({ t: "tts", reqId: 9, text: "speak this" });
		await waitFor(
			() => guest.frames.some(frame => frame.t === "tts-result" && frame.reqId === 9),
			"missing tts-result",
		);
		expect(guest.frames.find(frame => frame.t === "tts-result" && frame.reqId === 9)).toMatchObject({
			t: "tts-result",
			reqId: 9,
			data: "AQID",
			mimeType: "audio/wav",
		});
	}, 20_000);
});
