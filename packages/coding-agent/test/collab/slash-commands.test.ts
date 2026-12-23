/**
 * Contract: control guests can change the host session model with `/model` /
 * `/switch` slash commands; the prompt frame is intercepted and never reaches
 * the model as user text. Unknown models and read-only links are refused.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";
import { waitFor } from "./helpers/throttled-host";

afterEach(cleanupCollab);

const OPUS = {
	provider: "anthropic",
	api: "anthropic-messages",
	id: "claude-opus-4-5",
	contextWindow: 200_000,
	reasoning: true,
} as unknown as Model;
const SONNET = {
	provider: "anthropic",
	api: "anthropic-messages",
	id: "claude-sonnet-4-5",
	contextWindow: 200_000,
	reasoning: true,
} as unknown as Model;
const MODELS = [OPUS, SONNET];

function modelContext() {
	const fixture = hostFixture();
	const ctx = fixture.ctx;
	const session = ctx.session as unknown as Record<string, unknown>;
	const switched: Model[] = [];
	session.model = OPUS;
	session.scopedModels = [];
	session.modelRegistry = {
		getAll: () => MODELS,
		getAvailable: () => MODELS,
		hasConfiguredAuth: () => true,
		refreshSelectedModelMetadata: async (model: Model) => model,
	};
	session.setModelTemporary = async (model: Model) => {
		switched.push(model);
		session.model = model;
	};
	session.setModelSpeed = vi.fn(() => true);
	session.setThinkingLevel = vi.fn();
	session.configuredThinkingLevel = () => "high";
	session.getAvailableEffortSelectors = () => ["low", "medium", "high"];
	return { ...fixture, ctx: ctx as InteractiveModeContext, switched };
}

describe("collab guest slash commands", () => {
	it("/model <selector> switches the host session model instead of prompting the agent", async () => {
		installInMemoryRelay();
		const { ctx, switched, seen } = modelContext();
		const promptCustomMessage = vi.fn(async () => true);
		ctx.session.promptCustomMessage = promptCustomMessage;
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({ t: "prompt", text: "/model sonnet" });
		await waitFor(() => switched.length > 0, "the host never switched models");
		expect(switched).toEqual([SONNET]);
		expect(promptCustomMessage).not.toHaveBeenCalled();
		await waitFor(
			() => seen.notices.some(notice => notice === "Model set to anthropic/claude-sonnet-4-5."),
			"missing model notice",
		);
	}, 20_000);

	it("/model without a selector reports the current model and does not prompt", async () => {
		installInMemoryRelay();
		const { ctx, seen } = modelContext();
		const promptCustomMessage = vi.fn(async () => true);
		ctx.session.promptCustomMessage = promptCustomMessage;
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({ t: "prompt", text: "/model" });
		await waitFor(
			() => seen.notices.some(notice => notice === "Current model: anthropic/claude-opus-4-5"),
			"missing current-model notice",
		);
		expect(promptCustomMessage).not.toHaveBeenCalled();
	}, 20_000);

	it("reports an unknown model to the requesting guest without prompting", async () => {
		installInMemoryRelay();
		const { ctx } = modelContext();
		const promptCustomMessage = vi.fn(async () => true);
		ctx.session.promptCustomMessage = promptCustomMessage;
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({ t: "prompt", text: "/switch nope-9000" });
		await waitFor(
			() => guest.frames.some(frame => frame.t === "error" && frame.message.includes("Unknown model: nope-9000")),
			"the guest never saw the unknown-model error",
		);
		expect(promptCustomMessage).not.toHaveBeenCalled();
	}, 20_000);

	it("/help lists the collab slash commands without prompting", async () => {
		installInMemoryRelay();
		const { ctx, seen } = modelContext();
		const promptCustomMessage = vi.fn(async () => true);
		ctx.session.promptCustomMessage = promptCustomMessage;
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({ t: "prompt", text: "/help" });
		await waitFor(
			() => seen.notices.some(notice => notice.includes("/compact")),
			"missing collab help notice",
		);
		expect(promptCustomMessage).not.toHaveBeenCalled();
	}, 20_000);

	it("/effort changes the host thinking level", async () => {
		installInMemoryRelay();
		const { ctx, seen } = modelContext();
		const guest = (await startHost(ctx)).join("panel", true);
		await waitFor(() => guest.frames.some(frame => frame.t === "welcome"), "the guest was never welcomed");

		guest.socket.send({ t: "prompt", text: "/effort low" });
		await waitFor(
			() => seen.notices.some(notice => notice === "Thinking set to low."),
			"the host never changed effort",
		);
		expect(ctx.session.setThinkingLevel).toHaveBeenCalledWith("low");
	}, 20_000);
});
