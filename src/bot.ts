import express from "express";
import PocketBase from "pocketbase";
import { Client, GatewayIntentBits, Partials } from "discord.js";
// @ts-ignore: no types for gitbeaker/node
import { Gitlab } from "@gitbeaker/node";
import RssParser from "rss-parser";
import YouTubeDL from "./utils/youtube-dl.js";

const gitlab = new Gitlab({
	token: process.env["GITLAB_TOKEN"],
});

const ytdl = new YouTubeDL();

const rss = new RssParser();

const server = express();

if (!process.env["POCKETBASE_HOST"] || !process.env["POCKETBASE_USERNAME"] || !process.env["POCKETBASE_PASSWORD"])
	throw new Error("Missing PocketBase credentials");
const pocketbase = new PocketBase(process.env["POCKETBASE_HOST"]);
pocketbase.collection("_superusers").authWithPassword(process.env["POCKETBASE_USERNAME"], process.env["POCKETBASE_PASSWORD"]);
pocketbase.autoCancellation(false);

const client = new Client({
	intents: [
		GatewayIntentBits.DirectMessages,
		GatewayIntentBits.Guilds,
		GatewayIntentBits.GuildPresences,
		GatewayIntentBits.GuildMembers,
		GatewayIntentBits.GuildMessages,
		GatewayIntentBits.GuildMessageReactions,
		GatewayIntentBits.GuildVoiceStates,
		GatewayIntentBits.MessageContent,
	],
	partials: [Partials.Channel, Partials.Message, Partials.Reaction],
});

// discord.js reports a rejected listener as an "error" event; unhandled, that would end the process.
client.on("error", (error) => console.error("Discord client error:", error));

client.once("clientReady", () => {
	console.log("Ready!", client.user?.tag);
});

// Twitch Shame webhook
import TwitchShame from "./TwitchShame.js";
TwitchShame(client, server);

// Register the webhooks' own body parsers before the general JSON middleware.
// GitHub signatures cover the raw body, which express.json() would consume.
import PushTracking from "./PushTracking/index.js";
import ReposiliteWebhook from "./ReposiliteWebhook.js";
import { issueAlert, pullRequestAlert } from "./GithubPrStatus.js";
const pushTracking =
	process.env.PRODUCTION === "TRUE" ? PushTracking(client, server, { pull_request: pullRequestAlert(client), issues: issueAlert(client) }) : undefined;
if (process.env.PRODUCTION === "TRUE") ReposiliteWebhook(client, server, pushTracking);

server.use(express.json());

// Assing default roles to new members
import NewMemberRoles from "./NewMemberRoles.js";

// Swap rawb's role color when he sends messages
import RawbColor from "./RawbColor.js";

// Convert video and sound links to embeds
import MediaEmbed from "./MediaEmbeds.js";

// Vibecheck command
import Vibecheck from "./Vibecheck.js";

// Rolling dice and evaluating math expressions
import Roll from "./Roll.js";

// Self-assignable roles for games
import PalsRoles from "./PalsRoles.js";

// Self-assignable pronoun roles
import PronounRoles from "./PronounRoles.js";

// Manage permissions for the stage chat channel
import VoiceChannelVisibility from "./VoiceChannelVisibility.js";

// Allow users to pin messages
import UserPins from "./UserPins.js";

// Meme responsibly easteregg
import MemeResponsibly from "./MemeResponsibly.js";

// Gitlab issues integration //TODO: implement persistence to remember each issues discord message
// import GitlabIssues from "./GitlabIssues/index.js";

// Unarchive threads
import UnarchiveThreads from "./UnarchiveThreads.js";

// SneakyRP new application webhook //TODO: implement persistence to remember each application's discord message
// import SneakyrpApplications from "./SneakyrpApplications.js";

// OOC Discord Dani Power Up
import OocTools from "./OocTools.js";

// start of mami's script imports
// Role Icon Randomization for mami's role
import RoleIconRandomization from "./RoleIconRandomization.js";

// Reply kobold to maris
import MarisKobold from "./MarisKobold.js";

import NicknameRandomization from "./NicknameRandomization.js";

import RenameVC from "./RenameVC.js";

import HotlinePosting from "./HotlinePosting.js";

import tfcSolver from "./tfcSolver.js";

// Youtube/soundcloud downloader
import YouTube from "./YouTube.js";

// Delete forbidden reactions
import DeleteHate from "./DeleteHate.js";

// Convert Twitter links to FxTwitter
import TwitterFix from "./TwitterFix.js";

// Consume committed PostgreSQL Job Board events through authenticated hooks
import Lom2JobBoard from "./Lom2JobBoard.js";

// Faq
import Faq from "./Faq.js";

// Minecraft UUID lookup
import Uuid from "./Uuid.js";

// Channel filters
import ChannelFilters from "./ChannelFilters.js";

// Starboard
import Starboard from "./Starboard.js";

// Linked Role
import LinkedRole from "./LinkedRole.js";

// Text Commands
import TextCommands from "./TextCommands.js";
import { type PostgresTextCommands, postgresTextCommandsFromEnv } from "./utils/TextCommandsPostgres.js";

// RSS
import PostAnnouncements from "./PostAnnouncuements.js";

// Delete/Edit Log
import DeleteLog from "./DeleteLog.js";

