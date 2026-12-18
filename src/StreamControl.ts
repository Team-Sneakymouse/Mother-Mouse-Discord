import { createHash } from "node:crypto";

/**
 * Client for the psql-hooks stream Control API v1, for the donation bar posting and the /timer buttons.
 *
 * Off unless STREAM_CONTROL_URL is set. Then all of these are required:
 * - STREAM_CONTROL_BAR_CHANNEL: the stream channel whose bar is posted to Discord. Nothing here may guess which
 *   channel the old PocketBase bar record stood for.
 * - STREAM_CONTROL_BAR_TOKEN: a credential scoped to bars:read on that channel.
 * - STREAM_CONTROL_TIMER_TOKEN: a different credential scoped to timers:read and timers:write on the timer's channel,
 *   so neither token can do what the other is for.
 * STREAM_CONTROL_TIMER_ID pins the timer when its channel has more than one.
 *
 * Tokens go in the Authorization header only, over HTTPS (plain HTTP only to a loopback address).
 * Redirects are refused, every request has a time limit and every answer a size limit.
 */

export const STREAM_CONTROL_ENV = [
	"STREAM_CONTROL_URL",
	"STREAM_CONTROL_BAR_TOKEN",
	"STREAM_CONTROL_TIMER_TOKEN",
	"STREAM_CONTROL_BAR_CHANNEL",
	"STREAM_CONTROL_TIMER_ID",
] as const;

/** A donation bar as the Control API shows it. Amounts are whole cents; the version only goes up. */
export type StreamBar = { channel: string; enabled: boolean; text: string; amount: number; goal: number; version: number };

/** A timer as the Control API shows it. */
export type StreamTimer = {
	timerId: string;
	channel: string;
	display: "hidden" | "left" | "right";
	behavior: "stop" | "negative" | "positive";
	goalAt: string;
	maxGoalAt: string | null;
	version: number;
};

export type StreamControlConfig = {
	baseUrl: URL;
	/** Reads the bar: bars:read on barChannel. */
	barToken: string;
	/** Reads and moves the timer: timers:read and timers:write on the timer's channel. */
	timerToken: string;
	barChannel: string;
	timerId: string | null;
};

export type StreamControlLimits = {
	/** Time for a request, or for an event stream's headers. */
	requestTimeoutMs: number;
	/** An event stream with no byte for this long is dropped. The server sends a comment every 15 seconds. */
	idleTimeoutMs: number;
	/** Largest JSON answer, and largest single event of a stream. */
	maxBodyBytes: number;
	/** Attempts for one timer command, all under the same command id. */
	commandAttempts: number;
	/** Wait before the second attempt; doubled after. */
	retryBaseMs: number;
	/** Longest wait between event stream connections. */
	maxReconnectMs: number;
	/** Wait after an answer that will not change by itself (401, 403, 404, 422). */
	refusedReconnectMs: number;
};

export const DEFAULT_LIMITS: StreamControlLimits = {
	requestTimeoutMs: 10_000,
	idleTimeoutMs: 45_000,
	maxBodyBytes: 65_536,
	commandAttempts: 3,
	retryBaseMs: 500,
	maxReconnectMs: 60_000,
	refusedReconnectMs: 300_000,
};

const CHANNEL = /^[a-z0-9_]{1,25}$/;
const TIMER_ID = /^[1-9][0-9]{0,17}$/;
const TOKEN = /^[\x21-\x7E]{32,}$/;

