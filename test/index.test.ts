import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";

function findPackageRoot(start: string): string {
	let current = start;
	while (true) {
		const packagePath = path.join(current, "package.json");
		if (fs.existsSync(packagePath)) {
			const pkg = JSON.parse(fs.readFileSync(packagePath, "utf8"));
			if (pkg.name === "@earendil-works/pi-coding-agent") return current;
		}
		const parent = path.dirname(current);
		if (parent === current) throw new Error("could not locate installed pi package");
		current = parent;
	}
}

const harnessDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-extension-harness-"));
const sourceDir = path.resolve(new URL("../src", import.meta.url).pathname);
fs.cpSync(sourceDir, path.join(harnessDir, "src"), { recursive: true });
fs.cpSync(path.resolve(new URL("../agents", import.meta.url).pathname), path.join(harnessDir, "agents"), { recursive: true });
fs.copyFileSync(new URL("../SUBAGENT_MODELS.md", import.meta.url), path.join(harnessDir, "SUBAGENT_MODELS.md"));
const piRoot = findPackageRoot(path.dirname(fs.realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim())));
// Sibling deps are hoisted two levels up from the package in both npm installs
// (…/node_modules/@earendil-works/pi-coding-agent) and managed releases.
const dependencyRoot = path.join(piRoot, "..", "..");
fs.mkdirSync(path.join(harnessDir, "node_modules", "@earendil-works"), { recursive: true });
fs.symlinkSync(piRoot, path.join(harnessDir, "node_modules", "@earendil-works", "pi-coding-agent"), "dir");
fs.symlinkSync(path.join(dependencyRoot, "@earendil-works", "pi-tui"), path.join(harnessDir, "node_modules", "@earendil-works", "pi-tui"), "dir");
fs.symlinkSync(path.join(dependencyRoot, "typebox"), path.join(harnessDir, "node_modules", "typebox"), "dir");
const indexModule = await import(pathToFileURL(path.join(harnessDir, "src", "index.ts")).href);
const activityModule = await import(pathToFileURL(path.join(harnessDir, "src", "activity.ts")).href);
const layoutModule = await import(pathToFileURL(path.join(harnessDir, "src", "status-layout.ts")).href);
const tuiModule = await import(pathToFileURL(path.join(dependencyRoot, "@earendil-works", "pi-tui", "dist", "index.js")).href);
const minimalSubagentExtension = indexModule.default;
const { BackgroundUI, RpcStatusWidget, rpcStatusLines, SubagentStatusComponent } = indexModule;
const { createActivity } = activityModule;
const { createDoubleEscape } = await import(pathToFileURL(path.join(harnessDir, "src", "double-escape.ts")).href);
const { buildStatusRows } = layoutModule;
const { visibleWidth } = tuiModule;

test.after(() => fs.rmSync(harnessDir, { recursive: true, force: true }));

