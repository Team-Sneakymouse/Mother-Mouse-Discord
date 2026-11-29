import { Client, EmbedBuilder, TextChannel, ChannelType } from "discord.js";
import { hooksConfig, hooksApi, type JobData, type Claim } from "./JobHooks.js";

const jobChannelId = "1233508899630481408";

function decodeBase64Image(base64String: string, fileName: string) {
	// Remove the prefix if present
	const dataStart = base64String.indexOf("base64,") + "base64,".length;
	const base64Data = base64String.substring(dataStart);

	const response: any = {};

	// Decode the base64 string
	response.data = Buffer.from(base64Data, "base64");
	response.fileName = fileName;

	return response;
}

function worldNameFromLocation(location: string): string | undefined {
	// CraftWorld{name=world} (Bukkit/Paper)
	const craftWorldName = /CraftWorld\{[^}]*\bname=([\w-]+)/.exec(location)?.[1];
	if (craftWorldName) return craftWorldName;

	// CraftWorld{key=minecraft:overworld}
	const worldKey = /(?:^|[,{])key=([a-z0-9_.:-]+)/i.exec(location)?.[1];
	if (worldKey) {
		switch (worldKey) {
			case "minecraft:overworld":
				return "world";
			case "minecraft:the_nether":
				return "world_nether";
			case "minecraft:the_end":
				return "world_the_end";
			default:
				return worldKey.includes(":") ? worldKey.split(":")[1] : worldKey;
		}
	}

	// Legacy custom format: name=<world> ... x=...
	return /\bname=([\w-]+).*?\bx=/.exec(location)?.[1];
}

function buildMapUrl(location: string): string | undefined {
	// Supports both legacy `name=world,x=...,y=...,z=...` and Bukkit Location.toString()
	const coords = /(?:^|[,{])x=([-\d.]+)(?:,|\s)*y=([-\d.]+)(?:,|\s)*z=([-\d.]+)/.exec(location);
	if (!coords) return undefined;

	const [, x, y, z] = coords;
	const world = worldNameFromLocation(location);
	if (!world) return undefined;

	// Determine the map name based on the Y value
	const mapName = parseFloat(y) < 215 ? "surface2" : "surface";

	return `https://lords.rawb.tv/map/#?worldname=${world}&mapname=${mapName}&zoom=4&x=${Math.round(parseFloat(x))}&y=${Math.round(
		parseFloat(y),
	)}&z=${Math.round(parseFloat(z))}`;
}

/** Bound Discord waits so a hung call can't hold the hooks lease forever. */
async function bounded<T>(work: () => Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(Error("Job-board Discord deadline")), 15000);
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/**
 * Handle one claimed hooks event. The Discord message ID lives in the job row (hooks stores it on ack),
 * so there is no local state. If a send succeeds but the ack fails, the retry posts the job again; that
 * rare duplicate is accepted.
 */
export async function processJobClaim(
	item: Claim,
	channel: TextChannel,
	ack: (item: Claim, id?: string) => Promise<void>,
	botId: string,
	guard: () => void = () => {},
) {
	guard();
	if (item.job.serverPort !== 50001) throw Error("Non-live job rejected");
	const job = item.job;
	const acknowledge = async (id?: string) => {
		guard();
		await ack(item, id);
	};
	if (item.kind === "create") {
		if (job.discordMessageId) return acknowledge(job.discordMessageId);
		if (!job.posterIconBase64) throw Error("Missing job poster image");
		const icon = decodeBase64Image(job.posterIconBase64, "posterIcon.png");
		const embed = new EmbedBuilder()
			.setTitle(job.name)
			.addFields({ name: job.posterDisplayString, value: job.description })
			.setColor(0x247db9)
			.setTimestamp(job.startTime)
			.setThumbnail("attachment://posterIcon.png")
			.setAuthor({ iconURL: job.discordEmbedIcon, name: job.category })
			.setFooter({ text: job.locationDisplayString });
		const url = buildMapUrl(job.location);
		if (url) embed.setURL(url);
		guard();
		const message = await bounded(() =>
			channel.send({
				embeds: [embed],
				files: [{ attachment: icon.data, name: "posterIcon.png" }],
				allowedMentions: { parse: [] },
			}),
		);
		return acknowledge(message.id);
	}
	if (job.endTime <= 0) throw Error("Invalid end event");
	const id = job.discordMessageId;
	if (!id) return acknowledge();
	guard();
	try {
		const message = await bounded(() => channel.messages.fetch(id));
		if (message.author.id !== botId) throw Error("Job message is not owned by this bot");
		guard();
		if (job.endReason === "deleted") await bounded(() => message.delete());
		else {
			const old = message.embeds[0];
			if (!old) throw Error("Job message has no embed");
			const embed = new EmbedBuilder()
				.setTitle(old.title)
				.addFields({ name: job.posterDisplayString, value: job.description })
				.setColor(0x808080)
				.setTimestamp(job.startTime)
				.setThumbnail("attachment://posterIcon.png")
				.setAuthor({ iconURL: job.discordEmbedIcon, name: `${job.category} (Expired)` })
				.setFooter({ text: job.locationDisplayString });
			await bounded(() => message.edit({ embeds: [embed], allowedMentions: { parse: [] } }));
		}
	} catch (error) {
		if ((error as { code?: number }).code !== 10008) throw error;
	}
	await acknowledge();
}

/** Run `tick` every `interval` ms after the previous run finishes; never overlaps. */
export function startPolling(tick: () => Promise<void>, onError: (error: unknown) => void, interval = 5000): () => Promise<void> {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let running: Promise<void>;
	const run = () => {
		running = (async () => {
			try {
				await tick();
			} catch (error) {
				onError(error);
			} finally {
				if (!stopped) {
					timer = setTimeout(run, interval);
					timer.unref();
				}
			}
		})();
	};
	run();
	return async () => {
		stopped = true;
		if (timer) clearTimeout(timer);
		await running;
	};
}

export default function Lom2JobBoard(client: Client, env: NodeJS.ProcessEnv = process.env) {
	const config = hooksConfig(env); // Fail visibly rather than silently retaining PocketBase.
	const abort = new AbortController();
	const api = hooksApi(config, abort.signal);
	let stopPolling: (() => Promise<void>) | undefined;
	let stopped = false;
	const start = () => {
		if (stopPolling || stopped) return;
		stopPolling = startPolling(
			async () => {
				if (stopped) return;
				const batch = await api.claim();
				if (stopped) return;
				for (const item of batch.items) {
					const deadline = Date.now() + 90000;
					const guard = () => {
						if (stopped || Date.now() >= deadline) throw Error("Job-board stopped or event deadline exceeded");
					};
					guard();
					const channel = client.channels.cache.get(jobChannelId) ?? (await bounded(() => client.channels.fetch(jobChannelId)));
					if (!channel || channel.type !== ChannelType.GuildText) throw Error("Job-board channel is unavailable or not guild text");
					if (!client.user) throw Error("Job-board bot identity unavailable");
					await processJobClaim(item, channel as TextChannel, api.ack, client.user.id, guard);
				}
			},
			(error) => console.error("LoM2 job board delivery failed:", error),
		);
	};
	if (client.isReady()) start();
	else client.once("clientReady", start);
	const stop = async () => {
		stopped = true;
		abort.abort();
		client.off("clientReady", start);
		await stopPolling?.();
	};
	return stop;
}
