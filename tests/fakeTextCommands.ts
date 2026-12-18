import { EventEmitter } from "node:events";

import TextCommands, { type TextCommandLookup } from "../src/TextCommands.ts";

// Fakes for the text command tests. Nothing here talks to Discord or PocketBase.

export type Reply = { channelId: string; content: string; allowedMentions: unknown };

/** Text commands on a fake client. `send` hands it a message and resolves when the handler is done. */
export function fakeDiscord(pocketbase: unknown, lookup?: TextCommandLookup) {
	const client = new EventEmitter();
	TextCommands(client as any, pocketbase as any, lookup);
	const [handler] = client.listeners("messageCreate") as ((message: unknown) => Promise<unknown>)[];
	const replies: Reply[] = [];
	return {
		replies,
		send(guildId: string | null, content: string, channelId = "900000000000000001") {
			const message = {
				guild: guildId === null ? null : { id: guildId },
				content,
				author: { displayName: "Member" },
				channel: { id: channelId },
				reply: (options: { content: string; allowedMentions: unknown }) => replies.push({ channelId, ...options }),
			};
			return handler!(message);
		},
	};
}

/** A PocketBase whose commands collection holds `records`; a server matches as an exact member of discord_server. */
export function fakePocketBase(records: typeof RECORDS) {
	const filters: string[] = [];
	return {
		filters,
		collection(name: string) {
			if (name !== "commands") throw new Error(`unexpected collection ${name}`);
			return {
				async getFirstListItem(filter: string) {
					filters.push(filter);
					const match = /^discord_server~"([^"]*)"&&command="([^"]*)"$/.exec(filter);
					if (!match) throw Object.assign(new Error(`unexpected filter ${filter}`), { status: 400 });
					const record = records.find((r) => r.discord_server.includes(match[1]!) && r.command === match[2]);
					if (!record) throw Object.assign(new Error("not found"), { status: 404 });
					return record;
				},
			};
		},
	};
}

export const GUILD_A = "391355330241757205";
export const GUILD_B = "787222656926744586";
export const GUILD_C = "155020885521203200";

/** Synthetic command rows, as PocketBase records. */
export const RECORDS = [
	{
		id: "synthcmd0000001",
		command: "!discord",
		response: "Join us, ${user}!",
		only_replies: false,
		discord_server: [GUILD_A, GUILD_B],
		twitch_channel: ["rawb"],
	},
	{ id: "synthcmd0000002", command: "!lurk", response: "${user} lurks", only_replies: true, discord_server: [], twitch_channel: ["rawb"] },
	{ id: "synthcmd0000003", command: "!rules", response: "Rules are in ${channel}, ${1}", only_replies: false, discord_server: [GUILD_B], twitch_channel: [] },
	{ id: "synthcmd0000004", command: "!rules", response: "Guild A rules", only_replies: true, discord_server: [GUILD_A], twitch_channel: [] },
	{
		id: "synthcmd0000005",
		command: "!roll",
		response: "${user} rolls ${random.1-6} for ${1:} ${random.pick 'a' 'b c'}",
		only_replies: false,
		discord_server: [GUILD_C],
		twitch_channel: ["danidipp"],
	},
];

export const MESSAGES = ["!discord", "hello !DISCORD there", '"!discord"', "!lurk", "!rules please", "!roll the dice now", "!missing", "no command"];
export const GUILDS = [GUILD_A, GUILD_B, GUILD_C, "39135533024175720", "3913553302417572050"];

export async function withFixedRandom<T>(fn: () => Promise<T>): Promise<T> {
	const original = Math.random;
	Math.random = () => 0.42;
	try {
		return await fn();
	} finally {
		Math.random = original;
	}
}