function isLoopback(hostname: string): boolean {
	return hostname === "localhost" || hostname === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/** The configuration in `env`, null when the Control API is not opted into. Throws on a partial or unsafe one. */
export function streamControlConfigFrom(env: Record<string, string | undefined>): StreamControlConfig | null {
	const value = (name: (typeof STREAM_CONTROL_ENV)[number]) => {
		const raw = env[name]?.trim();
		return raw ? raw : undefined;
	};
	const url = value("STREAM_CONTROL_URL");
	if (!url) {
		const stray = STREAM_CONTROL_ENV.filter((name) => value(name) !== undefined);
		if (stray.length > 0) throw new Error(`Stream control: ${stray.join(", ")} set without STREAM_CONTROL_URL`);
		return null;
	}

	let baseUrl: URL;
	try {
		baseUrl = new URL(url);
	} catch {
		throw new Error("Stream control: STREAM_CONTROL_URL is not a URL");
	}
	if (baseUrl.protocol !== "https:" && !(baseUrl.protocol === "http:" && isLoopback(baseUrl.hostname)))
		throw new Error("Stream control: STREAM_CONTROL_URL must use https (http only on a loopback address)");
	if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash)
		throw new Error("Stream control: STREAM_CONTROL_URL must not carry credentials, a query or a fragment");
	if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";

	const barToken = value("STREAM_CONTROL_BAR_TOKEN");
	if (!barToken || !TOKEN.test(barToken)) throw new Error("Stream control: STREAM_CONTROL_BAR_TOKEN must be set, at least 32 printable characters");
	const timerToken = value("STREAM_CONTROL_TIMER_TOKEN");
	if (!timerToken || !TOKEN.test(timerToken)) throw new Error("Stream control: STREAM_CONTROL_TIMER_TOKEN must be set, at least 32 printable characters");
	if (barToken === timerToken) throw new Error("Stream control: STREAM_CONTROL_BAR_TOKEN and STREAM_CONTROL_TIMER_TOKEN must be separate credentials");

	const barChannel = value("STREAM_CONTROL_BAR_CHANNEL");
	if (!barChannel || !CHANNEL.test(barChannel))
		throw new Error("Stream control: STREAM_CONTROL_BAR_CHANNEL must name the stream channel whose bar is posted (lowercase)");

	const timerId = value("STREAM_CONTROL_TIMER_ID") ?? null;
	if (timerId !== null && !TIMER_ID.test(timerId)) throw new Error("Stream control: STREAM_CONTROL_TIMER_ID must be a timer id");

	return { baseUrl, barToken, timerToken, barChannel, timerId };
}

/** A command id that is the same every time it is worked out for the same Discord interaction. */
export function commandIdFor(purpose: string, interactionId: string): string {
	const hex = createHash("sha256").update(`mother-mouse-discord:${purpose}:${interactionId}`, "utf8").digest("hex");
	// Shaped as a version 8 UUID, the version for ids made by the application's own rule.
	const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// --------------------------------------------------------------------------------------- answers

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const isWhole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);

export function parseBar(value: unknown): StreamBar | null {
	if (!isObject(value)) return null;
	const { channel, enabled, text, amount, goal, version } = value;
	if (typeof channel !== "string" || typeof enabled !== "boolean" || typeof text !== "string") return null;
	if (!isWhole(amount) || !isWhole(goal) || !isWhole(version) || version < 1) return null;
	return { channel, enabled, text, amount, goal, version };
}

export function parseTimer(value: unknown): StreamTimer | null {
	if (!isObject(value)) return null;
	const { timerId, channel, display, behavior, goalAt, maxGoalAt, version } = value;
	if (typeof timerId !== "string" || !TIMER_ID.test(timerId) || typeof channel !== "string") return null;
	if (display !== "hidden" && display !== "left" && display !== "right") return null;
	if (behavior !== "stop" && behavior !== "negative" && behavior !== "positive") return null;
	if (typeof goalAt !== "string" || Number.isNaN(Date.parse(goalAt))) return null;
	if (maxGoalAt !== null && (typeof maxGoalAt !== "string" || Number.isNaN(Date.parse(maxGoalAt)))) return null;
	if (!isWhole(version) || version < 1) return null;
	return { timerId, channel, display, behavior, goalAt, maxGoalAt, version };
}

/** An answer that is wrong in a way another try will not fix. */
class ProtocolError extends Error {}
/** A 502, 503 or 504: the answer may have been lost on the way, so another try under the same id is worth it. */
class UnavailableError extends Error {}
const RETRYABLE = new Set([502, 503, 504]);

/** Reads at most `limit` bytes of a body; more is an error. */
async function readLimited(response: Response, limit: number): Promise<string> {
	if (!response.body) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > limit) throw new ProtocolError(`answer larger than ${limit} bytes`);
			chunks.push(value);
		}
	} finally {
		reader.cancel().catch(() => {});
	}
	return new TextDecoder().decode(Buffer.concat(chunks));
}

