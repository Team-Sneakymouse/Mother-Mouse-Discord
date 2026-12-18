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
import type PocketBase from "pocketbase";
import type { RecordModel } from "pocketbase";
import { commandIdFor, type StreamControlClient, type TimerAdjustment } from "./StreamControl.js";

export const data = [
	new SlashCommandBuilder().setName("timer").setDescription("Manage stream timer").setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator),
];

type TimerModel = {
	channel: string;
	types: string[];
	display: "hidden" | "left" | "right";
	behavior: "stop" | "negative" | "positive";
	goal: string; // ISO date string
	maxGoal: string; // ISO date string
} & RecordModel;

const TIMER_ADJUSTMENTS: Record<string, number> = {
	stream_timer_add_10: 10,
	stream_timer_add_30: 30,
	stream_timer_subtract_1: -1,
	stream_timer_subtract_30: -30,
};

/** The stream channel whose timer the buttons move. */
const TIMER_CHANNEL = "msdvil";

/** The reply to a button, worked out as the PocketBase path does: the note says why the goal is not before + adjustment. */
export function timerReply(adjustment: number, result: TimerAdjustment, now: Date): string {
	switch (result.kind) {
		case "no_timer":
			return "No timer found for this channel.";
		case "ambiguous":
			return "This channel has several timers; the bot needs to be told which one these buttons move.";
		case "failed":
			return "The timer could not be adjusted. Try again.";
		case "adjusted": {
			const wanted = new Date(Date.parse(result.before.goalAt) + adjustment * 60 * 1000);
			const newGoal = new Date(result.after.goalAt);
			let note = "";
			if (result.before.maxGoalAt !== null && wanted > new Date(result.before.maxGoalAt)) note = " (capped to maximum allowed goal)";
			else if (wanted < now) note = " (cannot set goal before now)";
			return `Timer adjusted by **${adjustment} minutes**. New goal: <t:${Math.floor(newGoal.getTime() / 1000)}:R>${note}`;
		}
	}
}

export default function StreamManager(client: Client, db: PocketBase, streamControl?: StreamControlClient) {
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
		const defer = interaction.deferReply({ flags: MessageFlags.Ephemeral });

		if (streamControl) {
			// The id comes from the click, so every try of this click is one command to the server.
			const commandId = commandIdFor("timer", interaction.id);
			const result = await streamControl.adjustTimer(TIMER_CHANNEL, adjustment * 60, commandId);
			if (result.kind === "failed") console.error(`StreamManager: timer command ${commandId} failed: ${result.detail}`);
			if (result.kind === "ambiguous") console.error(`StreamManager: ${TIMER_CHANNEL} has timers ${result.timerIds.join(", ")}; set STREAM_CONTROL_TIMER_ID`);
			await defer;
			await interaction.editReply(timerReply(adjustment, result, new Date()));
			return;
		}

		const timer = await db
			.collection("overlay_timers")
			.getFirstListItem<TimerModel>(`channel="msdvil"`)
			.catch(() => null);
		if (!timer) {
			interaction.editReply("No timer found for this channel.");
			return;
		}

		const now = new Date();

		// parse stored ISO strings into Date objects
		const currentGoal = new Date(timer.goal);
		const maxGoal = new Date(timer.maxGoal);

		let newGoal = new Date(currentGoal.getTime() + adjustment * 60 * 1000);

		let note = "";
		if (newGoal > maxGoal) {
			newGoal = maxGoal;
			note = " (capped to maximum allowed goal)";
		} else if (newGoal < now) {
			newGoal = now;
			note = " (cannot set goal before now)";
		}

		await db.collection("overlay_timers").update(timer.id, { goal: newGoal.toISOString() });

		await defer;
		await interaction.editReply(`Timer adjusted by **${adjustment} minutes**. New goal: <t:${Math.floor(newGoal.getTime() / 1000)}:R>${note}`);
	});
}
