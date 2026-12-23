/**
 * Discover local Collab hosts and retrieve a link on explicit request.
 */
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { runCollabLinkCommand, runCollabListCommand, runCollabOpenCommand } from "../cli/collab-cli";
import { collabHelp as commandHelp } from "../cli/command-help";
import { CollabControlError } from "../collab/control";
import { CollabLinkError } from "../collab/registry";

export default class Collab extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "list (default), link, or open",
			required: false,
			options: ["list", "link", "open"],
		}),
		selector: Args.string({
			description: "Host instance ID/PID (link) or session PID/session ID (open)",
			required: false,
		}),
	};

	static flags = {
		view: Flags.boolean({
			description: "Request a view-only link instead of control access (link only)",
			default: false,
		}),
		json: Flags.boolean({ char: "j", description: "Emit deterministic machine-readable JSON", default: false }),
	};

	static examples = [
		"omp collab list",
		"omp collab list --json",
		"omp collab link <instanceId|pid>",
		"omp collab link <pid> --view",
		"omp collab open <pid|sessionId>",
	];

	async run(): Promise<void> {
		const { args, argv, flags } = await this.parse(Collab);
		const action = args.action ?? "list";
		if (action === "list") {
			if (argv.length > 1 || flags.view) {
				throw new CliUsageError("collab list accepts no selector or --view (usage: collab list [--json])");
			}
			await runCollabListCommand({ json: flags.json });
			return;
		}
		if (action === "open") {
			if (argv.length !== 2 || !args.selector) {
				throw new CliUsageError(
					"collab open requires exactly one selector (usage: collab open <pid|sessionId> [--view] [--json])",
				);
			}
			try {
				await runCollabOpenCommand({ selector: args.selector, view: flags.view, json: flags.json });
			} catch (error) {
				if (!(error instanceof CollabControlError) && !(error instanceof CollabLinkError)) throw error;
				process.stderr.write(`error: ${error.message}\n`);
				process.exitCode = 1;
			}
			return;
		}

		if (argv.length !== 2 || !args.selector) {
			throw new CliUsageError(
				"collab link requires exactly one selector (usage: collab link <instanceId|pid> [--view] [--json])",
			);
		}
		try {
			await runCollabLinkCommand({ selector: args.selector, view: flags.view, json: flags.json });
		} catch (error) {
			if (!(error instanceof CollabLinkError)) throw error;
			process.stderr.write(`error: ${error.message}\n`);
			process.exitCode = 1;
		}
	}
}