function retryAfterMs(response: Response, fallback: number, cap: number): number {
	const header = response.headers.get("Retry-After");
	const seconds = header && /^\d{1,6}$/.test(header) ? Number(header) * 1000 : fallback;
	return Math.min(seconds, cap);
}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal?.aborted) return resolve();
		const timer = setTimeout(done, ms);
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		signal?.addEventListener("abort", done, { once: true });
	});

// ---------------------------------------------------------------------------------------- client

export type TimerAdjustment =
	| { kind: "adjusted"; before: StreamTimer; after: StreamTimer }
	| { kind: "no_timer" }
	| { kind: "ambiguous"; timerIds: string[] }
	| { kind: "failed"; detail: string };

export type BarFollowOptions = {
	/** Called with each newer state of the bar, in version order. A snapshot or event no newer than the last is not passed on. */
	onBar: (bar: StreamBar) => void;
	log?: (message: string) => void;
};

export type StreamControlClient = {
	readonly config: StreamControlConfig;
	/** Aborted by `close`. */
	readonly signal: AbortSignal;
	readTimers(): Promise<StreamTimer[]>;
	/** Moves the configured timer's goal by `seconds`. Retries reuse `commandId`. */
	adjustTimer(timerChannel: string, seconds: number, commandId: string): Promise<TimerAdjustment>;
	/** Follows the configured bar until `close` is called. */
	followBar(options: BarFollowOptions): void;
	/** Stops following and abandons requests in flight. */
	close(): void;
};

type JsonAnswer = { status: number; body: unknown; response: Response };

