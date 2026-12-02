import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import registerSessionName from "../extensions/session-name";

function namedResult(name: string) {
	return {
		type: "message",
		message: { role: "toolResult", toolName: "set_session_name", details: { name }, isError: false, timestamp: Date.now() },
	};
}

function setup(options: { currentName?: string; entries?: any[] } = {}) {
	let command: any;
	let sessionStart: any;
	let beforeAgentStart: any;
	const tools: any[] = [];
	let currentName = options.currentName;
	const setSessionName = vi.fn((name: string) => { currentName = name; });
	const sendMessage = vi.fn();
	const exec = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
	const notify = vi.fn();
	const ctx = (mode = "tui") => ({
		mode,
		hasUI: mode !== "print",
		sessionManager: { getBranch: () => options.entries ?? [] },
		ui: { notify },
	});
	registerSessionName({
		registerCommand: (name: string, definition: any) => {
			if (name === "suggest-name") command = definition;
		},
		registerTool: (definition: any) => tools.push(definition),
		on: (event: string, handler: any) => {
			if (event === "session_start") sessionStart = handler;
			if (event === "before_agent_start") beforeAgentStart = handler;
		},
		getSessionName: () => currentName,
		setSessionName,
		sendMessage,
		exec,
	} as any);
	const run = (params: any, mode = "tui") => tools[0].execute("call-1", params, undefined, undefined, ctx(mode));
	const prompt = (messageType = "user", mode = "tui") => beforeAgentStart({ type: "before_agent_start", messageType }, ctx(mode));
	return { command, sessionStart, prompt, tools, ctx, run, setSessionName, sendMessage, exec, notify };
}

describe("set_session_name tool", () => {
	beforeEach(() => vi.clearAllMocks());

	it("registers only for interactive TUI sessions, once", async () => {
		const h = setup();
		await h.sessionStart({}, h.ctx("print"));
		await h.sessionStart({}, h.ctx("rpc"));
		expect(h.tools).toHaveLength(0);

		await h.sessionStart({}, h.ctx("tui"));
		await h.sessionStart({}, h.ctx("tui"));
		expect(h.tools).toHaveLength(1);
		expect(h.tools[0].name).toBe("set_session_name");
		expect(h.tools[0].promptGuidelines.join(" ")).toContain("set_session_name");
	});

	it("names an unnamed session and cleans up the name", async () => {
		const h = setup();
		await h.sessionStart({}, h.ctx());

		const result = await h.run({ name: "  \"Auto Session\nNaming\"  " });

		expect(h.setSessionName).toHaveBeenCalledWith("Auto Session Naming");
		expect(result.isError).toBeFalsy();
		expect(result.details).toEqual({ name: "Auto Session Naming" });
	});

	it("renames a session it named earlier, even after a resume", async () => {
		const h = setup({ currentName: "Old Auto Name", entries: [namedResult("Old Auto Name")] });
		await h.sessionStart({}, h.ctx());

		await h.run({ name: "New Focus" });

		expect(h.setSessionName).toHaveBeenCalledWith("New Focus");
	});

	it("refuses to overwrite a name the user set", async () => {
		const h = setup({ currentName: "My Name", entries: [namedResult("Something Else")] });
		await h.sessionStart({}, h.ctx());

		const result = await h.run({ name: "Agent Name" });

		expect(h.setSessionName).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
	});

	it("rejects an empty name", async () => {
		const h = setup();
		await h.sessionStart({}, h.ctx());

		const result = await h.run({ name: " \"\" " });

		expect(h.setSessionName).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
	});
});

describe("suggest-name command", () => {
	beforeEach(() => vi.clearAllMocks());

	it("asks the main agent to name the session and allows one override of a user name", async () => {
		const h = setup({ currentName: "My Name" });
		await h.sessionStart({}, h.ctx());

		await h.command.handler("", h.ctx());

		expect(h.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({ customType: "suggest-name", content: expect.stringContaining("set_session_name") }),
			{ triggerTurn: true, deliverAs: "followUp" },
		);

		await h.run({ name: "Agent Name" });
		expect(h.setSessionName).toHaveBeenCalledWith("Agent Name");
	});

	it("consumes the override after one call", async () => {
		const h = setup({ currentName: "My Name" });
		await h.sessionStart({}, h.ctx());
		await h.command.handler("", h.ctx());

		await h.run({ name: "Agent Name" });
		h.setSessionName.mockClear();
		// The user renames again manually; the earlier override must not carry over.
		h.setSessionName("User Again");
		h.setSessionName.mockClear();
		const result = await h.run({ name: "Another Agent Name" });

		expect(h.setSessionName).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
	});

	it("does nothing outside interactive TUI sessions", async () => {
		const h = setup();
		await h.command.handler("", h.ctx("rpc"));

		expect(h.sendMessage).not.toHaveBeenCalled();
		expect(h.notify).toHaveBeenCalledWith(expect.stringContaining("interactive"), "warning");
	});
});

