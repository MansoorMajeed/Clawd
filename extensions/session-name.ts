import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";

const TOOL_NAME = "set_session_name";
const REMINDER_TYPE = "session-name-reminder";
const CHECK_TYPE = "session-name-check";
const MAX_REMINDERS = 2;
// Ask once, at this user prompt, whether the agent-set name still fits.
const CHECK_AT_PROMPT = 4;

function cleanName(name: string): string {
	return name
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^["'`]+|["'`]+$/g, "")
		.trim();
}

// The last name this tool set, read from the session so it survives resume.
function lastToolName(entries: SessionEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message") continue;
		const message = entry.message as { role: string; toolName?: string; isError?: boolean; details?: { name?: unknown } };
		if (message.role !== "toolResult" || message.toolName !== TOOL_NAME || message.isError) continue;
		if (typeof message.details?.name === "string") return message.details.name;
	}
	return undefined;
}

// Rex wants short lowercase labels joined by hyphens.
function rexLabel(name: string): string {
	return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function failure(text: string) {
	return { content: [{ type: "text" as const, text }], details: {}, isError: true };
}

export default function (pi: ExtensionAPI) {
	let registered = false;
	let allowOverride = false;

	pi.on("session_start", async (_event, ctx) => {
		if (registered || ctx.mode !== "tui") return;
		registered = true;
		pi.registerTool({
			name: TOOL_NAME,
			label: "Set session name",
			description: "Set a short display name for the current session.",
			promptSnippet: "Set a short display name for the current session",
			promptGuidelines: [
				"Call set_session_name with a concise 3-6 word name once the user's task is clear. Do not call set_session_name for greetings or vague openers; wait until there is a real task.",
				"Call set_session_name again only when the session's focus has clearly changed. Do not mention session naming in replies unless the user asks.",
			],
			parameters: Type.Object({
				name: Type.String({ description: "Concise 3-6 word session name, no quotes or trailing punctuation" }),
			}),
			async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
				const name = cleanName(params.name);
				if (!name) return failure("Session name is empty.");

				const current = pi.getSessionName();
				const override = allowOverride;
				allowOverride = false;
				if (current && !override && current !== lastToolName(ctx.sessionManager.getBranch())) {
					return failure(`The user named this session "${current}". Do not rename it.`);
				}

				pi.setSessionName(name);
				// Rex resolves a block ID to the session that holds it now, even after the tab moves.
				const rexBlock = process.env.REX_BLOCK;
				const label = rexLabel(name);
				if (rexBlock && label) {
					// Best effort: a missing rex or unreachable server must not fail the tool.
					pi.exec("rex", ["session", "rename", rexBlock, label], { timeout: 5000 }).catch(() => {});
				}
				return { content: [{ type: "text" as const, text: `Session named: ${name}` }], details: { name } };
			},
			renderCall(args, theme) {
				return new Text(theme.fg("toolTitle", theme.bold("session name ")) + theme.fg("accent", args.name ?? ""), 0, 0);
			},
			renderResult(result, _options, theme) {
				if (!result.isError) return new Container();
				const text = result.content[0]?.type === "text" ? result.content[0].text : "Failed";
				return new Text(theme.fg("error", text), 0, 0);
			},
		});
	});

	// Hidden nudges: name the session from the first prompt, then check the name once the work has settled.
	pi.on("before_agent_start", async (event, ctx) => {
		if (ctx.mode !== "tui" || event.messageType !== "user") return;
		const entries = ctx.sessionManager.getBranch();
		const count = (type: string) => entries.filter((e) => e.type === "custom_message" && e.customType === type).length;
		const name = pi.getSessionName();

		if (!name) {
			if (count(REMINDER_TYPE) >= MAX_REMINDERS) return;
			return {
				message: {
					customType: REMINDER_TYPE,
					content: `This session has no name yet. If the user's message names a real task, call ${TOOL_NAME} with a short name for it as part of this turn. Skip greetings and vague openers. Do not mention this reminder.`,
					display: false,
				},
			};
		}

		if (name !== lastToolName(entries) || count(CHECK_TYPE) > 0) return;
		// The current prompt is not in the branch yet.
		const earlierPrompts = entries.filter((e) => e.type === "message" && e.message.role === "user").length;
		if (earlierPrompts < CHECK_AT_PROMPT - 1) return;
		return {
			message: {
				customType: CHECK_TYPE,
				content: `This session is named "${name}". If that no longer describes the work, call ${TOOL_NAME} with a better name. Otherwise do nothing. Do not mention this check.`,
				display: false,
			},
		};
	});

	pi.registerCommand("suggest-name", {
		description: "Ask the agent to name the session from the conversation so far",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/suggest-name only works in interactive sessions", "warning");
				return;
			}
			allowOverride = true;
			pi.sendMessage(
				{
					customType: "suggest-name",
					content: `The user ran /suggest-name. Call ${TOOL_NAME} now with a concise 3-6 word name for this session based on the conversation so far, replacing any current name. Do nothing else.`,
					display: true,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		},
	});
}
