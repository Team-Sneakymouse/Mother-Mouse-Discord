import { SQL } from "bun";

import type { TextCommandLookup } from "../TextCommands.js";

/**
 * Text commands from PostgreSQL instead of PocketBase. Off unless TEXT_COMMANDS_DATABASE_URL is set.
 *
 * The URL's role should hold only SELECT on chat_commands.discord_lookup: the Discord rows of the shared commands,
 * nothing else. It is its own connection, not the bot's PG* one, so the commands reader has no other rights.
 * A command answers a server only when that exact server is one of its Discord targets.
 */
export const TEXT_COMMANDS_DATABASE_URL = "TEXT_COMMANDS_DATABASE_URL";

export type PostgresTextCommands = { lookup: TextCommandLookup; close(): Promise<void> };

export function postgresTextCommands(sql: SQL, timeoutMs = 5_000): PostgresTextCommands {
	return {
		async lookup(guildId, command) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`text commands: no answer from PostgreSQL in ${timeoutMs} ms`)), timeoutMs);
			});
			try {
				const query = sql<{ response: string }[]>`SELECT response FROM chat_commands.discord_lookup WHERE guild_id = ${guildId} AND command = ${command}`;
				const rows = await Promise.race([query, timeout]);
				// The view's key is (guild_id, command), so there is at most one.
				if (rows.length > 1) throw new Error(`text commands: ${rows.length} rows for ${guildId} ${command}`);
				return rows[0] ? { response: rows[0].response } : null;
			} finally {
				clearTimeout(timer);
			}
		},
		close: () => sql.close(),
	};
}

/** The PostgreSQL text commands for `env`, or undefined when they are not opted into. */
export function postgresTextCommandsFromEnv(env: Record<string, string | undefined>): PostgresTextCommands | undefined {
	const url = env[TEXT_COMMANDS_DATABASE_URL]?.trim();
	if (!url) return undefined;
	return postgresTextCommands(new SQL({ url, max: 2, idleTimeout: 30, connectionTimeout: 5 }));
}
