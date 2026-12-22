import type { SQL } from "bun";
import { AttachmentBuilder, type Client, type Message } from "discord.js";

import { type DonationBarRecord, renderDonationBarWebp } from "./utils/DonationBarRenderer.js";

const donationBarChannel = "msdvil";
const donationBarChannelId = "806994887773519913";
const donationBarAttachmentName = "donation-bar.webp";

function normalizeContent(content: string): string {
	return content.replace(/\u00A0/g, "").trim();
}

function isImageOnlyMessage(message: Message, botUserId?: string): boolean {
	if (message.author.id !== botUserId) return false;
	if (normalizeContent(message.content).length > 0) return false;
	if (message.embeds.length > 0) return false;
	if (message.attachments.size !== 1) return false;

	const attachment = message.attachments.first();
	if (!attachment) return false;

	const contentType = attachment.contentType ?? "";
	const looksLikeImage = contentType.startsWith("image/") || /\.(png|webp|gif|jpe?g)$/i.test(attachment.name ?? "");

	return looksLikeImage;
}

/** Any login can notify, so the payload can be anything. */
function isForDonationBar(payload: string): boolean {
	try {
		return JSON.parse(payload)?.channel === donationBarChannel;
	} catch {
		return false;
	}
}

export default function DonationBarPosting(client: Client, sql: SQL | null) {
	if (!sql) {
		console.log("DonationBarPosting: disabled until PGHOST is configured");
		return;
	}

	let syncQueue = Promise.resolve();
	let syncQueued = false;
	let postedUpdate: string | undefined;

	const queueSync = () => {
		if (syncQueued) return;
		syncQueued = true;
		syncQueue = syncQueue
			.then(() => {
				syncQueued = false;
				return syncDonationBar(sql);
			})
			.catch((error) => console.error("DonationBarPosting sync error:", error));
	};

	client.once("clientReady", async () => {
		// Bun reconnects on its own only once the first listen() has succeeded.
		while (true) {
			try {
				await sql.listen("stream", (payload) => isForDonationBar(payload) && queueSync(), queueSync);
				return;
			} catch (error) {
				console.error("DonationBarPosting listen error, retrying:", error);
				await Bun.sleep(5000);
			}
		}
	});

	async function syncDonationBar(sql: SQL) {
		const [donationBar] = await sql<Array<DonationBarRecord & { updated: string }>>`
			select text, amount, goal, updated::text as updated from stream.bars where channel = ${donationBarChannel}`;
		if (!donationBar) {
			console.error(`DonationBarPosting: no donation bar for channel ${donationBarChannel}`);
			return;
		}
		// Timers and polls send the same notification.
		if (donationBar.updated === postedUpdate) return;

		const channel = client.channels.cache.get(donationBarChannelId) ?? (await client.channels.fetch(donationBarChannelId));
		if (!channel || channel.isDMBased() || !channel.isTextBased()) {
			console.error(`Channel ${donationBarChannelId} is not a text channel`);
			return;
		}

		const messages = await channel.messages.fetch({ limit: 20 });
		const existingMessage = [...messages.values()]
			.sort((a, b) => b.createdTimestamp - a.createdTimestamp)
			.find((message) => isImageOnlyMessage(message, client.user?.id));

		const image = await renderDonationBarWebp(donationBar);
		const file = new AttachmentBuilder(image, {
			name: donationBarAttachmentName,
		});

		if (existingMessage) {
			await existingMessage.edit({
				content: "",
				attachments: [],
				files: [file],
			});
		} else {
			await channel.send({
				files: [file],
			});
		}
		postedUpdate = donationBar.updated;
	}
}
