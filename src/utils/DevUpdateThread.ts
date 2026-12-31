import type { Client } from "discord.js";

export const DEV_UPDATE_THREAD = "1561330944395313255";

/** The dev update thread, reopened if Discord archived it: messages in an archived thread cannot be edited. */
export async function devUpdateThread(client: Client, threadId = DEV_UPDATE_THREAD) {
	const thread = await client.channels.fetch(threadId);
	if (!thread?.isThread() || !thread.isSendable()) throw new Error("Dev update thread is unavailable");
	if (thread.archived) await thread.setArchived(false);
	return thread;
}