export function createStreamControlClient(
	config: StreamControlConfig,
	options: { limits?: Partial<StreamControlLimits>; fetch?: typeof fetch; random?: () => number } = {},
): StreamControlClient {
	const limits = { ...DEFAULT_LIMITS, ...options.limits };
	const doFetch = options.fetch ?? fetch;
	const random = options.random ?? Math.random;
	const closing = new AbortController();

	const urlOf = (path: string) => new URL(path, config.baseUrl);

	async function json(method: "GET" | "PUT", path: string, token: string, body?: unknown): Promise<JsonAnswer> {
		const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(limits.requestTimeoutMs)]);
		const response = await doFetch(urlOf(path), {
			method,
			redirect: "manual",
			signal,
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/json",
				...(body !== undefined && { "Content-Type": "application/json" }),
			},
			...(body !== undefined && { body: JSON.stringify(body) }),
		});
		if (response.status >= 300 && response.status < 400) {
			response.body?.cancel().catch(() => {});
			throw new ProtocolError(`redirect refused (${response.status})`);
		}
		const text = await readLimited(response, limits.maxBodyBytes);
		let parsed: unknown = null;
		if (text.length > 0) {
			try {
				parsed = JSON.parse(text);
			} catch {
				if (response.ok) throw new ProtocolError("answer is not JSON");
			}
		}
		return { status: response.status, body: parsed, response };
	}

	async function readTimers(): Promise<StreamTimer[]> {
		const answer = await json("GET", "timers", config.timerToken);
		if (RETRYABLE.has(answer.status)) throw new UnavailableError(`service unavailable (${answer.status})`);
		if (answer.status !== 200) throw new ProtocolError(`timers answered ${answer.status}`);
		const list = isObject(answer.body) && Array.isArray(answer.body.timers) ? answer.body.timers : null;
		if (!list) throw new ProtocolError("timers answer has no timer list");
		const timers = list.map(parseTimer);
		if (timers.some((timer) => timer === null)) throw new ProtocolError("timers answer has a malformed timer");
		return timers as StreamTimer[];
	}

	async function adjustTimer(timerChannel: string, seconds: number, commandId: string): Promise<TimerAdjustment> {
		let lastFailure = "no attempt made";
		let before: StreamTimer | null = null;
		for (let attempt = 1; attempt <= limits.commandAttempts; attempt++) {
			if (closing.signal.aborted) return { kind: "failed", detail: "shutting down" };
			let wait = limits.retryBaseMs * 2 ** (attempt - 1);
			try {
				if (!before) {
					const timers = (await readTimers()).filter((timer) => timer.channel === timerChannel);
					if (config.timerId !== null) {
						before = timers.find((timer) => timer.timerId === config.timerId) ?? null;
						if (!before) return { kind: "no_timer" };
					} else {
						if (timers.length === 0) return { kind: "no_timer" };
						if (timers.length > 1) return { kind: "ambiguous", timerIds: timers.map((timer) => timer.timerId) };
						before = timers[0]!;
					}
				}

				const answer = await json("PUT", `timers/${before.timerId}/commands/${commandId}`, config.timerToken, { type: "add_seconds", seconds });
				if (answer.status === 200) {
					const after = isObject(answer.body) && answer.body.status === "applied" ? parseTimer(answer.body.timer) : null;
					if (!after) return { kind: "failed", detail: "the answer did not show the timer" };
					if (after.timerId !== before.timerId || after.channel !== timerChannel)
						return { kind: "failed", detail: `the answer showed timer ${after.timerId} of ${after.channel}, not ${before.timerId} of ${timerChannel}` };
					return { kind: "adjusted", before, after };
				}
				if (answer.status === 404) return { kind: "no_timer" };
				if (RETRYABLE.has(answer.status)) {
					// A gateway's 502 or 504 may hide an applied command; the same id makes another try safe.
					lastFailure = `service unavailable (${answer.status})`;
					wait = retryAfterMs(answer.response, wait, 5_000);
				} else {
					const reason = isObject(answer.body) ? (answer.body.reason ?? answer.body.detail ?? answer.body.error) : undefined;
					return { kind: "failed", detail: `answered ${answer.status}${typeof reason === "string" ? ` (${reason})` : ""}` };
				}
			} catch (error) {
				if (error instanceof ProtocolError) return { kind: "failed", detail: error.message };
				// A network failure or a time-out: the command may or may not have been applied, so it is sent again under its id.
				lastFailure = error instanceof Error ? error.message : String(error);
			}
			if (attempt < limits.commandAttempts) await sleep(wait, closing.signal);
		}
		return { kind: "failed", detail: lastFailure };
	}

	function followBar({ onBar, log = console.error }: BarFollowOptions): void {
		let lastVersion: number | null = null;

		/** One connection: resolves with how long to wait before the next. */
		async function connectOnce(): Promise<{ waitMs: number; healthy: boolean }> {
			const connection = new AbortController();
			const signal = AbortSignal.any([closing.signal, connection.signal]);
			const headersTimeout = setTimeout(() => connection.abort(), limits.requestTimeoutMs);
			let response: Response;
			try {
				response = await doFetch(urlOf("bars/events"), {
					method: "GET",
					redirect: "manual",
					signal,
					headers: { Authorization: `Bearer ${config.barToken}`, Accept: "text/event-stream", "Cache-Control": "no-cache" },
				});
			} finally {
				clearTimeout(headersTimeout);
			}

			if (response.status !== 200) {
				response.body?.cancel().catch(() => {});
				if (response.status >= 300 && response.status < 400) {
					log(`Stream control: bar events redirected (${response.status}); redirects are refused`);
					return { waitMs: limits.refusedReconnectMs, healthy: false };
				}
				if (response.status >= 500) {
					return { waitMs: retryAfterMs(response, 0, limits.maxReconnectMs), healthy: false };
				}
				log(`Stream control: bar events answered ${response.status}; check the token's scope and the URL`);
				return { waitMs: limits.refusedReconnectMs, healthy: false };
			}
			if (!(response.headers.get("Content-Type") ?? "").startsWith("text/event-stream")) {
				response.body?.cancel().catch(() => {});
				log("Stream control: bar events did not answer with an event stream");
				return { waitMs: limits.refusedReconnectMs, healthy: false };
			}

			let healthy = false;
			let idle: ReturnType<typeof setTimeout> | undefined;
			const resetIdle = () => {
				clearTimeout(idle);
				idle = setTimeout(() => connection.abort(), limits.idleTimeoutMs);
			};
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			let event = "";
			let data: string[] = [];
			let dataBytes = 0;

			const dispatch = () => {
				const name = event || "message";
				const payload = data.join("\n");
				event = "";
				data = [];
				dataBytes = 0;
				if (name !== "snapshot" && name !== "bar") return;
				let parsed: unknown;
				try {
					parsed = JSON.parse(payload);
				} catch {
					throw new ProtocolError(`${name} event is not JSON`);
				}
				if (name === "snapshot") {
					const bars = isObject(parsed) && Array.isArray(parsed.bars) ? parsed.bars.map(parseBar) : null;
					if (!bars || bars.some((bar) => bar === null)) throw new ProtocolError("snapshot is malformed");
					healthy = true;
					const bar = (bars as StreamBar[]).find((candidate) => candidate.channel === config.barChannel);
					if (!bar) {
						log(`Stream control: no bar for channel ${config.barChannel} is visible to this token`);
						return;
					}
					// Versions only go up, so a snapshot no newer than what was shown is old news. A store restored to an
					// older version is not followed back silently: that takes restarting the bot along with the restore.
					if (lastVersion !== null && bar.version < lastVersion)
						log(`Stream control: ignoring bar ${bar.channel} at version ${bar.version}, older than the version ${lastVersion} already shown`);
					if (lastVersion !== null && bar.version <= lastVersion) return;
					lastVersion = bar.version;
					onBar(bar);
					return;
				}
				const bar = isObject(parsed) ? parseBar(parsed.bar) : null;
				if (!bar) throw new ProtocolError("bar event is malformed");
				if (bar.channel !== config.barChannel) return;
				if (lastVersion !== null && bar.version <= lastVersion) return; // stale or repeated
				lastVersion = bar.version;
				onBar(bar);
			};

			const line = (text: string) => {
				if (text === "") return dispatch();
				if (text.startsWith(":")) return;
				const colon = text.indexOf(":");
				const field = colon < 0 ? text : text.slice(0, colon);
				let value = colon < 0 ? "" : text.slice(colon + 1);
				if (value.startsWith(" ")) value = value.slice(1);
				if (field === "event") event = value;
				else if (field === "data") {
					dataBytes += value.length + 1;
					if (dataBytes > limits.maxBodyBytes) throw new ProtocolError("event larger than the limit");
					data.push(value);
				}
			};

			try {
				resetIdle();
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					resetIdle();
					buffer += decoder.decode(value, { stream: true });
					for (;;) {
						const match = /\r\n|\r|\n/.exec(buffer);
						if (!match) break;
						// A lone \r at the end may be the first half of \r\n.
						if (match[0] === "\r" && match.index === buffer.length - 1) break;
						line(buffer.slice(0, match.index));
						buffer = buffer.slice(match.index + match[0].length);
					}
					if (buffer.length > limits.maxBodyBytes) throw new ProtocolError("line longer than the limit");
				}
				// The server ends a stream after a while; the next connection starts with a snapshot.
				return { waitMs: 0, healthy };
			} catch (error) {
				if (error instanceof ProtocolError) healthy = false;
				if (!closing.signal.aborted) {
					const reason = connection.signal.aborted ? "no data in time" : error instanceof Error ? error.message : String(error);
					log(`Stream control: bar events dropped: ${reason}`);
				}
				return { waitMs: 0, healthy };
			} finally {
				clearTimeout(idle);
				connection.abort();
				reader.cancel().catch(() => {});
			}
		}

		void (async () => {
			let failures = 0;
			while (!closing.signal.aborted) {
				let waitMs: number;
				try {
					const result = await connectOnce();
					failures = result.healthy ? 0 : failures + 1;
					waitMs = result.waitMs;
				} catch (error) {
					failures++;
					waitMs = 0;
					if (!closing.signal.aborted) log(`Stream control: bar events unreachable: ${error instanceof Error ? error.message : String(error)}`);
				}
				if (closing.signal.aborted) break;
				// Back off after failures, with jitter so several followers do not reconnect together.
				const backoff = failures === 0 ? limits.retryBaseMs : Math.min(limits.maxReconnectMs, limits.retryBaseMs * 2 ** Math.min(failures, 16));
				const delay = Math.max(waitMs, backoff * (0.5 + random() / 2));
				await sleep(delay, closing.signal);
			}
		})();
	}

	return {
		config,
		signal: closing.signal,
		readTimers,
		adjustTimer,
		followBar,
		close: () => closing.abort(),
	};
}

/** The client for `env`, or undefined when the Control API is not opted into. */
export function streamControlFromEnv(env: Record<string, string | undefined>): StreamControlClient | undefined {
	const config = streamControlConfigFrom(env);
	return config ? createStreamControlClient(config) : undefined;
}
