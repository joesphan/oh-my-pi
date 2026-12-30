import { feedback } from "../modes/view-model/chrome/status-notice";
import { cfgSpeechLength } from "../tts/settings";
import { clearSubmittedText } from "./helpers/draft";
import { commandConsumed, usage } from "./helpers/parse";
import { subcommands } from "./helpers/spec-handlers";
import type { SlashCommandResult, SlashCommandRuntime, SlashCommandSpec, TuiSlashCommandRuntime } from "./types";

const SPEECH_LENGTHS = ["short", "medium", "long"] as const;
type SpeechLength = (typeof SPEECH_LENGTHS)[number];

const SPEECH_LENGTH_DETAILS: Record<SpeechLength, string> = {
	short: "Speak only the first sentence",
	medium: "Speak the first paragraph",
	long: "Speak the whole reply",
};

function parseSpeechLength(raw: string): SpeechLength | undefined {
	const value = raw.trim().toLowerCase();
	return (SPEECH_LENGTHS as readonly string[]).includes(value) ? (value as SpeechLength) : undefined;
}

function setSpeechLength(settings: SlashCommandRuntime["settings"], length: SpeechLength): Promise<void> {
	cfgSpeechLength.set(settings, length);
	return settings.flush();
}

export const BUILTIN_SPEECH_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "speech",
		inline: true,
		icon: "voice",
		description: "Set how much of each reply is spoken aloud",
		acpDescription: "Set spoken reply length",
		acpInputHint: "[short|medium|long]",
		inlineHint: "[short|medium|long]",
		allowArgs: true,
		allowFileArgs: false,
		subcommands: subcommands(
			Object.fromEntries(
				SPEECH_LENGTHS.map(length => [
					length,
					{ description: SPEECH_LENGTH_DETAILS[length], inline: true as const },
				]),
			),
		),
		getTuiAutocompleteDescription: runtime => `Speech length: ${cfgSpeechLength.get(runtime.ctx.settings)}`,
		handle: async (command, runtime): Promise<SlashCommandResult> => {
			const raw = command.args.trim();
			if (!raw) {
				await runtime.output(
					`Speech length: ${cfgSpeechLength.get(runtime.settings)}. Use /speech short|medium|long.`,
				);
				return commandConsumed();
			}
			const length = parseSpeechLength(raw);
			if (!length) return usage("Usage: /speech [short|medium|long]", runtime);
			await setSpeechLength(runtime.settings, length);
			await runtime.output(`Speech length set to ${length}.`);
			return commandConsumed();
		},
		handleTui: async (command, runtime: TuiSlashCommandRuntime): Promise<void> => {
			clearSubmittedText(runtime);
			const { ctx } = runtime;
			let raw = command.args.trim();
			if (!raw) {
				const current = cfgSpeechLength.get(ctx.settings);
				const picked = await ctx.showHookSelector(
					"Speech length",
					SPEECH_LENGTHS.map(length => ({
						label: length,
						description: `${SPEECH_LENGTH_DETAILS[length]}${length === current ? " (current)" : ""}`,
					})),
					{ initialIndex: SPEECH_LENGTHS.indexOf(current) },
					{ kind: "user" },
				);
				if (picked === undefined) return;
				raw = picked;
			}
			const length = parseSpeechLength(raw);
			if (!length) {
				ctx.showWarning("Usage: /speech [short|medium|long]");
				return;
			}
			await setSpeechLength(ctx.settings, length);
			ctx.showStatus(`Speech length set to ${length}.`, feedback.state);
		},
	},
];