function fakeTheme() {
	return {
		fg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
}

const CHILD_MARKER = "PI_MINIMAL_SUBAGENT_CHILD";

function registeredRuntime() {
	let tool: any;
	const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
	const commands = new Map<string, any>();
	const messages: any[] = [];
	const renderers = new Map<string, any>();
	const previous = process.env[CHILD_MARKER];
	delete process.env[CHILD_MARKER];
	try {
		minimalSubagentExtension({
			registerTool: (definition: any) => { tool = definition; },
			registerCommand: (name: string, definition: any) => commands.set(name, definition),
			registerMessageRenderer: (name: string, renderer: any) => renderers.set(name, renderer),
			on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
			sendMessage: (message: any, options: any) => messages.push({ message, options }),
		} as any);
	} finally {
		if (previous === undefined) delete process.env[CHILD_MARKER];
		else process.env[CHILD_MARKER] = previous;
	}
	assert.ok(tool);
	return { get tool() { return tool; }, handlers, commands, messages, renderers };
}

function registeredTool(): any {
	return registeredRuntime().tool;
}

function fakePi(dir: string, body: string): string {
	const binDir = path.join(dir, "bin");
	fs.mkdirSync(binDir);
	const executable = path.join(binDir, "pi");
	fs.writeFileSync(executable, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
	return binDir;
}

test("extension registration remains suppressed inside a minimal subagent child", () => {
	const previous = process.env[CHILD_MARKER];
	let registered = false;
	process.env[CHILD_MARKER] = "1";
	try {
		minimalSubagentExtension({ registerTool: () => { registered = true; } } as any);
	} finally {
		if (previous === undefined) delete process.env[CHILD_MARKER];
		else process.env[CHILD_MARKER] = previous;
	}
	assert.equal(registered, false);
});

test("status headers show configured or default thinking and sanitize it", () => {
	for (const thinking of ["high", "off", undefined, "\x1b[2Jhigh\n"]) {
		const activity = createActivity("worker", "provider/model", { thinking });
		const component = new SubagentStatusComponent(buildStatusRows([activity]), undefined, fakeTheme());
		assert.match(component.render(160)[0], new RegExp(`thinking: ${thinking === undefined ? "default" : thinking === "off" ? "off" : "high"}`));
		assert.doesNotMatch(component.render(160)[0], /\x1b|\n/);
		for (const width of [1, 12, 40]) assert.ok(component.render(width).every((line: string) => visibleWidth(line) <= width));
	}
});

test("tool schema accepts an optional concise task label", () => {
	const tool = registeredTool();
	const taskProperties = tool.parameters.properties.tasks.items.properties;
	assert.ok(taskProperties.label);
	assert.equal(taskProperties.label.description, "Concise display goal (e.g. 'Implement refresh-token rotation')");
});

test("the TUI tool offers no execution choice while other modes keep async", async () => {
	const inMode = async (mode: string) => {
		const runtime = registeredRuntime();
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, { mode, sessionManager: { getSessionId: () => "schema" }, ui: {} });
		return runtime.tool;
	};
	const tui = await inMode("tui");
	assert.equal("async" in tui.parameters.properties, false);
	assert.ok(tui.parameters.properties.tasks);
	assert.doesNotMatch(tui.description, /async|blocking|RPC/i);
	assert.match(tui.description, /always run in the background.*even when your next step needs the result.*end your turn/i);
	for (const mode of ["rpc", "print", "json"]) {
		const tool = await inMode(mode);
		assert.ok(tool.parameters.properties.async);
		assert.match(tool.description, /RPC mode, pass async:true/);
	}
});

test("tool call header reports how the call actually ran", () => {
	const tool = registeredTool();
	const header = (args: any, state = {}) => tool.renderCall({ tasks: [{ agent: "scout" }], ...args }, fakeTheme(), { state });
	assert.match(header({}).render(80).join("\n"), /\[background\]/);
	for (const [backgroundReceipt, expected] of [[true, /\[background\]/], [undefined, /\[blocking\]/]] as const) {
		const state = {};
		const call = header({ async: false }, state);
		assert.match(call.render(80).join("\n"), /\[background\]/, "nothing has blocked before a result");
		const details = { runDir: "/tmp/run", jobId: "job", backgroundReceipt, activities: [createActivity("scout")] };
		tool.renderResult({ content: [], details }, { expanded: false, isPartial: false }, fakeTheme(), { state });
		assert.match(call.render(80).join("\n"), expected);
	}
});

test("agent discovery includes the active guide without changing the tool description", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-guide-wiring-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const tool = registeredTool();
		assert.doesNotMatch(tool.description, /gpt-5\.6-luna|gpt-6-astra/);
		const discover = () => tool.execute("list", { action: "list" }, undefined, undefined, { cwd: dir });
		const bundled = (await discover()).content[0].text;
		assert.match(bundled, /Available agents:/);
		assert.match(bundled, /worker/);
		assert.match(bundled, /gpt-6-luna/);
		assert.ok(bundled.includes(path.join(harnessDir, "SUBAGENT_MODELS.md")));

		const override = path.join(dir, "SUBAGENT_MODELS.md");
		fs.writeFileSync(override, "Prefer my local model only.");
		const custom = (await discover()).content[0].text;
		assert.match(custom, /Prefer my local model only/);
		assert.ok(custom.includes(override));
		assert.doesNotMatch(custom, /gpt-5\.6-luna|openai-codex/);

		fs.writeFileSync(override, "");
		assert.doesNotMatch((await discover()).content[0].text, /gpt-5\.6-luna/);
		fs.writeFileSync(override, "x".repeat(60_000));
		await assert.rejects(discover(), /too large/i);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("models action searches the available registry and retains provider alternatives", async () => {
	const tool = registeredTool();
	assert.ok(tool.parameters.properties.query);
	let reads = 0;
	const ctx = { modelRegistry: { getAvailable() {
		reads++;
		return [
			{ provider: "openrouter", id: "openai/luna", name: "Luna", headers: { secret: "do-not-expose" } },
			{ provider: "openai-codex", id: "gpt-luna", name: "Luna" },
			{ provider: "local", id: "other", name: "Other" },
		];
	} } };
	const result = await tool.execute("models", { action: "models", query: "LUNA" }, undefined, undefined, ctx);
	assert.equal(reads, 1);
	assert.match(result.content[0].text, /openai-codex\/gpt-luna/);
	assert.match(result.content[0].text, /openrouter\/openai\/luna/);
	assert.doesNotMatch(JSON.stringify(result), /do-not-expose|local\/other/);
	const absent = await tool.execute("models", { action: "models", query: "missing" }, undefined, undefined, ctx);
	assert.match(absent.content[0].text, /No available models match/);
});

test("models action requires a search term instead of dumping the catalogue", async () => {
	const tool = registeredTool();
	for (const query of [undefined, "", "   "]) {
		await assert.rejects(
			() => tool.execute("models", { action: "models", query }, undefined, undefined, {}),
			/nonblank query/,
		);
	}
});

test("models action bounds broad searches and tells the parent to narrow them", async () => {
	const tool = registeredTool();
	const ctx = { modelRegistry: { getAvailable: () => Array.from({ length: 2_000 }, (_, index) => ({
		provider: "local", id: `luna-${String(index).padStart(4, "0")}`, name: "Luna",
	})) } };
	const result = await tool.execute("models", { action: "models", query: "luna" }, undefined, undefined, ctx);
	const text = result.content[0].text;
	assert.equal(text.split("\n").filter((line: string) => line.startsWith("- ")).length, 50);
	assert.match(text, /50 of 2000/);
	assert.match(text, /[Nn]arrow/);
	assert.doesNotMatch(text, /luna-0050/);

	for (const name of ["🙂".repeat(20_000), "x".repeat(51_100) + "\n" + "x".repeat(1_000), "x\n".repeat(2_200)]) {
		ctx.modelRegistry.getAvailable = () => [{ provider: "local", id: "luna", name }];
		const oversized = await tool.execute("models", { action: "models", query: "luna" }, undefined, undefined, ctx);
		assert.ok(Buffer.byteLength(oversized.content[0].text) <= 50 * 1024);
		assert.ok(oversized.content[0].text.split("\n").length <= 2_000);
		assert.match(oversized.content[0].text, /[Nn]arrow/);
	}
});

test("status component keeps six sanitized width-bounded rows", () => {
	const activity = createActivity("worker\x1b[2J", "provider/model", {
		task: "full task",
		goal: "A very long goal that must be clipped safely without wrapping",
		startedAt: 1_000,
		deadlineAt: 31_000,
	});
	activity.state = "running";
	activity.reported = "progress\nwith controls\x1b[2J";
	activity.recent = ["read first.ts", "bash echo second"];
	const component = new SubagentStatusComponent(buildStatusRows([activity], 2_000), undefined, fakeTheme());
	const lines = component.render(18);

	assert.equal(lines.length, 6);
	assert.ok(lines.every((line) => visibleWidth(line) <= 18));
	assert.ok(lines.every((line) => !line.includes("\x1b[2J")));
});

test("marked background receipts stay historical, compact and width-safe even when expanded", () => {
	const tool = registeredTool();
	const activities = ["running", "queued"].map((state, index) => {
		const activity = createActivity("worker", "test/model", {
			task: `Full task ${index}\nsecond line`, goal: `Goal ${index} 界界界\nunsafe\x1b[2J`,
			startedAt: 1000, deadlineAt: 5000,
		});
		activity.state = state;
		activity.recent = ["bash secret activity"];
		return activity;
	});
	const result = { content: [{ type: "text", text: "original model receipt" }], details: {
		backgroundReceipt: true, jobId: "receipt-1", runDir: "/tmp/receipt", activities,
	} };
	const render = (expanded: boolean, width = 100) => tool.renderResult(result, { expanded, isPartial: false }, fakeTheme()).render(width);
	const initial = render(false);
	assert.equal(initial.length, 4);
	assert.match(initial[0], /Started 2 background tasks/);
	assert.match(initial[1], /Goal 0/);
	assert.match(initial[2], /Goal 1/);
	assert.match(initial[3], /receipt-1/);
	assert.doesNotMatch(initial.join("\n"), /running|queued|Elapsed|timeout|Reported|secret activity|\x1b/);
	for (const activity of activities) { activity.state = "done"; activity.endedAt = 3000; }
	assert.deepEqual(render(false), initial, "historical receipt does not change with runtime status");
	for (const width of [1, 12, 40]) assert.ok(render(false, width).every((line: string) => visibleWidth(line) <= width));
	const expanded = render(true).join("\n");
	assert.match(expanded, /Full task 0\s*\nsecond line/);
	assert.match(expanded, /Artifacts: \/tmp\/receipt/);
	assert.doesNotMatch(expanded, /Elapsed|timeout|Reported|secret activity|\x1b/);
	const single = { ...result, details: { ...result.details, activities: activities.slice(0, 1) } };
	assert.match(tool.renderResult(single, { expanded: false }, fakeTheme()).render(100)[0], /Started 1 background task$/);
	const unmarked = { ...result, details: { ...result.details, backgroundReceipt: undefined } };
	assert.equal(tool.renderResult(unmarked, { expanded: false }, fakeTheme()).render(100).length, 12, "legacy results keep their existing rendering");
});

test("expanded rendering exposes full tasks while running and preserves completed output", () => {
	const tool = registeredTool();
	const activity = createActivity("worker", "provider/model", {
		task: "First task line\nSecond task line",
		goal: "Implement feature",
	});
	const details = { runDir: "/tmp/run", activities: [activity] };
	const partial = tool.renderResult(
		{ content: [{ type: "text", text: "Subagents: 0/1 complete" }], details },
		{ expanded: true, isPartial: true },
		fakeTheme(),
	);
	const partialText = partial.render(100).join("\n");
	assert.match(partialText, /Task \[1\] worker/);
	assert.match(partialText, /First task line\s*\nSecond task line/);
	assert.doesNotMatch(partialText, /Subagents: 0\/1 complete/);

	const completed = tool.renderResult(
		{ content: [{ type: "text", text: "completed child output" }], details },
		{ expanded: true, isPartial: false },
		fakeTheme(),
	);
	const completedText = completed.render(100).join("\n");
	assert.match(completedText, /Task \[1\] worker/);
	assert.match(completedText, /completed child output/);
});

test("TUI always runs in the background while non-TUI defaults to blocking and rejects explicit async", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-async-matrix-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"done"}]}; setTimeout(() => process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n"), 80);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = (mode: string) => ({ cwd: harnessDir, mode, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => "session-1" }, ui: {} });
	try {
		const { tool, handlers } = registeredRuntime();
		assert.ok(tool.parameters.properties.async);
		assert.ok(tool.parameters.properties.id);
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx("tui"));

		const receipt = await tool.execute("async-call", { tasks: [{ agent: "worker", task: "background" }] }, undefined, undefined, ctx("tui"));
		assert.match(receipt.content[0].text, /continues in the background/i);
		assert.ok(receipt.details.jobId);
		assert.equal(receipt.details.results, undefined);
		assert.equal(receipt.details.backgroundReceipt, true);

		const overridden = await tool.execute("overridden-call", { tasks: [{ agent: "worker", task: "overridden" }], async: false }, undefined, undefined, ctx("tui"));
		assert.equal(overridden.details.backgroundReceipt, true);
		const blocking = await tool.execute("blocking-call", { tasks: [{ agent: "worker", task: "blocking" }], async: false }, undefined, undefined, ctx("rpc"));
		assert.match(blocking.content[0].text, /worker — ok/i);
		const printDefault = await tool.execute("print-call", { tasks: [{ agent: "worker", task: "print" }] }, undefined, undefined, ctx("print"));
		assert.match(printDefault.content[0].text, /worker — ok/i);
		const rpcDefault = await tool.execute("rpc-default-call", { tasks: [{ agent: "worker", task: "rpc-default" }] }, undefined, undefined, ctx("rpc"));
		assert.match(rpcDefault.content[0].text, /worker — ok/i);
		const rpcBackground = await tool.execute("rpc-async-call", { tasks: [{ agent: "worker", task: "rpc-background" }], async: true }, undefined, undefined, ctx("rpc"));
		assert.match(rpcBackground.content[0].text, /continues in the background/i);
		assert.equal(rpcBackground.details.backgroundReceipt, true);
		for (const mode of ["print", "json"]) {
			await assert.rejects(
				() => tool.execute(`bad-call-${mode}`, { tasks: [{ agent: "worker", task: "bad" }], async: true }, undefined, undefined, ctx(mode)),
				/print|JSON|blocking/i,
			);
		}
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx("tui"));
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("RPC background jobs deliver completion as a follow-up turn once the session is idle", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-rpc-delivery-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"done"}]}; setTimeout(() => process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n"), 80);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	try {
		const { tool, handlers, messages } = registeredRuntime();
		const ctx = { cwd: harnessDir, mode: "rpc", hasUI: true, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => "session-rpc" }, ui: {}, isIdle: () => true };
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const receipt = await tool.execute("rpc-bg", { tasks: [{ agent: "worker", task: "deliver me" }], async: true }, undefined, undefined, ctx);
		assert.equal(receipt.details.backgroundReceipt, true);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(messages.length, 1);
		await handlers.get("agent_settled")?.[0]?.({}, ctx);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(messages.length, 1);
		assert.equal(messages[0].message.customType, "minimal-subagent-complete");
		assert.match(messages[0].message.content, /Background subagent job .* completed/i);
		assert.equal(messages[0].options.deliverAs, "followUp");
		assert.equal(messages[0].options.triggerTurn, true);
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("background status and cancellation require exact IDs and the direct command uses the same job", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-async-controls-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `setTimeout(() => {}, 1_000);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const notifications: string[] = [];
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "session-controls" },
		ui: { notify: (text: string) => notifications.push(text), confirm: async () => true },
	};
	try {
		const { tool, handlers, commands } = registeredRuntime();
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const one = await tool.execute("one", { tasks: [{ agent: "worker", label: "first goal", task: "first detailed instructions" }] }, undefined, undefined, ctx);
		const two = await tool.execute("two", { tasks: [{ agent: "worker", task: "second", model: "provider/model:off" }] }, undefined, undefined, ctx);
		assert.equal(one.details.activities[0].thinking, "high");
		assert.equal(two.details.activities[0].thinking, "off");
		const active = await tool.execute("status", { action: "status" }, undefined, undefined, ctx);
		assert.match(active.content[0].text, new RegExp(one.details.jobId));
		assert.match(active.content[0].text, new RegExp(two.details.jobId));
		const snapshot = await tool.execute("status-one", { action: "status", id: one.details.jobId }, undefined, undefined, ctx);
		const compact = tool.renderResult(snapshot, { expanded: false, isPartial: false }, fakeTheme()).render(80);
		assert.equal(compact.length, 2);
		assert.match(compact[0], /Status snapshot.*Job .*running/);
		assert.match(compact[1], /worker.*first goal/);
		assert.ok(compact.every((line: string) => visibleWidth(line) <= 80));
		const expanded = tool.renderResult(snapshot, { expanded: true, isPartial: false }, fakeTheme()).render(120).join("\n");
		assert.match(expanded, new RegExp(`Artifacts: ${path.join(os.tmpdir(), "pi-minsub").replace(/\\/g, "\\\\")}`));
		assert.match(expanded, /worker — queued — first goal — queued — Queued/);
		assert.match(expanded, /first detailed instructions/);
		assert.equal(tool.renderResult(one, { expanded: false, isPartial: false }, fakeTheme()).render(80).length, 3);
		await assert.rejects(() => tool.execute("bad", { action: "status", id: one.details.jobId.slice(0, 4) }, undefined, undefined, ctx), /Unknown/);
		await assert.rejects(() => tool.execute("missing", { action: "cancel" }, undefined, undefined, ctx), /requires.*id/i);

		await commands.get("subagent-cancel").handler(one.details.jobId, ctx);
		assert.match(notifications.at(-1)!, /cancelled/i);
		const final = await tool.execute("status-one", { action: "status", id: one.details.jobId }, undefined, undefined, ctx);
		assert.match(final.content[0].text, /aborted|FAILED/i);
		const finalExpanded = tool.renderResult(final, { expanded: true, isPartial: false }, fakeTheme()).render(120).join("\n");
		assert.match(finalExpanded, /Artifacts:/);
		assert.doesNotMatch(finalExpanded, /Task \[1\]/);
		await tool.execute("cancel-two", { action: "cancel", id: two.details.jobId }, undefined, undefined, ctx);
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("exact-ID status includes queued, running, and frozen terminal timing", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-status-timing-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `setTimeout(() => {}, 1_000);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "status-timing" },
		isIdle: () => false,
		ui: { setWidget() {} },
	};
	let runtime: ReturnType<typeof registeredRuntime> | undefined;
	try {
		runtime = registeredRuntime();
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const receipt = await runtime.tool.execute("timing", { tasks: Array.from({ length: 5 }, (_, index) => ({ agent: "worker", task: `long ${index}` })) }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 30));
		const active = await runtime.tool.execute("active", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx);
		assert.match(active.content[0].text, /Elapsed \d+s · timeout in/);
		assert.match(active.content[0].text, / — Queued(?:\n|$)/);
		await runtime.tool.execute("cancel", { action: "cancel", id: receipt.details.jobId }, undefined, undefined, ctx);
		const first = await runtime.tool.execute("terminal-1", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		const second = await runtime.tool.execute("terminal-2", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx);
		const timing = (text: string) => text.split("\n").filter((line) => /Elapsed|Not started/.test(line));
		assert.ok(timing(first.content[0].text).length > 0);
		assert.deepEqual(timing(second.content[0].text), timing(first.content[0].text));
		await runtime.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
		runtime = undefined;
	} finally {
		await runtime?.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("tool and slash cancellation report when natural completion already won", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-cancel-race-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"done"}]}; process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const notifications: string[] = [];
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "cancel-race" },
		isIdle: () => false,
		ui: { notify: (text: string) => notifications.push(text), setWidget() {} },
	};
	try {
		const runtime = registeredRuntime();
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const toolJob = await runtime.tool.execute("tool-race", { tasks: [{ agent: "worker", task: "finish first" }] }, undefined, undefined, ctx);
		const slashJob = await runtime.tool.execute("slash-race", { tasks: [{ agent: "worker", task: "finish first" }] }, undefined, undefined, ctx);
		for (let i = 0; i < 50; i++) {
			const first = await runtime.tool.execute("status", { action: "status", id: toolJob.details.jobId }, undefined, undefined, ctx);
			const second = await runtime.tool.execute("status", { action: "status", id: slashJob.details.jobId }, undefined, undefined, ctx);
			if (/terminal/.test(first.content[0].text) && /terminal/.test(second.content[0].text)) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const cancellation = await runtime.tool.execute("cancel", { action: "cancel", id: toolJob.details.jobId }, undefined, undefined, ctx);
		assert.match(cancellation.content[0].text, /already finished/i);
		assert.doesNotMatch(cancellation.content[0].text, /^Cancelled/i);
		await runtime.commands.get("subagent-cancel").handler(slashJob.details.jobId, ctx);
		assert.match(notifications.at(-1)!, /already finished/i);
		assert.doesNotMatch(notifications.at(-1)!, /cancelled;/i);
		await runtime.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("subagents command reports an empty current runtime in every mode", async () => {
	const { commands, handlers, messages } = registeredRuntime();
	const command = commands.get("subagents");
	assert.ok(command, "human job picker is registered");
	const notifications: string[] = [];
	const ctx = { cwd: harnessDir, mode: "tui", sessionManager: { getSessionId: () => "picker-empty" }, ui: { notify: (message: string) => notifications.push(message) } };
	await handlers.get("session_start")?.[0]?.({}, ctx);
	for (const mode of ["print", "json", "rpc"]) {
		await command.handler("", { ...ctx, mode });
		assert.match(notifications.at(-1)!, /no active background subagent jobs/i);
	}
	await command.handler("", ctx);
	assert.match(notifications.at(-1)!, /no.*background.*jobs/i);
	assert.equal(messages.length, 0);
	await handlers.get("session_shutdown")?.[0]?.({}, ctx);
});

test("outside the TUI, subagents lists active jobs as text and subagent-cancel all stops every one", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-rpc-controls-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `setTimeout(() => {}, 5_000);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const notifications: string[] = [];
	const ctx = {
		cwd: harnessDir,
		mode: "rpc",
		hasUI: true,
		isIdle: () => true,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "session-rpc-controls" },
		ui: { notify: (text: string) => notifications.push(text) },
	};
	try {
		const { tool, handlers, commands, messages } = registeredRuntime();
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const one = await tool.execute("one", { tasks: [{ agent: "worker", label: "First goal", task: "first" }], async: true }, undefined, undefined, ctx);
		const two = await tool.execute("two", { tasks: [{ agent: "scout", label: "Second goal", task: "second" }], async: true }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 100));

		await commands.get("subagents").handler("", ctx);
		const listing = notifications.at(-1)!;
		assert.match(listing, new RegExp(`Job ${one.details.jobId} — running`));
		assert.match(listing, new RegExp(`Job ${two.details.jobId} — running`));
		assert.match(listing, /worker — \w+ — First goal/);
		assert.match(listing, /scout — \w+ — Second goal/);

		await commands.get("subagent-cancel").handler(" all ", ctx);
		assert.match(notifications.at(-1)!, /Cancelled 2 subagent jobs.*file edits are not undone/i);
		for (const id of [one.details.jobId, two.details.jobId]) {
			const status = await tool.execute(`status-${id}`, { action: "status", id }, undefined, undefined, ctx);
			assert.equal(status.details.state, "terminal");
		}
		await commands.get("subagent-cancel").handler("all", ctx);
		assert.match(notifications.at(-1)!, /no active background subagent jobs/i);
		await commands.get("subagents").handler("", ctx);
		assert.match(notifications.at(-1)!, /no active background subagent jobs/i);
		await handlers.get("agent_settled")?.[0]?.({}, ctx);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(messages.length, 0, "cancelled jobs send no completion follow-up");
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("Esc Esc in the TUI editor stops every job and tells the parent without starting a turn", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-escape-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `setTimeout(() => {}, 5_000);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const notifications: string[] = [];
	let input: ((data: string) => any) | undefined;
	let focused: any = {};
	let idle = true;
	let aborts = 0;
	const editor = { actionHandlers: new Map(), isShowingAutocomplete: () => false };
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		isIdle: () => idle,
		abort: () => { aborts++; },
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "escape" },
		ui: {
			notify: (text: string) => notifications.push(text),
			onTerminalInput: (handler: any) => { input = handler; return () => { input = undefined; }; },
			setWidget: (_id: string, factory: any) => factory?.({ requestRender() {}, getFocusedComponent: () => focused }, fakeTheme()),
		},
	};
	try {
		const { tool, handlers, commands, messages } = registeredRuntime();
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const launch = async (label: string) => (await tool.execute(label, { tasks: [{ agent: "worker", label, task: label }] }, undefined, undefined, ctx)).details.jobId;
		const stopped = async (id: string) => {
			for (let i = 0; i < 100; i++) {
				if ((await tool.execute("s", { action: "status", id }, undefined, undefined, ctx)).details.state === "terminal") return;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.fail(`${id} did not stop`);
		};
		const ids = [await launch("First goal"), await launch("Second goal")];

		input!("\x1b"); input!("\x1b");
		assert.equal(messages.length, 0, "presses in a menu are ignored");
		focused = editor;
		assert.equal(input!("\x1b"), undefined);
		assert.deepEqual(input!("\x1b"), { consume: true });
		assert.equal(messages.length, 1, "the note does not wait for children to exit");
		assert.deepEqual(messages[0].options, { triggerTurn: false });
		for (const text of [...ids, "First goal", "Second goal"]) assert.ok(messages[0].message.content.includes(text));
		assert.match(notifications[0], /Stopping 2 subagent jobs/);
		for (const id of ids) await stopped(id);
		assert.deepEqual(input!("\x1b"), { consume: true }, "a third press stays swallowed after the widget is gone");

		const single = await launch("Third goal");
		await commands.get("subagent-cancel").handler(single, ctx);
		assert.equal(messages.length, 2);
		assert.ok(messages[1].message.content.includes(single));
		await commands.get("subagent-cancel").handler(single, ctx);
		assert.equal(messages.length, 2, "an already finished job adds no note");

		await launch("Fourth goal");
		await commands.get("subagent-cancel").handler("all", ctx);
		assert.equal(messages.length, 3);
		assert.match(messages[2].message.content, /Fourth goal/);
		assert.equal(aborts, 0);

		// A completion delivered between the presses can start a new parent turn.
		await launch("Fifth goal");
		await new Promise((resolve) => setTimeout(resolve, 510));
		input!("\x1b");
		idle = false;
		assert.deepEqual(input!("\x1b"), { consume: true });
		assert.equal(aborts, 1);
		idle = true;
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
		assert.equal(input, undefined);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("only two quick editor presses count as Esc Esc, and a third cannot reach Pi's shortcut", () => {
	let now = 1_000;
	let active = true;
	let ready = true;
	let stops = 0;
	const press = createDoubleEscape({ isActive: () => active, isEditorReady: () => ready, onDoubleEscape: () => { stops++; active = false; }, now: () => now });
	const esc = "\x1b";
	const consumed = { consume: true };

	press(esc); now += 500;
	assert.equal(press(esc), undefined, "too slow");
	now += 1_000;
	press(esc);
	assert.equal(press("\x1b[27;1:3u"), undefined, "key release");
	assert.equal(press("\x1b[27;1:2u"), undefined, "held key");
	assert.equal(press("a"), undefined);
	assert.equal(stops, 0);
	ready = false; press(esc); ready = true;
	assert.equal(press(esc), undefined, "a press that closed a menu does not count");
	now += 100;
	assert.deepEqual(press(esc), consumed);
	assert.equal(stops, 1);
	now += 100;
	assert.deepEqual(press(esc), consumed, "third press");
	now += 500;
	assert.equal(press(esc), undefined);
	assert.equal(press(esc), undefined, "Pi keeps its shortcut when nothing is running");
	assert.equal(stops, 1);
});

test("a task cwd sets the child's working directory and must be an existing absolute directory", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-task-cwd-"));
	const project = path.join(dir, "project");
	fs.mkdirSync(project);
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"cwd=" + process.cwd()}]}; process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = { cwd: harnessDir, mode: "print", modelRegistry: { getAvailable: () => [] } };
	try {
		const tool = registeredTool();
		const inProject = await tool.execute("in-project", { tasks: [{ agent: "worker", task: "where", cwd: project }] }, undefined, undefined, ctx);
		assert.match(inProject.content[0].text, new RegExp(`cwd=${fs.realpathSync(project)}`));
		const inherited = await tool.execute("inherited", { tasks: [{ agent: "worker", task: "where" }] }, undefined, undefined, ctx);
		assert.match(inherited.content[0].text, new RegExp(`cwd=${fs.realpathSync(harnessDir)}`));
		await assert.rejects(() => tool.execute("relative", { tasks: [{ agent: "worker", task: "x", cwd: "project" }] }, undefined, undefined, ctx), /cwd.*absolute/i);
		await assert.rejects(() => tool.execute("missing", { tasks: [{ agent: "worker", task: "x", cwd: path.join(dir, "missing") }] }, undefined, undefined, ctx), /cwd.*directory/i);
		const file = path.join(dir, "file.txt");
		fs.writeFileSync(file, "");
		await assert.rejects(() => tool.execute("file", { tasks: [{ agent: "worker", task: "x", cwd: file }] }, undefined, undefined, ctx), /cwd.*directory/i);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("subagents picker closes on shutdown and stale callbacks cannot touch a replacement context", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-picker-shutdown-"));
	const oldPath = process.env.PATH;
	process.env.PATH = `${fakePi(dir, "setTimeout(() => {}, 10000);")}${path.delimiter}${oldPath ?? ""}`;
	const { commands, handlers, tool, messages } = registeredRuntime();
	assert.ok(commands.get("subagents"));
	let invalid = false;
	let staleAccesses = 0;
	let view: any;
	let doneView: any;
	let customCalls = 0;
	let resolveOpened!: () => void;
	const opened = new Promise<void>((resolve) => { resolveOpened = resolve; });
	const ui = {
		notify() { throw new Error("no notification expected"); },
		custom(factory: any) {
			customCalls++;
			return new Promise((resolve) => {
				doneView = resolve;
				view = factory({ terminal: { rows: 24 }, requestRender() {} }, fakeTheme(), { matches: () => false }, resolve);
				assert.ok(view.render(80).join("\n").includes("Inspect auth"));
				resolveOpened();
			});
		},
	};
	const ctx = {
		cwd: harnessDir, mode: "tui", sessionManager: { getSessionId: () => "picker-old" },
		get ui() { if (invalid) { staleAccesses++; throw new Error("stale context"); } return ui; },
	};
	try {
		await handlers.get("session_start")?.[0]?.({}, ctx);
		const receipt = await tool.execute("launch", { tasks: [{ agent: "worker", label: "Inspect auth", task: "wait" }] }, undefined, undefined, ctx);
		const pendingCommand = commands.get("subagents").handler("", ctx);
		await opened;
		await handlers.get("session_shutdown")?.[0]?.({}, ctx);
		invalid = true;
		await pendingCommand;
		doneView(receipt.details.jobId);
		view.handleInput?.("\r");
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(staleAccesses, 0);
		assert.equal(messages.length, 0);
		assert.equal(customCalls, 1);
		const notices: string[] = [];
		const fresh = { cwd: harnessDir, mode: "tui", sessionManager: { getSessionId: () => "picker-new" }, ui: { notify: (text: string) => notices.push(text) } };
		await handlers.get("session_start")?.[0]?.({}, fresh);
		await commands.get("subagents").handler("", fresh);
		assert.match(notices.at(-1)!, /no.*background.*jobs/i);
		await handlers.get("session_shutdown")?.[0]?.({}, fresh);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("session replacement warns without cancelling until committed shutdown", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-async-lifecycle-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `setTimeout(() => {}, 1_000);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	let allow = false;
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "session-life" },
		ui: { confirm: async (_title: string, message: string) => { assert.match(message, /file edits are not undone/i); return allow; }, setWidget() {} },
	};
	try {
		const { tool, handlers } = registeredRuntime();
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const receipt = await tool.execute("life", { tasks: [{ agent: "worker", task: "long" }] }, undefined, undefined, ctx);
		const declined = await handlers.get("session_before_switch")?.[0]?.({ reason: "new" }, ctx);
		assert.deepEqual(declined, { cancel: true });
		assert.match((await tool.execute("still", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx)).content[0].text, /running|queued/i);
		allow = true;
		assert.equal(await handlers.get("session_before_fork")?.[0]?.({ entryId: "abc" }, ctx), undefined);
		assert.match((await tool.execute("still2", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx)).content[0].text, /running|queued/i);
		await handlers.get("session_shutdown")?.[0]?.({ reason: "new" }, ctx);
		await handlers.get("session_shutdown")?.[0]?.({ reason: "new" }, ctx);
		const stopped = await tool.execute("stopped", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx);
		assert.match(stopped.content[0].text, /aborted|terminal/i);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("background completion delivers one goal-attributed follow-up while model cancellation does not", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-async-delivery-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const task=process.argv.at(-1); if(task.includes("long")) setTimeout(()=>{},1_000); else { const text=task.includes("failure")?"":"answer"; const message={role:"assistant",content:text?[{type:"text",text}]:[]}; process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n"); process.exit(task.includes("failure")?1:0); }`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = { cwd: harnessDir, mode: "tui", modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => "delivery-session" }, isIdle: () => true, ui: { setWidget() {} } };
	try {
		const { tool, handlers, messages, renderers } = registeredRuntime();
		await handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const receipt = await tool.execute("deliver", { tasks: [
			{ agent: "worker", label: "First goal", task: "first" },
			{ agent: "scout", label: "Failure goal", task: "failure" },
		] }, undefined, undefined, ctx);
		for (let i = 0; i < 50 && messages.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(messages.length, 1);
		assert.equal(messages[0].message.customType, "minimal-subagent-complete");
		assert.equal(messages[0].message.display, true);
		assert.deepEqual(messages[0].options, { deliverAs: "followUp", triggerTurn: true });
		assert.match(messages[0].message.content, new RegExp(receipt.details.jobId));
		assert.match(messages[0].message.content, /First goal/);
		assert.match(messages[0].message.content, /Failure goal/);
		assert.match(messages[0].message.content, /worker — ok[\s\S]*scout — FAILED/i);
		assert.deepEqual(messages[0].message.details.results.map((item: any) => item.agent), ["worker", "scout"]);
		assert.deepEqual(messages[0].message.details.activities.map((item: any) => item.task), ["first", "failure"]);
		assert.ok(renderers.has("minimal-subagent-complete"));

		const cancelled = await tool.execute("cancelled", { tasks: [{ agent: "worker", task: "long" }] }, undefined, undefined, ctx);
		await tool.execute("cancel", { action: "cancel", id: cancelled.details.jobId }, undefined, undefined, ctx);
		await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(messages.length, 1);
		await handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("collapsed completion renderer leads with each task goal and keeps the job ID secondary", () => {
	const { renderers } = registeredRuntime();
	const renderer = renderers.get("minimal-subagent-complete");
	const theme = { fg: (color: string, text: string) => `[${color}]${text}`, bold: (text: string) => text };
	const first = createActivity("worker", "test/model", { task: "first task", goal: "Test installer on Debian 13" });
	const second = createActivity("scout", "test/model", { task: "second task", goal: "Review OAuth implementation" });
	const rendered = renderer(
		{ details: { jobId: "job-1", state: "terminal", activities: [first, second], results: [{ ok: true }, { ok: false }] } },
		{ expanded: false },
		theme,
	).render(100).join("\n");

	assert.match(rendered, /\[success\]✓[\s\S]*Test installer on Debian 13[\s\S]*\[success\]succeeded/);
	assert.match(rendered, /\[error\]✗[\s\S]*Review OAuth implementation[\s\S]*\[error\]failed/);
	assert.match(rendered, /job-1/);
	assert.ok(rendered.indexOf("Test installer on Debian 13") < rendered.indexOf("job-1"));

	const longGoal = createActivity("worker", "test/model", { task: "long task", goal: "Inspect Unicode completion rendering 界界界 across a narrow terminal" });
	const narrowLines = renderer(
		{ details: { jobId: "job-2", state: "terminal", activities: [longGoal], results: [{ ok: true }] } },
		{ expanded: false },
		theme,
	).render(24);
	assert.equal(narrowLines.length, 2);
	assert.ok(narrowLines.every((line: string) => visibleWidth(line) <= 24));
});

test("completion outcomes distinguish limits, cancellation and diagnostics without hiding them behind long goals", () => {
	const { renderers } = registeredRuntime();
	const renderer = renderers.get("minimal-subagent-complete");
	const cases = [
		{ state: "timed_out", result: { timedOut: true, answer: "partial", error: "timed out" }, expected: /timed out after 30m 0s/, detail: /partial output available/ },
		{ state: "turn_limit", result: { turnLimitExceeded: true }, expected: /turn limit reached \(12\)/ },
		{ state: "aborted", result: { timedOut: true, turnLimitExceeded: true, answer: "handoff" }, expected: /cancelled/, detail: /partial output available/ },
		{ state: "failed", result: { error: "\x1b[2JNo API key\nfull second diagnostic line" }, expected: /failed/, detail: /No API key/ },
		{ state: "timed_out", result: {}, expected: /timed out after 30m 0s/ },
	];
	for (const { state, result, expected, detail } of cases) {
		const activity = createActivity("worker", "test/model", { task: "full task", goal: "Review authentication ".repeat(20), startedAt: 1000, endedAt: 1801000, maxTurns: 12 });
		activity.state = state;
		const input = { content: "unchanged", details: { jobId: "outcome-job", activities: [activity], results: [{ ok: false, ...result }] } };
		const before = structuredClone(input);
		const component = renderer(input, { expanded: false }, fakeTheme());
		const lines = component.render(60);
		assert.match(lines[0], expected);
		if (detail) assert.match(lines[1], detail);
		else assert.doesNotMatch(lines.join("\n"), /partial output/);
		assert.doesNotMatch(lines.join("\n"), /\x1b\[2J|full second/);
		for (const width of [1, 12, 60]) assert.ok(component.render(width).every((line: string) => visibleWidth(line) <= width));
		assert.deepEqual(input, before, "presentation never rewrites stored results");
		if (state === "failed") assert.match(renderer(input, { expanded: true }, fakeTheme()).render(100).join("\n"), /full second diagnostic line/);
	}
	const legacy = { details: { jobId: "legacy", activities: [{ ...createActivity("worker"), state: "timed_out" }] } };
	const text = renderer(legacy, { expanded: false }, fakeTheme()).render(100).join("\n");
	assert.match(text, /timed out/);
	assert.doesNotMatch(text, /after|NaN|undefined/);
});

test("partial generic failures keep their diagnostic visible on narrow completion cards", () => {
	const renderer = registeredRuntime().renderers.get("minimal-subagent-complete");
	const activity = createActivity("worker", "test/model", { goal: "Inspect authentication" });
	activity.state = "failed";
	const result = { ok: false, answer: "A useful partial answer", inlineAnswer: "A useful partial answer", error: "\x1b[2JNo API key\nlong secondary diagnostic", activity };
	const message = { details: { jobId: "partial-failure", activities: [activity], results: [result] } };
	const component = renderer(message, { expanded: false }, fakeTheme());
	for (const width of [24, 32]) {
		const lines = component.render(width);
		assert.match(lines[1], /No API key/);
		assert.ok(lines.every((line: string) => visibleWidth(line) <= width));
		assert.doesNotMatch(lines.join("\n"), /\x1b\[2J|secondary diagnostic/);
	}
	assert.match(component.render(100).join("\n"), /No API key.*partial output available/);
	assert.equal(result.error, "\x1b[2JNo API key\nlong secondary diagnostic");
});

test("cancelled cards and completions use neutral presentation even when limit flags overlap", () => {
	const activity = createActivity("worker");
	activity.state = "aborted";
	const colors: string[] = [];
	const theme = { fg: (color: string, text: string) => { colors.push(color); return text; }, bold: (text: string) => text };
	const rows = new SubagentStatusComponent(buildStatusRows([activity]), undefined, theme).render(100);
	assert.match(rows[0], /cancelled/);
	assert.doesNotMatch(rows[0], /✗|aborted/);
	assert.ok(!colors.includes("error"));
	colors.length = 0;
	const renderer = registeredRuntime().renderers.get("minimal-subagent-complete");
	const text = renderer({ details: { activities: [activity], results: [{ ok: false, timedOut: true }] } }, { expanded: false }, theme).render(100).join("\n");
	assert.match(text, /cancelled/);
	assert.doesNotMatch(text, /timed out|✗/);
	assert.ok(!colors.includes("error"));
});

test("busy completions wait for agent settlement and shutdown wins the deferred delivery race", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-pending-delivery-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"done"}]}; setTimeout(()=>process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n"),20);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	let idle = false;
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "pending-session" },
		isIdle: () => idle,
		ui: { setWidget() {} },
	};
	try {
		const escaped = registeredRuntime();
		await escaped.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const retained = await escaped.tool.execute("escape", { tasks: [{ agent: "worker", task: "complete while busy" }] }, undefined, undefined, ctx);
		let retainedStatus = "";
		for (let i = 0; i < 100; i++) {
			retainedStatus = (await escaped.tool.execute("status", { action: "status", id: retained.details.jobId }, undefined, undefined, ctx)).content[0].text;
			if (/terminal/i.test(retainedStatus)) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.equal(escaped.messages.length, 0);
		assert.match(retainedStatus, /terminal/i);
		idle = true;
		await escaped.handlers.get("agent_settled")?.[0]?.({}, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(escaped.messages.length, 1);
		await escaped.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);

		idle = false;
		const replaced = registeredRuntime();
		await replaced.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const pending = await replaced.tool.execute("replace", { tasks: [{ agent: "worker", task: "pending before replacement" }] }, undefined, undefined, ctx);
		let pendingStatus = "";
		for (let i = 0; i < 100; i++) {
			pendingStatus = (await replaced.tool.execute("status", { action: "status", id: pending.details.jobId }, undefined, undefined, ctx)).content[0].text;
			if (/terminal/i.test(pendingStatus)) break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.match(pendingStatus, /terminal/i);
		assert.equal(replaced.messages.length, 0);
		idle = true;
		await replaced.handlers.get("agent_settled")?.[0]?.({}, ctx);
		await replaced.handlers.get("session_shutdown")?.[0]?.({ reason: "new" }, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(replaced.messages.length, 0);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a ready completion backlog triggers one parent turn while later completions trigger immediately", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-delivery-batch-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"done"}]}; process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	let idle = false;
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "batch-session" },
		isIdle: () => idle,
		ui: { setWidget() {} },
	};
	try {
		const runtime = registeredRuntime();
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const first = await runtime.tool.execute("first", { tasks: [{ agent: "worker", task: "first queued completion" }] }, undefined, undefined, ctx);
		const second = await runtime.tool.execute("second", { tasks: [{ agent: "worker", task: "second queued completion" }] }, undefined, undefined, ctx);
		for (const receipt of [first, second]) {
			let status = "";
			for (let i = 0; i < 100; i++) {
				status = (await runtime.tool.execute("status", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx)).content[0].text;
				if (/terminal/i.test(status)) break;
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.match(status, /terminal/i);
		}
		assert.equal(runtime.messages.length, 0);

		idle = true;
		await runtime.handlers.get("agent_settled")?.[0]?.({}, ctx);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(runtime.messages.length, 2);
		assert.deepEqual(runtime.messages.map((entry) => entry.options), [
			{ deliverAs: "followUp", triggerTurn: false },
			{ deliverAs: "followUp", triggerTurn: true },
		]);

		await runtime.tool.execute("later", { tasks: [{ agent: "worker", task: "later completion" }] }, undefined, undefined, ctx);
		for (let i = 0; i < 100 && runtime.messages.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(runtime.messages.length, 3);
		assert.deepEqual(runtime.messages[2].options, { deliverAs: "followUp", triggerTurn: true });
		await runtime.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an accepted background job ignores its tool signal but old-owner shutdown suppresses delivery", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-async-owner-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message={role:"assistant",content:[{type:"text",text:"done"}]}; setTimeout(()=>process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n"),60);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = { cwd: harnessDir, mode: "tui", modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => "owner-session" }, isIdle: () => true, ui: { setWidget() {} } };
	try {
		const first = registeredRuntime();
		await first.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		const controller = new AbortController();
		const receipt = await first.tool.execute("survive", { tasks: [{ agent: "worker", task: "survive" }] }, controller.signal, undefined, ctx);
		controller.abort();
		for (let i = 0; i < 50 && first.messages.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(first.messages.length, 1);
		assert.match((await first.tool.execute("status", { action: "status", id: receipt.details.jobId }, undefined, undefined, ctx)).content[0].text, /terminal/i);

		const old = await first.tool.execute("old", { tasks: [{ agent: "worker", task: "survive" }] }, undefined, undefined, ctx);
		await first.handlers.get("session_shutdown")?.[0]?.({ reason: "reload" }, ctx);
		await first.handlers.get("session_start")?.[0]?.({ reason: "reload" }, ctx);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(first.messages.length, 1);
		await assert.rejects(() => first.tool.execute("gone", { action: "status", id: old.details.jobId }, undefined, undefined, ctx), /Unknown/);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function widgetJob(id: string, states: Array<"queued" | "running" | "done">) {
	return {
		id,
		runDir: `/tmp/${id}`,
		background: true,
		state: states.every((state) => state === "done") ? "terminal" : states.includes("running") ? "running" : "queued",
		cancelRequested: false,
		activities: states.map((state, index) => {
			const activity = createActivity(`worker-${index}\x1b[2J`, "test/model", { task: `task ${index}`, goal: `goal ${index}` });
			activity.state = state;
			activity.current = state;
			activity.recent = [state];
			if (state === "running") {
				activity.startedAt = Date.now() - 2_000;
				activity.deadlineAt = Date.now() + 10_000;
			}
			return activity;
		}),
	};
}

test("background widget mounts once, repaints in place, bounds cards, and unmounts when empty", { concurrency: false }, () => {
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const clocks: Array<{ callback: () => void; cleared: boolean; unref(): void }> = [];
	(globalThis as any).setInterval = (callback: () => void, delay: number) => {
		assert.equal(delay, 1_000);
		const clock = { callback, cleared: false, unref() {} };
		clocks.push(clock);
		return clock;
	};
	(globalThis as any).clearInterval = (clock: { cleared: boolean }) => { clock.cleared = true; };
	const widgets: any[] = [];
	try {
		const manager = new BackgroundUI({ setWidget: (...args: any[]) => widgets.push(args) });
		manager.update([widgetJob("job-one", ["running", "running", "running"]), widgetJob("job-two", ["queued"])]);
		assert.equal(widgets.length, 1);
		assert.equal(widgets[0][0], "minimal-subagent-background");
		assert.equal(clocks.length, 1);
		let renders = 0;
		const component = widgets[0][1]({ requestRender: () => { renders++; } }, fakeTheme());
		const lines = component.render(36);
		assert.equal(lines.length, 14);
		assert.match(lines[0], /^Background · 3 run · 1 queued/);
		assert.equal(lines.filter((line: string) => line.includes("job-one")).length, 1);
		assert.equal(lines.some((line: string) => line.includes("job-two")), false);
		assert.ok(lines.every((line: string) => visibleWidth(line) <= 36));
		assert.ok(lines.every((line: string) => !line.includes("\x1b[2J")));
		manager.update([widgetJob("job-one", ["done", "running"]), widgetJob("job-two", ["queued"])]);
		assert.equal(widgets.length, 1);
		assert.ok(renders > 0);
		const beforeClock = renders;
		clocks[0].callback();
		assert.equal(renders, beforeClock + 1);
		manager.update([]);
		assert.equal(widgets.length, 2);
		assert.equal(widgets[1][1], undefined);
		assert.equal(clocks[0].cleared, true);
		const afterUnmount = renders;
		manager.update([widgetJob("late", ["running"])]);
		manager.dispose();
		manager.update([widgetJob("ignored", ["running"])]);
		assert.equal(renders, afterUnmount);
		assert.equal(clocks[1].cleared, true);
	} finally {
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
	}
});

test("background widget groups displayed cards under one header per job", () => {
	const widgets: any[] = [];
	const manager = new BackgroundUI({ setWidget: (...args: any[]) => widgets.push(args) });
	manager.update([widgetJob("job-one", ["running"]), widgetJob("job-two", ["running"])]);
	const component = widgets[0][1]({ requestRender() {} }, fakeTheme());
	const lines = component.render(80);

	assert.equal(lines[0], "Background · 2 run · 0 queued · esc esc to stop");
	assert.equal(lines.filter((line: string) => line.includes("job-one")).length, 1);
	assert.equal(lines.filter((line: string) => line.includes("job-two")).length, 1);
	const firstHeader = lines.findIndex((line: string) => line.includes("job-one"));
	const firstCard = lines.findIndex((line: string) => line.includes("worker-0"));
	const secondHeader = lines.findIndex((line: string) => line.includes("job-two"));
	const secondCard = lines.findIndex((line: string, index: number) => index > firstCard && line.includes("worker-0"));
	assert.ok(firstHeader < firstCard && firstCard < secondHeader && secondHeader < secondCard);
	assert.equal(lines.length, 15);
	manager.dispose();
});

test("background progress keeps repainting the mounted widget after the receipt without tool updates", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-widget-wire-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const emit=(x)=>process.stdout.write(JSON.stringify(x)+"\\n"); setTimeout(()=>emit({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"Progress: halfway; finishing"}]}}),40); setTimeout(()=>emit({type:"agent_end",messages:[{role:"assistant",content:[{type:"text",text:"done"}]}]}),140);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const widgets: any[] = [];
	const messages: any[] = [];
	let toolUpdates = 0;
	const ctx = {
		cwd: harnessDir,
		mode: "tui",
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "widget-session" },
		ui: { setWidget: (...args: any[]) => widgets.push(args) },
	};
	try {
		const runtime = registeredRuntime();
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		(ctx as any).isIdle = () => true;
		const receipt = await runtime.tool.execute("widget", { tasks: [{ agent: "worker", task: "widget work" }] }, undefined, () => { toolUpdates++; }, ctx);
		assert.match(receipt.content[0].text, /background/i);
		assert.equal(widgets.length, 1);
		let renders = 0;
		widgets[0][1]({ requestRender: () => { renders++; } }, fakeTheme());
		await new Promise((resolve) => setTimeout(resolve, 80));
		assert.ok(renders > 0);
		assert.equal(widgets.length, 1);
		assert.equal(toolUpdates, 0);
		for (let i = 0; i < 30 && runtime.messages.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
		messages.push(...runtime.messages);
		assert.equal(messages.length, 1);
		assert.equal(widgets.length, 2);
		assert.equal(widgets[1][1], undefined);
		await runtime.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("queued widget cards appear only when no child is running and narrow rendering stays bounded", () => {
	const widgets: any[] = [];
	const manager = new BackgroundUI({ setWidget: (...args: any[]) => widgets.push(args) });
	manager.update([widgetJob("queued-a", ["queued", "queued", "queued"])]);
	const component = widgets[0][1]({ requestRender() {} }, fakeTheme());
	const lines = component.render(9);
	assert.equal(lines.length, 14);
	assert.ok(lines.every((line: string) => visibleWidth(line) <= 9));
	manager.dispose();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("RPC status lines are compact, sanitized, and bounded", () => {
	const first = widgetJob("job-one", ["running", "done"]);
	first.activities[0].reported = "mapped the auth flow; next checking refresh tokens";
	first.activities[0].recent = ["thinking", "bash go test ./auth", "bash finished", "thinking"];
	const lines = rpcStatusLines([first, widgetJob("job-two", ["queued"])]);
	assert.deepEqual(lines, [
		"Background · 1 running · 1 queued",
		"● goal 0 · 2s",
		"  mapped the auth flow; next checking refresh tokens",
		"  ↳ bash go test ./auth",
	]);

	// No report or real step yet: the goal line alone.
	const fresh = widgetJob("fresh", ["running"]);
	fresh.activities[0].recent = ["queued", "started", "thinking"];
	assert.deepEqual(rpcStatusLines([fresh]), ["Background · 1 running", "● goal 0 · 2s"]);

	// Failed or finished markers are not steps; the command before them is.
	const failed = widgetJob("failed", ["running"]);
	failed.activities[0].recent = ["read src/a.ts", "read failed", "writing response"];
	assert.equal(rpcStatusLines([failed]).at(-1), "  ↳ read src/a.ts");

	const queuedOnly = rpcStatusLines([widgetJob("waiting", ["queued", "queued"])]);
	assert.deepEqual(queuedOnly, ["Background · 2 queued", "○ goal 0 · queued", "○ goal 1 · queued"]);

	const crowded = rpcStatusLines([widgetJob("big", ["running", "running", "running", "running", "running", "running"])]);
	assert.equal(crowded.filter((line: string) => line.startsWith("● ")).length, 4);
	assert.equal(crowded.at(-1), "+2 more running");

	const noisy = widgetJob("noisy", ["running"]);
	noisy.activities[0].goal = "goal\x1b[2J\nwith newline";
	noisy.activities[0].reported = "x".repeat(400);
	noisy.activities[0].recent = ["bash \x1b]0;title\x07echo hi"];
	const noisyLines = rpcStatusLines([noisy]);
	assert.equal(noisyLines[1], "● goal with newline · 2s");
	assert.equal(noisyLines[3], "  ↳ bash echo hi");
	assert.ok(noisyLines.every((line: string) => [...line].length <= 160 && !/[\u0000-\u001f]/.test(line)));
});

test("RPC status widget publishes immediately, coalesces bursts, refreshes timing, and clears when idle", { concurrency: false }, async () => {
	const widgets: any[][] = [];
	let jobs = [widgetJob("job-one", ["running"])];
	const widget = new RpcStatusWidget({ setWidget: (...args: any[]) => widgets.push(args) }, () => jobs, { intervalMs: 40, refreshMs: 150 });
	try {
		widget.changed();
		assert.equal(widgets.length, 1);
		assert.equal(widgets[0][0], "minimal-subagent-background");
		assert.ok(Array.isArray(widgets[0][1]));
		assert.equal(widgets[0][1][0], "Background · 1 running");

		for (let i = 0; i < 20; i++) widget.changed();
		assert.equal(widgets.length, 1);
		await sleep(70);
		assert.equal(widgets.length, 2);

		await sleep(200);
		assert.ok(widgets.length >= 3, "timing refresh during silence");
		assert.ok(widgets.every((args) => Array.isArray(args[1])));

		jobs = [];
		widget.changed();
		assert.equal(widgets.at(-1)![1], undefined);
		const cleared = widgets.length;
		await sleep(200);
		assert.equal(widgets.length, cleared, "no refresh after clearing");

		widget.changed();
		assert.equal(widgets.length, cleared, "clearing twice sends nothing");
		jobs = [widgetJob("late", ["running"])];
		widget.changed();
		await sleep(70);
		assert.equal(widgets.length, cleared + 1, "new work reopens the widget within one interval");
		assert.deepEqual(widgets.at(-1)![1], ["Background · 1 running", "● goal 0 · 2s", "  ↳ running"]);
	} finally {
		widget.dispose();
	}
	const disposed = widgets.length;
	assert.equal(widgets.at(-1)![1], undefined);
	widget.changed();
	await sleep(60);
	assert.equal(widgets.length, disposed);
});

test("a throwing RPC UI never escapes the status widget", () => {
	let calls = 0;
	let jobs = [widgetJob("job-one", ["running"])];
	const widget = new RpcStatusWidget({ setWidget: () => { calls++; throw new Error("closed"); } }, () => jobs, { intervalMs: 0, refreshMs: 60_000 });
	assert.doesNotThrow(() => widget.changed());
	jobs = [];
	assert.doesNotThrow(() => widget.changed());
	assert.doesNotThrow(() => widget.dispose());
	assert.equal(calls, 2);
});

test("RPC sessions publish background progress as widget lines and clear them on completion", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-rpc-widget-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const emit=(x)=>process.stdout.write(JSON.stringify(x)+"\\n"); setTimeout(()=>emit({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"Progress: halfway; finishing"}]}}),40); setTimeout(()=>emit({type:"agent_end",messages:[{role:"assistant",content:[{type:"text",text:"done"}]}]}),1300);`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const widgets: any[][] = [];
	const ctx: any = {
		cwd: harnessDir,
		mode: "rpc",
		hasUI: true,
		modelRegistry: { getAvailable: () => [] },
		sessionManager: { getSessionId: () => "rpc-widget-session" },
		ui: { setWidget: (...args: any[]) => widgets.push(args), notify() {} },
	};
	try {
		const runtime = registeredRuntime();
		let clearedBeforeCompletion: boolean | undefined;
		const push = runtime.messages.push.bind(runtime.messages);
		runtime.messages.push = (...items: any[]) => {
			clearedBeforeCompletion = widgets.length > 0 && widgets.at(-1)![1] === undefined;
			return push(...items);
		};
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		ctx.isIdle = () => true;
		const receipt = await runtime.tool.execute("rpc-widget", { async: true, tasks: [{ agent: "worker", task: "rpc work", label: "RPC goal" }] }, undefined, undefined, ctx);
		assert.match(receipt.content[0].text, /background/i);
		for (let i = 0; i < 150 && !widgets.some((args) => args[1]?.includes("  halfway; finishing")); i++) await sleep(10);
		const progress = widgets.find((args) => args[1]?.includes("  halfway; finishing"));
		assert.ok(progress, `no progress frame in ${JSON.stringify(widgets)}`);
		assert.match(progress[1][1], /^● RPC goal · \d+s$/);
		assert.ok(progress[1].every((line: unknown) => typeof line === "string"));
		for (let i = 0; i < 300 && runtime.messages.length === 0; i++) await sleep(10);
		assert.equal(runtime.messages.length, 1);
		assert.equal(clearedBeforeCompletion, true, "widget cleared before the completion message");
		assert.equal(widgets.at(-1)![1], undefined);
		await runtime.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
	} finally {
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("print and UI-less sessions never publish a status widget", { concurrency: false }, async () => {
	for (const ctxMode of [{ mode: "print", hasUI: false }, { mode: "rpc", hasUI: false }, { mode: "json", hasUI: false }]) {
		const widgets: any[] = [];
		const runtime = registeredRuntime();
		const ctx = { cwd: harnessDir, ...ctxMode, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => "quiet" }, ui: { setWidget: (...args: any[]) => widgets.push(args) } };
		await runtime.handlers.get("session_start")?.[0]?.({ reason: "startup" }, ctx);
		await runtime.handlers.get("session_shutdown")?.[0]?.({ reason: "quit" }, ctx);
		assert.equal(widgets.length, 0, ctxMode.mode);
	}
});

test("persisted parents allocate private, distinct child session paths; ephemeral parents do not", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-index-test-"));
	const oldPath = process.env.PATH;
	const binDir = fakePi(dir, `const message = {role:"assistant",content:[{type:"text",text:JSON.stringify(process.argv.slice(2))}]};
	process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]}) + "\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const runDirs: string[] = [];
	try {
		const tool = registeredTool();
		const parentPath = path.join(dir, "sessions", "parent.jsonl"); // The parent may not exist on disk yet.
		const persistent = await tool.execute("call-persistent", {
			async: false,
			tasks: [{ agent: "scout", task: "one" }, { agent: "scout", task: "two" }],
		}, undefined, undefined, { cwd: dir, mode: "print", sessionManager: { getSessionFile: () => parentPath } });
		runDirs.push(persistent.details.runDir);
		const sessions = persistent.details.results.map((item: any) => item.sessionPath);
		assert.equal(new Set(sessions).size, 2);
		for (const [index, item] of persistent.details.results.entries()) {
			assert.equal(item.ok, true);
			assert.equal(item.sessionPath, path.join(dir, "sessions", "parent.jsonl.pi-minimal-subagent", path.basename(persistent.details.runDir), `${index + 1}-scout.jsonl`));
			assert.equal(fs.statSync(path.dirname(item.sessionPath)).mode & 0o777, 0o700);
			assert.equal(fs.existsSync(item.sessionPath), false); // A path is allocated; Pi creates its file on first saved message.
			const args = JSON.parse(item.answer);
			assert.equal(args[args.indexOf("--session") + 1], item.sessionPath);
			assert.equal(args.includes("--no-session"), false);
		}
		for (const filename of ["parent-no-extension", "parent.data"]) {
			const nonstandardParent = path.join(dir, "sessions", filename);
			fs.writeFileSync(nonstandardParent, "existing parent session");
			const result = await tool.execute(`call-${filename}`, {
				async: false, tasks: [{ agent: "scout", task: "four" }],
			}, undefined, undefined, { cwd: dir, mode: "print", sessionManager: { getSessionFile: () => nonstandardParent } });
			runDirs.push(result.details.runDir);
			assert.equal(result.details.results[0].ok, true);
			assert.equal(result.details.results[0].sessionPath, path.join(dir, "sessions", `${filename}.pi-minimal-subagent`, path.basename(result.details.runDir), "1-scout.jsonl"));
		}
		const ephemeral = await tool.execute("call-ephemeral", {
			async: false, tasks: [{ agent: "scout", task: "three" }],
		}, undefined, undefined, { cwd: dir, mode: "print", sessionManager: { getSessionFile: () => undefined } });
		runDirs.push(ephemeral.details.runDir);
		assert.equal(ephemeral.details.results[0].sessionPath, undefined);
		assert.equal(JSON.parse(ephemeral.details.results[0].answer).includes("--no-session"), true);
	} finally {
		process.env.PATH = oldPath;
		for (const runDir of runDirs) fs.rmSync(runDir, { recursive: true, force: true });
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("tool wiring preserves labeled task metadata, refreshes the clock, and clears its timer", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-index-test-"));
	const oldPath = process.env.PATH;
	const realSetInterval = globalThis.setInterval;
	const realClearInterval = globalThis.clearInterval;
	const intervalHandles: Array<{ callback: () => void; cleared: boolean; unref: () => void }> = [];
	const binDir = fakePi(
		dir,
		`const task = process.argv.at(-1);
		if (task.includes("error path")) {
			process.stderr.write("fake failure");
			process.exit(1);
		} else if (task.includes("abort path")) {
			setTimeout(() => {}, 1_000);
		} else {
			const emit = (x) => process.stdout.write(JSON.stringify(x) + "\\n");
			setTimeout(() => {
				const message = {role:"assistant",content:[{type:"text",text:"Progress: inspected code; finishing"}]};
				emit({type:"message_end",message});
				emit({type:"agent_end",messages:[message]});
			}, 500);
		}`,
	);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	(globalThis as any).setInterval = (callback: () => void, delay: number) => {
		assert.equal(delay, 1_000);
		const handle = { callback, cleared: false, unref() {} };
		intervalHandles.push(handle);
		return handle;
	};
	(globalThis as any).clearInterval = (handle: { cleared: boolean }) => { handle.cleared = true; };

	const updates: any[] = [];
	try {
		const tool = registeredTool();
		const execution = tool.execute(
			"call-1",
			{ tasks: [{ agent: "worker", label: "Implement refresh tokens", task: "Full task\nwith details" }] },
			undefined,
			(update: any) => updates.push(update),
			{ cwd: dir },
		);
		await new Promise((resolve) => setTimeout(resolve, 180));
		assert.equal(intervalHandles.length, 1);
		const updatesBeforeClock = updates.length;
		intervalHandles[0].callback();
		await new Promise((resolve) => setTimeout(resolve, 170));
		assert.ok(updates.length > updatesBeforeClock);
		const result = await execution;

		assert.equal(intervalHandles[0].cleared, true);
		assert.ok(updates.length >= 2);
		assert.ok(updates.every((update) => update.content[0].text.startsWith("Subagents:")));
		assert.ok(updates.every((update) => !update.content[0].text.includes("Progress:")));
		const activity = result.details.activities[0];
		assert.equal(activity.task, "Full task\nwith details");
		assert.equal(activity.goal, "Implement refresh tokens");
		assert.equal(activity.reported, "inspected code; finishing");

		await tool.execute(
			"call-2",
			{ tasks: [{ agent: "worker", task: "error path" }] },
			undefined,
			undefined,
			{ cwd: dir },
		);
		assert.equal(intervalHandles[1].cleared, true);

		const controller = new AbortController();
		const aborted = tool.execute(
			"call-3",
			{ tasks: [{ agent: "worker", task: "abort path" }] },
			controller.signal,
			undefined,
			{ cwd: dir },
		);
		setTimeout(() => controller.abort(), 30);
		await aborted;
		assert.equal(intervalHandles[2].cleared, true);
	} finally {
		globalThis.setInterval = realSetInterval;
		globalThis.clearInterval = realClearInterval;
		process.env.PATH = oldPath;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an append-prompt file named by the environment is added to every child's system prompt", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-append-prompt-"));
	const rules = path.join(dir, "rules.md");
	fs.writeFileSync(rules, "HOST RULE: never write to /memory.\n");
	const oldPath = process.env.PATH;
	const oldPrompt = process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT;
	const binDir = fakePi(dir, `const fs = require("node:fs");
		const args = process.argv.slice(2);
		const flag = args.findIndex((arg) => arg === "--append-system-prompt" || arg === "--system-prompt");
		const prompt = flag >= 0 ? args[flag] + "\\n" + fs.readFileSync(args[flag + 1], "utf8") : "no prompt flag";
		const message = {role:"assistant",content:[{type:"text",text:prompt}]};
		process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = { cwd: harnessDir, mode: "print", modelRegistry: { getAvailable: () => [] } };
	try {
		const tool = registeredTool();
		delete process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT;
		const plain = await tool.execute("plain", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx);
		assert.match(plain.content[0].text, /--append-system-prompt\nYou are an implementation subagent/);
		assert.doesNotMatch(plain.content[0].text, /HOST RULE/);

		process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT = rules;
		const withRules = await tool.execute("rules", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx);
		assert.match(withRules.content[0].text, /--append-system-prompt\nYou are an implementation subagent[\s\S]*\n\nHOST RULE: never write to \/memory\./);

		process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT = "rules.md";
		await assert.rejects(() => tool.execute("relative", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx), /PI_MINIMAL_SUBAGENT_APPEND_PROMPT.*absolute/);
		process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT = path.join(dir, "missing.md");
		await assert.rejects(() => tool.execute("missing", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx), /PI_MINIMAL_SUBAGENT_APPEND_PROMPT.*missing\.md/);
	} finally {
		process.env.PATH = oldPath;
		if (oldPrompt === undefined) delete process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT;
		else process.env.PI_MINIMAL_SUBAGENT_APPEND_PROMPT = oldPrompt;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("host extensions named by the environment are loaded by every child", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-child-extensions-"));
	const oldPath = process.env.PATH;
	const oldExtensions = process.env.PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS;
	const binDir = fakePi(dir, `const args = process.argv.slice(2);
		const loaded = args.flatMap((arg, i) => arg === "--extension" ? [args[i + 1]] : []);
		const message = {role:"assistant",content:[{type:"text",text:"extensions=" + loaded.join(",")}]};
		process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = { cwd: harnessDir, mode: "print", modelRegistry: { getAvailable: () => [] } };
	try {
		const tool = registeredTool();
		delete process.env.PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS;
		const plain = await tool.execute("plain", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx);
		assert.match(plain.content[0].text, /extensions=(\n|$)/);

		process.env.PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS = "/opt/host/web.ts:/opt/host/other.ts";
		const withHost = await tool.execute("host", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx);
		assert.match(withHost.content[0].text, /extensions=\/opt\/host\/web\.ts,\/opt\/host\/other\.ts/);

		process.env.PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS = "/opt/host/web.ts:relative.ts";
		await assert.rejects(() => tool.execute("relative", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx), /PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS.*absolute.*relative\.ts/);
	} finally {
		process.env.PATH = oldPath;
		if (oldExtensions === undefined) delete process.env.PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS;
		else process.env.PI_MINIMAL_SUBAGENT_CHILD_EXTENSIONS = oldExtensions;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("host tools named by the environment join an agent's tool allowlist", { concurrency: false }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-minsub-child-tools-"));
	const oldPath = process.env.PATH;
	const oldTools = process.env.PI_MINIMAL_SUBAGENT_CHILD_TOOLS;
	const binDir = fakePi(dir, `const args = process.argv.slice(2);
		const at = args.indexOf("--tools");
		const message = {role:"assistant",content:[{type:"text",text:"tools=" + (at < 0 ? "(default)" : args[at + 1])}]};
		process.stdout.write(JSON.stringify({type:"agent_end",messages:[message]})+"\\n");`);
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	const ctx = { cwd: harnessDir, mode: "print", modelRegistry: { getAvailable: () => [] } };
	try {
		const tool = registeredTool();
		delete process.env.PI_MINIMAL_SUBAGENT_CHILD_TOOLS;
		const plain = await tool.execute("plain", { tasks: [{ agent: "scout", task: "x" }] }, undefined, undefined, ctx);
		assert.match(plain.content[0].text, /tools=read,grep,find,ls,bash(\n|$)/);

		process.env.PI_MINIMAL_SUBAGENT_CHILD_TOOLS = " web_search, web_fetch ,,bash";
		const allowlisted = await tool.execute("allowlisted", { tasks: [{ agent: "scout", task: "x" }] }, undefined, undefined, ctx);
		assert.match(allowlisted.content[0].text, /tools=read,grep,find,ls,bash,web_search,web_fetch(\n|$)/);

		// Agents without an allowlist keep pi's default selection, which already includes extension tools.
		const unrestricted = await tool.execute("unrestricted", { tasks: [{ agent: "worker", task: "x" }] }, undefined, undefined, ctx);
		assert.match(unrestricted.content[0].text, /tools=\(default\)/);

		process.env.PI_MINIMAL_SUBAGENT_CHILD_TOOLS = "web search";
		await assert.rejects(() => tool.execute("bad", { tasks: [{ agent: "scout", task: "x" }] }, undefined, undefined, ctx), /PI_MINIMAL_SUBAGENT_CHILD_TOOLS.*web search/);
	} finally {
		process.env.PATH = oldPath;
		if (oldTools === undefined) delete process.env.PI_MINIMAL_SUBAGENT_CHILD_TOOLS;
		else process.env.PI_MINIMAL_SUBAGENT_CHILD_TOOLS = oldTools;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
