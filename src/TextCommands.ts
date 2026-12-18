import { Client, Message } from "discord.js";
import PocketBase, { RecordModel } from "pocketbase";

type CommandRecord = { server: string; command: string; response: string };

/** Finds the command's response for a Discord server, or null. Throws when the store cannot be read. */
export type TextCommandLookup = (guildId: string, command: string) => Promise<{ response: string } | null>;

/** The PocketBase lookup, as it has always been. */
export function pocketbaseTextCommands(pocketbase: PocketBase): TextCommandLookup {
	return (guildId, command) =>
		pocketbase
			.collection("commands")
			.getFirstListItem<RecordModel & CommandRecord>(`discord_server~"${guildId}"&&command="${command}"`)
			.catch((e) => {
				if (e.status !== 404) throw e;
				else return null;
			});
}

/**
 * Answers `!command` messages from `pocketbase`, or from `lookup` when one is given (the PostgreSQL commands,
 * see utils/TextCommandsPostgres.ts). Only one of them is asked.
 */
export default function TextCommands(client: Client, pocketbase: PocketBase, lookup?: TextCommandLookup) {
	const find = lookup ?? pocketbaseTextCommands(pocketbase);

	client.on("messageCreate", async (message): Promise<any> => {
		if (!message.guild) return;

		const args = message.content.split(" ");
		const command = args
			.find((arg) => arg.startsWith("!"))
			?.toLowerCase()
			.replaceAll(/"/g, "")
			.replaceAll("'", "");
		if (!command) return;

		const record = await find(message.guild.id, command);
		if (!record) return;

		const response = parseResponse(args, record.response, message);

		message.reply({
			content: response,
			allowedMentions: { repliedUser: false },
		});
	});

	function parseResponse(args: string[], response: string, message: Message) {
		return response
			.replaceAll("${user}", message.author.displayName)
			.replaceAll("${channel}", `<#${message.channel.id}>`)
			.replace(/\${random\.(\d+)-(\d+)}/g, (match, ...captureGroups) => {
				const start = parseInt(captureGroups[0]);
				const end = parseInt(captureGroups[1]);
				return (Math.floor(Math.random() * (end - start + 1)) + start).toString();
			})
			.replace(/\${(\d+)}/g, (match, ...captureGroups) => args[parseInt(captureGroups[0])])
			.replace(/\${(\d+):(\d+)?}/g, (match, ...captureGroups) => {
				const start = Math.min(parseInt(captureGroups[0]), args.length - 1);
				const end = typeof captureGroups[1] === "string" ? parseInt(captureGroups[1]) : args.length - 1;
				return args.slice(start, Math.max(start, end) + 1).join(" ");
			})
			.replace(/\${random\.pick ([^}]+)}/g, (match, ...captureGroups) => {
				const choices = captureGroups[0].split("' '");
				choices[0] = choices[0].replace(/^'/, "");
				choices[choices.length - 1] = choices[choices.length - 1].replace(/'$/, "");
				return choices[Math.floor(Math.random() * choices.length)];
			});
	}
}
