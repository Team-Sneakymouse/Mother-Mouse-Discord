import { AttachmentBuilder, type Client, type Message } from "discord.js";
import EventSource from "eventsource";
import type PocketBase from "pocketbase";

import type { StreamBar, StreamControlClient } from "./StreamControl.js";
import { type DonationBarRecord, renderDonationBarWebp } from "./utils/DonationBarRenderer.js";

(global as any).EventSource = EventSource;

const donationBarRecordId = "0nnibthhphxr46q";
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

/** The bar the renderer draws, from the Control API's bar. The renderer reads text, amount and goal. */
export function donationBarRecordOf(bar: StreamBar): DonationBarRecord {
	return {
		id: `stream:${bar.channel}`,
		collectionId: "",
		collectionName: "donationbars",
		amount: bar.amount,
		goal: bar.goal,
		text: bar.text,
		enabled: bar.enabled,
		channel: bar.channel,
		lastDonation: "",
		types: [],
	};
}

export default function DonationBarPosting(client: Client, pocketbase: PocketBase, streamControl?: StreamControlClient) {
	const readyPromise = client.isReady() ? Promise.resolve() : new Promise<void>((resolve) => client.once("clientReady", () => resolve()));
	let syncQueue = Promise.resolve();

	if (streamControl) {
		// A version's nonce makes Discord answer a repeated send of it with the message it already made.
		const poster = latestWins<StreamBar>((bar) => syncDonationBar(donationBarRecordOf(bar), `bar:${bar.version}`), {
			signal: streamControl.signal,
			log: (message) => console.error(`DonationBarPosting: ${message}`),
		});
		client.once("clientReady", () => {
			streamControl.followBar({
				onBar: (bar) => {
					console.log(`Donation bar update: ${bar.channel} (version ${bar.version})`);
					poster.offer(bar);
				},
			});
		});
		return;
	}

	client.once("clientReady", () => {
		syncQueue = syncQueue
			.catch((error) => console.error("DonationBarPosting queue error:", error))
			.then(() => syncDonationBar())
			.catch((error) => console.error("DonationBarPosting sync error:", error));

		pocketbase.collection("donationbars").subscribe<DonationBarRecord>(donationBarRecordId, (event) => {
			console.log(`Donation bar update: ${event.record.id} (${event.action})`);
			if (event.action !== "update") return;

			syncQueue = syncQueue
				.catch((error) => console.error("DonationBarPosting queue error:", error))
				.then(() => syncDonationBar(event.record))
				.catch((error) => console.error("DonationBarPosting sync error:", error));
		});
	});

	async function syncDonationBar(record?: DonationBarRecord, nonce?: string) {
		await readyPromise;

		const donationBar = record ?? (await pocketbase.collection("donationbars").getOne<DonationBarRecord>(donationBarRecordId));
		// if (!donationBar.enabled) return;

		const channel = client.channels.cache.get(donationBarChannelId) ?? (await client.channels.fetch(donationBarChannelId));
		if (!channel || channel.isDMBased() || !channel.isTextBased()) {
			console.error(`Channel ${donationBarChannelId} is not a text channel`);
			return;
		}

		const image = await renderDonationBarWebp(donationBar);
		await postDonationBarImage(channel, client.user?.id, image, nonce);
	}
}

type ImageChannel = {
	messages: { fetch(options: { limit: number }): Promise<{ values(): Iterable<Message> }> };
	send(options: { files: AttachmentBuilder[]; nonce?: string; enforceNonce?: boolean }): Promise<unknown>;
};

/**
 * Edits the bot's newest image-only message among the channel's last 20, or posts one. The messages are read on
 * every call, so a try after a send whose answer was lost edits the message that send made instead of posting another.
 */
export async function postDonationBarImage(channel: ImageChannel, botUserId: string | undefined, image: Buffer, nonce?: string): Promise<void> {
	const messages = await channel.messages.fetch({ limit: 20 });
	const existingMessage = [...messages.values()]
		.sort((a, b) => b.createdTimestamp - a.createdTimestamp)
		.find((message) => isImageOnlyMessage(message, botUserId));

	const file = new AttachmentBuilder(image, {
		name: donationBarAttachmentName,
	});

	if (existingMessage) {
		await existingMessage.edit({
			content: "",
			attachments: [],
			files: [file],
		});
		return;
	}

	await channel.send({
		files: [file],
		...(nonce !== undefined && { nonce, enforceNonce: true }),
	});
}

/**
 * Posts what it is offered, one at a time, newest first: an offer while a post runs or waits to be tried again
 * replaces the one waiting. A failed post is tried again after 1 s, 2 s, 4 s … at most a minute apart, until it
 * works, something newer replaces it, or `signal` is aborted.
 */
export function latestWins<T>(
	post: (item: T) => Promise<void>,
	options: { signal: AbortSignal; log: (message: string) => void; retryBaseMs?: number; retryMaxMs?: number },
): { offer(item: T): void } {
	const { signal, log, retryBaseMs = 1000, retryMaxMs = 60_000 } = options;
	let pending: { item: T } | null = null;
	let running = false;

	const pause = (ms: number) =>
		new Promise<void>((resolve) => {
			const done = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			signal.addEventListener("abort", done, { once: true });
		});

	async function run() {
		running = true;
		let failures = 0;
		try {
			while (pending && !signal.aborted) {
				const { item } = pending;
				pending = null;
				try {
					await post(item);
					failures = 0;
				} catch (error) {
					failures++;
					const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** (failures - 1));
					log(`post failed, trying again in ${delay} ms: ${error instanceof Error ? error.message : String(error)}`);
					pending ??= { item };
					await pause(delay);
				}
			}
		} finally {
			running = false;
		}
	}

	return {
		offer(item) {
			if (signal.aborted) return;
			pending = { item };
			if (!running) void run();
		},
	};
}
