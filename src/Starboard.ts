import type { Client, Emoji, TextChannel } from "discord.js";

const guildId = "391355330241757205";
const channelId = "1102684399948009522";
const validEmojis = ["🌟", "⭐", "GOLDSTAR:1102685154272628736", "a:aGOLDSTAR:441915851411816448"];

function isStar(emoji: Emoji) {
	return validEmojis.includes(emoji.name ?? "") || validEmojis.includes(emoji.identifier);
}

export default function Starboard(client: Client) {
	client.on("messageReactionAdd", async (reaction) => {
		if (reaction.message.guildId !== guildId) return;
		if (!isStar(reaction.emoji)) return;

		let count = 0;
		const message = await reaction.message.fetch();
		for (const r of message.reactions.cache.values()) {
			if (!isStar(r.emoji)) continue;
			if (r.users.cache.has(reaction.client.user.id)) return; // Already starred this message
			count += r.count;
		}
		if (count < 5) return; // Not enough stars
		await message.react("1102685154272628736");

		await message.forward(client.channels.cache.get(channelId) as TextChannel);
	});
}