// ModChat
import ModChat from "./ModChat.js";

// EditBotMessages
import EditBotMessages from "./EditBotMessages.js";

// FillCache
import FillCache from "./FillCache.js";

// Blockbench downloader
import BlockbenchDownloader from "./BlockbenchDownloader.js";

// TimeToLive
import TimeToLive from "./TimeToLive.js";

// Clear Channel Voting
import ChannelClearVoting from "./ChannelClearVoting.js";

// Account Management
import AccountManagement from "./AccountManagement/index.js";
import { accountStoreFromEnv } from "./AccountManagement/store.js";
import { mailSenderFromEnv } from "./utils/SneakyMail.js";
import { postgresFromEnv } from "./utils/postgres.js";

// Leaderboard Rewards
import LeaderboardRewards from "./LeaderboardRewards.js";

// Reaction Rewards
import ReactionRewards from "./ReactionRewards.js";

// DonationBarPosting
import DonationBarPosting from "./DonationBarPosting.js";

// Stream Manager
import StreamManager from "./StreamManager.js";

// Opt-in psql-hooks stream Control API for the donation bar and the timer buttons; PocketBase when not set.
import { type StreamControlClient, streamControlFromEnv } from "./StreamControl.js";

// Build Team Management
import BuildTeamManagement from "./BuildTeamManagement.js";

// Give the Rats role to users who post in the designated channel
import RatsRoleAssignment from "./RatsRoleAssignment.js";

import PluginUpdates from "./PluginUpdates.js";
import Staging from "./Staging/index.js";
import GithubPrStatus from "./GithubPrStatus.js";
import TodoList from "./Todo.js";
import ReleaseChecklist from "./ReleaseChecklist/index.js";

let stopJobBoard: (() => Promise<void>) | undefined;
let streamControl: StreamControlClient | undefined;
let postgresTextCommands: PostgresTextCommands | undefined;

if (process.env.PRODUCTION === "TRUE") {
	client.setMaxListeners(Infinity);
	console.log("Registering production plugins");

	NewMemberRoles(client);
	RawbColor(client);
	Vibecheck(client);
	Roll(client);
	PalsRoles(client, pocketbase);
	PronounRoles(client, pocketbase);
	MediaEmbed(client);
	VoiceChannelVisibility(client);
	UserPins(client, pocketbase);
	MemeResponsibly(client);
	// GitlabIssues(client, server, gitlab);
	UnarchiveThreads(client, pocketbase, gitlab);
	// SneakyrpApplications(client, server);
	OocTools(client);
	YouTube(client, ytdl);
	// RoleIconRandomization(client);
	NicknameRandomization(client);
	MarisKobold(client);
	HotlinePosting(client);
	RenameVC(client);
	DeleteHate(client);
	tfcSolver(client);
	TwitterFix(client);
	stopJobBoard = Lom2JobBoard(client);
	Faq(client, pocketbase);
	Uuid(client);
	ChannelFilters(client);
	Starboard(client);
	LinkedRole(client, server, pocketbase);
	// Opt-in: the shared text commands from PostgreSQL instead of PocketBase, never both.
	postgresTextCommands = postgresTextCommandsFromEnv(process.env);
	TextCommands(client, pocketbase, postgresTextCommands?.lookup);
	// PostAnnouncements(client, server, pocketbase);
	DeleteLog(client);
	ModChat(client);
	EditBotMessages(client);
	FillCache(client);
	BlockbenchDownloader(client);
	TimeToLive(client);
	ChannelClearVoting(client, pocketbase);
	AccountManagement(client, server);
	// SEPromo(client, pocketbase);
	LeaderboardRewards(client, pocketbase, mailSenderFromEnv());
	ReactionRewards(client, pocketbase, accountStoreFromEnv(), mailSenderFromEnv(), postgresFromEnv());
	streamControl = streamControlFromEnv(process.env);
	DonationBarPosting(client, pocketbase, streamControl);
	StreamManager(client, pocketbase, streamControl);
	BuildTeamManagement(client);
	RatsRoleAssignment(client);
	PluginUpdates(client);
	Staging(client);
	GithubPrStatus(client);
	TodoList(client, pocketbase);
	ReleaseChecklist(client);
} else {
	console.log("Registering development plugins");
}

server.get("/", (req, res) => res.send("ok"));
const httpServer = server.listen(process.env.HTTP_PORT || 80, () => console.log("Listening on port " + process.env.HTTP_PORT));

import { installProcessShutdown } from "./utils/ProcessShutdown.js";
installProcessShutdown({
	signals: process,
	stopWork: async () => {
		await stopJobBoard?.();
		await pushTracking?.stop();
		streamControl?.close();
	},
	close: [
		() => new Promise<void>((resolve, reject) => httpServer.close((error) => (error ? reject(error) : resolve()))),
		async () => {
			await client.destroy();
		},
		async () => {
			await pocketbase.realtime.unsubscribe();
		},
		async () => {
			await postgresTextCommands?.close();
		},
	],
	exit: (code) => process.exit(code),
	onError: (error) => console.error("Bot shutdown failed:", error),
});

const token = process.env.DISCORD_TOKEN;
if (!token) throw new Error("No token found!");
client.login(token);