function userMessage() {
	return { type: "message", message: { role: "user", content: "hi", timestamp: Date.now() } };
}

function reminderEntry() {
	return { type: "custom_message", customType: "session-name-reminder", content: "x", display: false };
}

describe("unnamed session reminder", () => {
	beforeEach(() => vi.clearAllMocks());

	it("fires on the first prompt of an unnamed session", async () => {
		const h = setup({ entries: [] });
		const result = await h.prompt();
		expect(result.message).toMatchObject({ customType: "session-name-reminder", display: false });
		expect(result.message.content).toContain("set_session_name");
	});

	it("fires a second time if the session is still unnamed", async () => {
		const h = setup({ entries: [userMessage(), reminderEntry()] });
		const result = await h.prompt();
		expect(result.message).toMatchObject({ customType: "session-name-reminder" });
	});

	it("stops after two reminders, including after resume", async () => {
		const h = setup({ entries: [userMessage(), reminderEntry(), userMessage(), reminderEntry(), userMessage()] });
		expect(await h.prompt()).toBeUndefined();
	});

	it("does not fire when the session already has a name", async () => {
		const h = setup({ currentName: "Named", entries: [userMessage()] });
		expect(await h.prompt()).toBeUndefined();
	});

	it("skips runs started by custom messages and non-TUI sessions", async () => {
		const h = setup({ entries: [] });
		expect(await h.prompt("custom")).toBeUndefined();
		expect(await h.prompt("user", "rpc")).toBeUndefined();
	});
});

function checkEntry() {
	return { type: "custom_message", customType: "session-name-check", content: "x", display: false };
}

describe("session name check", () => {
	beforeEach(() => vi.clearAllMocks());

	const named = (prompts: number, extra: any[] = []) => [
		userMessage(),
		namedResult("Agent Name"),
		...Array.from({ length: prompts - 1 }, userMessage),
		...extra,
	];

	it("asks once at the fourth prompt whether the agent-set name still fits", async () => {
		const h = setup({ currentName: "Agent Name", entries: named(3) });
		const result = await h.prompt();
		expect(result.message).toMatchObject({ customType: "session-name-check", display: false });
		expect(result.message.content).toContain("Agent Name");
	});

	it("waits until the fourth prompt", async () => {
		const h = setup({ currentName: "Agent Name", entries: named(2) });
		expect(await h.prompt()).toBeUndefined();
	});

	it("does not ask again once the check is in the session", async () => {
		const h = setup({ currentName: "Agent Name", entries: named(3, [checkEntry(), userMessage()]) });
		expect(await h.prompt()).toBeUndefined();
	});

	it("skips names the user set", async () => {
		const h = setup({ currentName: "My Name", entries: named(3) });
		expect(await h.prompt()).toBeUndefined();
	});
});

describe("Rex session label", () => {
	const saved = process.env.REX_SESSION;
	beforeEach(() => vi.clearAllMocks());
	afterEach(() => {
		if (saved === undefined) delete process.env.REX_SESSION;
		else process.env.REX_SESSION = saved;
	});

	it("renames the Rex session with a lowercase hyphenated label", async () => {
		process.env.REX_SESSION = "session:abc";
		const h = setup();
		await h.sessionStart({}, h.ctx());

		await h.run({ name: "Rex Session Naming for Pi!" });

		expect(h.exec).toHaveBeenCalledWith("rex", ["session", "rename", "session:abc", "rex-session-naming-for-pi"], expect.anything());
	});

	it("does nothing outside Rex", async () => {
		delete process.env.REX_SESSION;
		const h = setup();
		await h.sessionStart({}, h.ctx());

		await h.run({ name: "Some Name" });

		expect(h.exec).not.toHaveBeenCalled();
	});

	it("does not rename Rex when the tool refuses", async () => {
		process.env.REX_SESSION = "session:abc";
		const h = setup({ currentName: "My Name" });
		await h.sessionStart({}, h.ctx());

		await h.run({ name: "Agent Name" });

		expect(h.exec).not.toHaveBeenCalled();
	});

	it("still names the Pi session when rex fails", async () => {
		process.env.REX_SESSION = "session:abc";
		const h = setup();
		h.exec.mockRejectedValueOnce(new Error("no rex"));
		await h.sessionStart({}, h.ctx());

		const result = await h.run({ name: "Some Name" });

		expect(result.isError).toBeFalsy();
		expect(h.setSessionName).toHaveBeenCalledWith("Some Name");
	});
});
