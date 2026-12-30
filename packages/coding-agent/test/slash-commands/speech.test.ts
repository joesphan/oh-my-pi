import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { TuiSlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { cfgSpeechLength } from "@oh-my-pi/pi-coding-agent/tts/settings";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

describe("/speech slash command", () => {
	it("sets speech.length live from an explicit argument", async () => {
		const settings = Settings.isolated();
		const h = tuiSlash({ settings });

		expect(await h.run("/speech short")).toBe(true);
		expect(cfgSpeechLength.get(settings)).toBe("short");
		expect(h.showStatus).toHaveBeenCalledWith("Speech length set to short.", { kind: "state" });
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it("opens a picker on bare /speech and applies the choice", async () => {
		const settings = Settings.isolated();
		const showHookSelector = vi.fn(async () => "medium");
		const h = tuiSlash({ settings, showHookSelector });

		expect(await h.run("/speech")).toBe(true);
		expect(showHookSelector).toHaveBeenCalledWith(
			"Speech length",
			[
				{ label: "short", description: "Speak only the first sentence" },
				{ label: "medium", description: "Speak the first paragraph" },
				{ label: "long", description: "Speak the whole reply (current)" },
			],
			{ initialIndex: 2 },
			{ kind: "user" },
		);
		expect(cfgSpeechLength.get(settings)).toBe("medium");
	});

	it("completes the three lengths and runs inline without clearing a draft", async () => {
		const settings = Settings.isolated();
		const h = tuiSlash({ settings });
		const speech = buildTuiBuiltinSlashCommands({ ctx: h.ctx } as TuiSlashCommandRuntime).find(
			command => command.name === "speech",
		);

		expect(
			speech?.getArgumentCompletions && (await speech.getArgumentCompletions("")).map(item => item.label),
		).toEqual(["short", "medium", "long"]);
		expect(await h.run("/speech long", { inline: true })).toBe(true);
		expect(cfgSpeechLength.get(settings)).toBe("long");
		expect(h.composer.clearDraft).not.toHaveBeenCalled();
	});

	it("supports the text/ACP host and reports the current value when called bare", async () => {
		const settings = Settings.isolated();
		const h = acpSlash({} as never, { settings });

		expect(await h.run("/speech medium")).toEqual({ consumed: true });
		expect(cfgSpeechLength.get(settings)).toBe("medium");
		expect(h.printed()).toBe("Speech length set to medium.");
		await h.run("/speech");
		expect(h.printed()).toContain("Speech length: medium");
	});
});
