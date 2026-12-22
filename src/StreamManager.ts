import type { SQL } from "bun";
import {
	ActionRowBuilder,
	ButtonBuilder,
	ButtonStyle,
	type Client,
	type MessageActionRowComponentBuilder,
	MessageFlags,
	PermissionsBitField,
	SlashCommandBuilder,
	TextDisplayBuilder,
} from "discord.js";

export const data = [
	new SlashCommandBuilder().setName("timer").setDescription("Manage stream timer").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
];

const TIMER_ADJUSTMENTS: Record<string, number> = {
	stream_timer_add_10: 10,
	stream_timer_add_30: 30,
	stream_timer_subtract_1: -1,
	stream_timer_subtract_30: -30,
};

/** Adds minutes to msdvil's timer; null when there is none. The row lock keeps the note right when a donation arrives at the same time. */
function adjustTimer(sql: SQL, minutes: number): Promise<{ goal: Date; note: string } | null> {
	return sql.begin(async (tx) => {
		const [timer] = await tx<Array<{ id: string; goal: Date; max_goal: Date | null }>>`
			select id, goal, max_goal from stream.timers where channel = 'msdvil' order by id limit 1 for update`;
		if (!timer) return null;
		const [{ goal }] = await tx<Array<{ goal: Date }>>`select stream.adjust_timer(${timer.id}, ${minutes}::integer) as goal`;

		const wanted = new Date(timer.goal.getTime() + minutes * 60 * 1000);
		let note = "";
		if (timer.max_goal && wanted > timer.max_goal) note = " (capped to maximum allowed goal)";
		else if (goal > wanted) note = " (cannot set goal before now)";
		return { goal, note };
	});
}

export default function StreamManager(client: Client, sql: SQL | null) {
	if (!sql) {
		console.log("StreamManager: disabled until PGHOST is configured");
		return;
	}

	client.on("interactionCreate", (interaction) => {
		if (interaction.isChatInputCommand() && interaction.commandName === "timer") {
			interaction.reply({
				flags: MessageFlags.IsComponentsV2,
				components: [
					new TextDisplayBuilder().setContent("Timer adjustments"),
					new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
						new ButtonBuilder().setStyle(ButtonStyle.Success).setLabel("+ 10 mins").setCustomId("stream_timer_add_10"),
						new ButtonBuilder().setStyle(ButtonStyle.Success).setLabel("+ 30 mins").setCustomId("stream_timer_add_30"),
						new ButtonBuilder().setStyle(ButtonStyle.Danger).setLabel("- 1 min").setCustomId("stream_timer_subtract_1"),
						new ButtonBuilder().setStyle(ButtonStyle.Danger).setLabel("- 30 mins").setCustomId("stream_timer_subtract_30"),
					),
				],
			});
			return;
		}
	});

	client.on("interactionCreate", async (interaction) => {
		if (!interaction.isButton()) return;
		const adjustment = TIMER_ADJUSTMENTS[interaction.customId];
		if (adjustment === undefined) return;
		if (!interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator)) {
			interaction.reply({ content: "You don't have permission to use this button.", flags: MessageFlags.Ephemeral });
			return;
		}
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });

		let reply: string;
		try {
			const timer = await adjustTimer(sql, adjustment);
			reply = timer
				? `Timer adjusted by **${adjustment} minutes**. New goal: <t:${Math.floor(timer.goal.getTime() / 1000)}:R>${timer.note}`
				: "No timer found for this channel.";
		} catch (error) {
			console.error("StreamManager: adjusting the timer failed:", error);
			reply = "The timer could not be changed. Try again later.";
		}
		await interaction.editReply(reply);
	});
}
