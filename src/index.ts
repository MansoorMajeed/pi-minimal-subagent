/**
 * pi-minimal-subagent — one tool that fans out N child `pi` agents in parallel,
 * streams compact activity inline and returns aggregated results.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, getAgentDir, truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { createActivity, displayGoal, sanitizeTerminalText, type ChildActivity } from "./activity.ts";
import { discoverAgents, type AgentConfig } from "./agents.ts";
import { BackgroundUI, RpcStatusWidget, rpcStatusLines } from "./background-ui.ts";
import { isMinimalSubagentChild } from "./child-boundary.ts";
import { loadChildAppendPrompt, loadChildExtensions, loadChildTools, withAppendPrompt, withHostTools } from "./child-prompt.ts";
import { createDoubleEscape } from "./double-escape.ts";
import { JobRegistry, type JobHandle, type JobSnapshot } from "./jobs.ts";
import { showJobPicker } from "./job-ui.ts";
import { loadModelGuide, searchModels } from "./model-guidance.ts";
import { summarize } from "./result-summary.ts";
import type { SubagentResult } from "./spawn.ts";
import { expandedTaskText, SubagentStatusComponent } from "./status-render.ts";
import { activityTimingText, buildStatusRows, completionOutcome, singleLineStatusText } from "./status-layout.ts";

export { BackgroundUI, RpcStatusWidget, rpcStatusLines, SubagentStatusComponent };

const MAX_TASKS = 8;

const tuiParams = {
	action: Type.Optional(
		Type.String({ description: "'list': agents/guidance. 'models': model search. 'status'/'cancel': exact-ID background controls. Omit to run tasks." }),
	),
	query: Type.Optional(Type.String({ description: "Required for 'models': name or provider/model ID substring (e.g. 'luna'); at most 50 matches.", minLength: 1 })),
	id: Type.Optional(Type.String({ description: "Exact background job ID for status or cancel." })),
	tasks: Type.Optional(
		Type.Array(
			Type.Object({
				agent: Type.String({ description: "Agent name (e.g. scout, reviewer, planner, oracle, worker)" }),
				task: Type.String({ description: "Concrete instruction for this subagent" }),
				label: Type.Optional(Type.String({ description: "Concise display goal (e.g. 'Implement refresh-token rotation')" })),
				model: Type.Optional(Type.String({ description: "Override model (e.g. 'anthropic/claude-sonnet-4')" })),
				cwd: Type.Optional(Type.String({ description: "Absolute working directory for this child (e.g. a project checkout or worktree). Defaults to the parent's cwd." })),
			}),
			{ description: "One entry per subagent. Multiple entries run concurrently.", minItems: 1, maxItems: MAX_TASKS },
		),
	),
};
const TuiToolParams = Type.Object(tuiParams);
const ToolParams = Type.Object({
	...tuiParams,
	async: Type.Optional(Type.Boolean({ description: "Background execution, RPC mode only. Defaults to false, which blocks until every child finishes." })),
});

function slug(s: string): string {
	return s.replace(/[^\w.-]/g, "_").slice(0, 40);
}

interface SubagentDetails {
	runDir: string;
	jobId?: string;
	state?: string;
	statusSnapshot?: boolean;
	backgroundReceipt?: boolean;
	activities: ChildActivity[];
	results?: SubagentResult[];
}

function boundedText(text: string): string {
	const notice = "\nOutput truncated to fit 50KB/2000 lines.";
	const bounded = truncateHead(text, { maxBytes: DEFAULT_MAX_BYTES - Buffer.byteLength(notice), maxLines: DEFAULT_MAX_LINES - 1 });
	return bounded.content + (bounded.truncated ? notice : "");
}

function jobStatusText(snapshot: ReturnType<JobHandle["snapshot"]>): string {
	const header = `Job ${snapshot.id} — ${snapshot.state}`;
	const now = Date.now();
	const lines = snapshot.activities.map((activity, index) => {
		const progress = activity.reported ?? activity.current;
		return `[${index + 1}] ${activity.agent} — ${activity.state} — ${activity.goal}${progress ? ` — ${progress}` : ""} — ${activityTimingText(activity, now)}`;
	});
	const status = [header, ...lines, `Artifacts: ${snapshot.runDir}`].join("\n");
	return snapshot.results ? `${status}\n\n${summarize(snapshot.results)}` : status;
}

const NO_ACTIVE_JOBS = "No active background subagent jobs.";

export default function minimalSubagentExtension(pi: ExtensionAPI) {
	if (isMinimalSubagentChild()) return;

	let jobs = new JobRegistry();
	const activeJobsText = () => {
		const active = jobs.listActiveBackground();
		return boundedText(active.length ? active.map(jobStatusText).join("\n\n") : NO_ACTIVE_JOBS);
	};
	let generation = 0;
	let runtimeAlive = false;
	let commandUIAbort = new AbortController();
	let sessionId: string | undefined;
	let completionSubmitted = new Set<string>();
	let deliveryErrors = new Map<string, string>();
	type PendingDelivery = {
		jobs: JobRegistry;
		generation: number;
		sessionId: string | undefined;
		handle: JobHandle;
		results: SubagentResult[];
		runDir: string;
	};
	let pendingDeliveries = new Map<string, PendingDelivery>();
	let deliveryCheck: ReturnType<typeof setImmediate> | undefined;
	let runtimeContext: any;
	let backgroundUI: BackgroundUI | undefined;
	let rpcStatus: RpcStatusWidget | undefined;
	let unsubscribeBackground: (() => void) | undefined;
	let unsubscribeInput: (() => void) | undefined;

	// Cancelled jobs send no completion, so without this the parent keeps expecting one.
	const noteUserCancellation = (cancelled: JobSnapshot[]) => {
		if (runtimeContext?.mode !== "tui" || cancelled.length === 0) return;
		const list = cancelled.map((job) => `- ${job.id}: ${job.activities.map((activity) => activity.goal).join("; ")}`).join("\n");
		pi.sendMessage(
			{
				customType: "minimal-subagent-cancelled",
				content: `The user stopped these background subagent jobs. No completion will arrive for them; file edits are not undone. Do not relaunch them unless the user asks. Partial results are available through exact-ID status.\n${list}`,
				display: false,
			},
			{ triggerTurn: false },
		);
	};
	const stoppableJobs = () => jobs.listActiveBackground().filter((job) => !job.cancelRequested);
	const cancelAll = async (ui: any) => {
		const active = jobs.listActiveBackground();
		if (!active.length) {
			ui.notify(NO_ACTIVE_JOBS, "info");
			return;
		}
		const stopping = stoppableJobs();
		const pending = active.map((job) => jobs.cancel(job.id));
		noteUserCancellation(stopping);
		const settled = await Promise.allSettled(pending);
		const failures = settled.flatMap((result, index) =>
			result.status === "rejected" ? [`${active[index].id}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`] : []);
		const cancelled = settled.filter((result) => result.status === "fulfilled" && result.value.disposition !== "already-terminal").length;
		const message = `Cancelled ${cancelled} subagent job${cancelled === 1 ? "" : "s"}; file edits are not undone.`;
		ui.notify(failures.length ? `${message}\nFailed to cancel:\n${failures.join("\n")}` : message, failures.length ? "error" : "info");
	};

	const flushPendingDeliveries = () => {
		if (!runtimeAlive || runtimeContext?.isIdle?.() !== true) return;
		const ready: Array<[string, PendingDelivery, ReturnType<JobHandle["snapshot"]>]> = [];
		for (const [id, pending] of pendingDeliveries) {
			const snapshot = pending.handle.snapshot();
			if (
				!runtimeAlive || jobs !== pending.jobs || generation !== pending.generation ||
				sessionId !== pending.sessionId || snapshot.cancelRequested || completionSubmitted.has(id)
			) {
				pendingDeliveries.delete(id);
				continue;
			}
			ready.push([id, pending, snapshot]);
		}
		for (let index = 0; index < ready.length; index++) {
			const [id, pending, snapshot] = ready[index];
			pendingDeliveries.delete(id);
			completionSubmitted.add(id);
			const goals = snapshot.activities.map((activity, goalIndex) => `[${goalIndex + 1}] ${activity.agent}: ${activity.goal}`).join("\n");
			try {
				pi.sendMessage(
					{
						customType: "minimal-subagent-complete",
						content: `Background subagent job ${id} completed.\nOriginal goals:\n${goals}\n\n${summarize(pending.results)}`,
						display: true,
						details: { runDir: pending.runDir, jobId: id, state: snapshot.state, activities: pending.results.map((result) => result.activity), results: pending.results } satisfies SubagentDetails,
					},
					{ deliverAs: "followUp", triggerTurn: index === ready.length - 1 },
				);
			} catch (error) {
				deliveryErrors.set(id, error instanceof Error ? error.message : String(error));
			}
		}
	};
	const scheduleDeliveryCheck = () => {
		if (deliveryCheck !== undefined) return;
		const scheduledGeneration = generation;
		deliveryCheck = setImmediate(() => {
			deliveryCheck = undefined;
			if (generation === scheduledGeneration) flushPendingDeliveries();
		});
	};

	pi.on("session_start", (_event, ctx) => {
		commandUIAbort.abort();
		commandUIAbort = new AbortController();
		if (deliveryCheck !== undefined) clearImmediate(deliveryCheck);
		deliveryCheck = undefined;
		jobs = new JobRegistry();
		generation++;
		runtimeAlive = true;
		runtimeContext = ctx;
		sessionId = ctx.sessionManager.getSessionId();
		completionSubmitted = new Set();
		deliveryErrors = new Map();
		pendingDeliveries = new Map();
		// The mode is unknown at load time; in the TUI, replace the tool with one that has no async choice.
		if (ctx.mode === "tui") registerSubagentTool(true);
		if (ctx.mode === "tui" && typeof ctx.ui.setWidget === "function") {
			backgroundUI = new BackgroundUI(ctx.ui);
			const ownedJobs = jobs;
			unsubscribeBackground = jobs.subscribe(() => backgroundUI?.update(ownedJobs.listActiveBackground()));
			unsubscribeInput = ctx.ui.onTerminalInput?.(createDoubleEscape({
				isActive: () => stoppableJobs().length > 0,
				isEditorReady: () => backgroundUI?.isEditorReady() ?? false,
				onDoubleEscape: () => {
					const count = stoppableJobs().length;
					// A completion delivered after the first press may have started a new parent turn.
					if (!ctx.isIdle()) ctx.abort();
					ctx.ui.notify(`Stopping ${count} subagent job${count === 1 ? "" : "s"}…`, "info");
					cancelAll({ notify: (text: string, type: any) => { if (runtimeAlive && jobs === ownedJobs) ctx.ui.notify(text, type); } })
						.catch((error) => {
							if (runtimeAlive && jobs === ownedJobs) ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
						});
				},
			}));
		} else if (ctx.mode === "rpc" && ctx.hasUI && typeof ctx.ui?.setWidget === "function") {
			const ownedJobs = jobs;
			const status = new RpcStatusWidget(ctx.ui, () => ownedJobs.listActiveBackground());
			rpcStatus = status;
			unsubscribeBackground = jobs.subscribe(() => status.changed());
		}
	});
	const confirmReplacement = async (_event: unknown, ctx: any) => {
		const count = jobs.listActiveBackground().length;
		if (count === 0 || !ctx.hasUI && ctx.mode !== "tui") return;
		const confirmed = await ctx.ui.confirm(
			"Stop background subagents?",
			`Switching will stop ${count} background job${count === 1 ? "" : "s"}; file edits are not undone. Continue?`,
		);
		if (!confirmed) return { cancel: true as const };
	};
	pi.on("session_before_switch", confirmReplacement);
	pi.on("session_before_fork", confirmReplacement);
	pi.on("agent_settled", () => {
		scheduleDeliveryCheck();
	});
	pi.on("session_shutdown", async () => {
		pendingDeliveries.clear();
		if (deliveryCheck !== undefined) clearImmediate(deliveryCheck);
		deliveryCheck = undefined;
		runtimeAlive = false;
		commandUIAbort.abort();
		runtimeContext = undefined;
		unsubscribeBackground?.();
		unsubscribeBackground = undefined;
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		backgroundUI?.dispose();
		backgroundUI = undefined;
		rpcStatus?.dispose();
		rpcStatus = undefined;
		await jobs.dispose();
	});
	pi.registerCommand("subagents", {
		description: "Inspect or cancel current-session background subagent jobs",
		handler: async (_args, ctx) => {
			if (!runtimeAlive) return;
			if (ctx.mode !== "tui") {
				ctx.ui.notify(activeJobsText(), "info");
				return;
			}
			await showJobPicker(ctx, jobs, commandUIAbort.signal, (job) => noteUserCancellation([job]));
		},
	});
	pi.registerCommand("subagent-cancel", {
		description: "Cancel one background subagent job by exact ID, or all active jobs with 'all'",
		handler: async (args: string, ctx: any) => {
			const id = args.trim();
			if (!id) {
				ctx.ui.notify("Usage: /subagent-cancel <id|all>", "error");
				return;
			}
			if (id === "all") {
				await cancelAll(ctx.ui);
				return;
			}
			try {
				const stopping = stoppableJobs().filter((job) => job.id === id);
				const cancellation = jobs.cancel(id);
				noteUserCancellation(stopping);
				const { disposition } = await cancellation;
				const message = disposition === "cancelled"
					? `Subagent job ${id} cancelled; file edits are not undone.`
					: disposition === "already-cancelling"
						? `Subagent job ${id} was already being cancelled; file edits are not undone.`
						: `Subagent job ${id} already finished; no cancellation occurred.`;
				ctx.ui.notify(message, "info");
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});
	pi.registerMessageRenderer("minimal-subagent-complete", (message: any, { expanded }: any, theme: any) => {
		const details = message.details as SubagentDetails | undefined;
		const id = details?.jobId ?? "unknown";
		if (!details?.activities?.length) {
			return new Text(`${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("dim", id)}`, 0, 0);
		}
		if (!expanded) {
			return {
				render(width: number) {
					const available = Math.max(1, width);
					const lines = details.activities.flatMap((activity, index) => {
						const outcome = completionOutcome(details.results?.[index], activity);
						const icon = theme.fg(outcome.color, outcome.icon);
						const label = theme.fg(outcome.color, outcome.label);
						const goalWidth = available - visibleWidth(`${outcome.icon}  ${outcome.label}`);
						const goal = goalWidth > 1 ? truncateToWidth(singleLineStatusText(activity.goal), goalWidth, "…") : "";
						const headline = goal
							? `${icon} ${theme.fg("toolTitle", theme.bold(goal))} ${label}`
							: `${icon} ${label}`;
						return outcome.detail ? [headline, theme.fg("muted", `  ${outcome.detail}`)] : [headline];
					});
					lines.push(theme.fg("dim", `  job ${singleLineStatusText(id)}`));
					return lines.map((line) => truncateToWidth(line, available, "…"));
				},
				invalidate() {},
			};
		}
		return new SubagentStatusComponent(buildStatusRows(details.activities), summarize(details.results ?? []), theme);
	});

	const registerSubagentTool = (tui: boolean) => pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description:
			"Fan out one or more focused child agents. " +
			(tui
				? "Launches always run in the background, even when your next step needs the result: end your turn and the completion will resume you. "
				: "Calls block until every child finishes. In RPC mode, pass async:true to run in the background; completion arrives as a follow-up turn once the session is idle. ") +
			"Each task names an agent and a concrete instruction; multiple tasks run concurrently. " +
			"Children cannot see the parent conversation, so make every task self-contained. " +
			"Set a per-task `model` to use a faster/cheaper model for lighter work (e.g. a small model for recon, a stronger one for review). " +
			"Background completion arrives automatically: continue independent work, or briefly acknowledge and yield without polling. " +
			"For dependent work, wait for that completion and bake its result into the next self-contained call. Use status/cancel with an exact job ID. " +
			"Avoid overlapping file writers. " +
			(tui ? "" : "Blocking calls stream compact live activity in the tool result. ") +
			"Use { action: 'list' } for agents and model-selection guidance before picking. " +
			"Resolve model IDs with { action: 'models', query: 'name' }; searches are bounded to 50 matches and 50KB.",
		parameters: (tui ? TuiToolParams : ToolParams) as typeof ToolParams,

		async execute(_id, params, signal, onUpdate, ctx) {
			const allowedActions = new Set(["list", "models", "status", "cancel"]);
			if (params.action && !allowedActions.has(params.action)) throw new Error(`Unsupported subagent action: ${params.action}`);
			if (params.action && (params.tasks !== undefined || params.async !== undefined)) {
				throw new Error(`subagent action '${params.action}' cannot be combined with launch inputs.`);
			}
			if (!params.action && (params.id !== undefined || params.query !== undefined)) {
				throw new Error("subagent launch cannot be combined with control inputs.");
			}
			if (params.action === "status") {
				if (params.query !== undefined) throw new Error("subagent action 'status' does not accept query.");
				if (params.id) {
					const snapshot = jobs.get(params.id);
					if (!snapshot) throw new Error(`Unknown subagent job id: ${params.id}`);
					const deliveryError = deliveryErrors.get(params.id);
					const text = jobStatusText(snapshot) + (deliveryError ? `\nCompletion delivery failed: ${deliveryError}` : "");
					return {
						content: [{ type: "text" as const, text: boundedText(text) }],
						details: { runDir: snapshot.runDir, jobId: snapshot.id, state: snapshot.state, statusSnapshot: true, activities: snapshot.activities, results: snapshot.results } satisfies SubagentDetails,
					};
				}
				return { content: [{ type: "text" as const, text: activeJobsText() }] };
			}
			if (params.action === "cancel") {
				if (params.query !== undefined) throw new Error("subagent action 'cancel' does not accept query.");
				if (!params.id) throw new Error("subagent action 'cancel' requires an exact id.");
				const { disposition, results } = await jobs.cancel(params.id);
				const snapshot = jobs.get(params.id)!;
				const message = disposition === "cancelled"
					? `Cancelled subagent job ${params.id}; file edits are not undone.`
					: disposition === "already-cancelling"
						? `Subagent job ${params.id} was already being cancelled; file edits are not undone.`
						: `Subagent job ${params.id} already finished; no cancellation occurred.`;
				return {
					content: [{ type: "text" as const, text: `${message}\n${summarize(results)}` }],
					details: { runDir: snapshot.runDir, jobId: snapshot.id, state: snapshot.state, activities: snapshot.activities, results } satisfies SubagentDetails,
				};
			}
			if (params.action === "models") {
				if (params.id !== undefined) throw new Error("subagent action 'models' does not accept id.");
				if (!params.query?.trim()) throw new Error("subagent action 'models' requires a nonblank query (e.g. 'luna').");
				const { matches, total } = searchModels(ctx.modelRegistry.getAvailable(), params.query);
				const lines = matches.map((model) => `- ${model.provider}/${model.id} — ${model.name}`);
				const text = total
					? `Available model matches (registry, not a live quota/access check):\n${lines.join("\n")}`
					: "No available models match this query.";
				const truncationNotice = "\nOutput truncated to fit 50KB/2000 lines. Narrow your query.";
				const matchNotice = total > matches.length ? `\nShowing ${matches.length} of ${total} matches. Narrow your query.` : "";
				const bounded = truncateHead(text, {
					maxBytes: DEFAULT_MAX_BYTES - Math.max(Buffer.byteLength(truncationNotice), Buffer.byteLength(matchNotice)),
					maxLines: DEFAULT_MAX_LINES - 1,
				});
				const notice = bounded.truncated ? truncationNotice : matchNotice;
				return { content: [{ type: "text" as const, text: bounded.content + notice }] };
			}

			const agents = discoverAgents(ctx.cwd);

			if (params.action === "list") {
				if (params.id !== undefined || params.query !== undefined) throw new Error("subagent action 'list' does not accept id or query.");
				const lines = [...agents.values()]
					.sort((a, b) => a.name.localeCompare(b.name))
					.map((a) => `- ${a.name} (${a.source})${a.model ? ` [${a.model}]` : ""} — ${a.description || "no description"}`);
				const agentsText = lines.length ? `Available agents:\n${lines.join("\n")}` : "No agents found.";
				const guide = loadModelGuide(getAgentDir());
				const text = `${agentsText}\n\nModel guidance (${guide.filePath}):\n${guide.text || "(empty override; no model guidance)"}`;
				if (truncateHead(text).truncated) throw new Error(`Agent list/model guidance is too large (50KB/2000 lines). Shorten ${guide.filePath} or agent descriptions.`);
				return { content: [{ type: "text" as const, text }] };
			}

			const tasks = params.tasks ?? [];
			if (tasks.length === 0) {
				return { content: [{ type: "text" as const, text: "subagent requires `tasks` (or action: 'list' to see agents)." }] };
			}

			const unknown = tasks.map((t) => t.agent).filter((a) => !agents.has(a));
			if (unknown.length > 0) {
				const available = [...agents.keys()].sort().join(", ") || "(none)";
				return {
					content: [{ type: "text" as const, text: `Unknown agent(s): ${[...new Set(unknown)].join(", ")}.\nAvailable: ${available}` }],
				};
			}
			for (const [index, t] of tasks.entries()) {
				if (t.cwd === undefined) continue;
				if (!path.isAbsolute(t.cwd)) throw new Error(`Task ${index + 1} cwd must be an absolute path: ${t.cwd}`);
				let isDirectory = false;
				try {
					isDirectory = fs.statSync(t.cwd).isDirectory();
				} catch {}
				if (!isDirectory) throw new Error(`Task ${index + 1} cwd is not an existing directory: ${t.cwd}`);
			}
			const appendPrompt = loadChildAppendPrompt();
			const hostExtensions = loadChildExtensions();
			const hostTools = loadChildTools();
			const background = ctx.mode === "tui" || params.async === true;
			if (params.async === true && ctx.mode !== "tui" && ctx.mode !== "rpc") {
				throw new Error("Background subagents require an interactive or RPC runtime; print and JSON modes exit after one prompt, so use blocking execution (async:false or omit async).");
			}
			if (background && signal?.aborted) throw new Error("Subagent launch was aborted before background job acceptance.");

			const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
			const runDir = path.join(os.tmpdir(), "pi-minsub", runId);
			fs.mkdirSync(runDir, { recursive: true });
			const parentSessionFile: string | undefined = ctx.sessionManager?.getSessionFile?.() ?? undefined;
			let sessionDir: string | undefined;
			if (parentSessionFile) {
				const root = path.join(path.dirname(parentSessionFile), `${path.basename(parentSessionFile)}.pi-minimal-subagent`);
				fs.mkdirSync(root, { recursive: true, mode: 0o700 });
				sessionDir = path.join(root, runId);
				fs.mkdirSync(sessionDir, { mode: 0o700 });
			}

			const planned = tasks.map((t, i) => {
				const cfg = agents.get(t.agent) as AgentConfig;
				const label = `${i + 1}-${slug(t.agent)}`;
				const logPath = path.join(runDir, `${label}.jsonl`);
				const sessionPath = sessionDir ? path.join(sessionDir, `${label}.jsonl`) : undefined;
				const model = t.model ?? cfg.model;
				fs.writeFileSync(logPath, "");
				const goal = displayGoal(t.label, t.task);
				return {
					task: t,
					cfg,
					label,
					logPath,
					sessionPath,
					model,
					goal,
					activity: createActivity(t.agent, model, { thinking: cfg.thinking, task: t.task, goal, maxTurns: cfg.maxTurns }),
				};
			});

			const handle: JobHandle = jobs.submit({
				id: runId,
				runDir,
				background,
				children: planned.map((p) => ({
					activity: p.activity,
					options: {
						task: p.task.task,
						label: p.task.agent,
						goal: p.goal,
						logPath: p.logPath,
						sessionPath: p.sessionPath,
						model: p.model,
						thinking: p.cfg.thinking,
						tools: withHostTools(p.cfg.tools, hostTools),
						extensions: p.cfg.extensions,
						hostExtensions,
						inheritProjectContext: p.cfg.inheritProjectContext,
						maxTurns: p.cfg.maxTurns,
						systemPrompt: withAppendPrompt(p.cfg.systemPrompt, appendPrompt),
						systemPromptMode: p.cfg.systemPromptMode,
						cwd: p.task.cwd ?? ctx.cwd,
						timeoutMs: p.cfg.timeoutMs,
					},
				})),
			});
			if (background) {
				const acceptedJobs = jobs;
				const acceptedGeneration = generation;
				const acceptedSessionId = sessionId;
				void handle.completion.then((results) => {
					const snapshot = handle.snapshot();
					if (
						!runtimeAlive || jobs !== acceptedJobs || generation !== acceptedGeneration ||
						sessionId !== acceptedSessionId || snapshot.cancelRequested || completionSubmitted.has(runId)
					) return;
					pendingDeliveries.set(runId, {
						jobs: acceptedJobs,
						generation: acceptedGeneration,
						sessionId: acceptedSessionId,
						handle,
						results,
						runDir,
					});
					scheduleDeliveryCheck();
				});
				const snapshot = handle.snapshot();
				const goals = snapshot.activities.map((activity, index) => `[${index + 1}] ${activity.agent}: ${activity.goal}`).join("\n");
				return {
					content: [{ type: "text" as const, text: `Subagent job ${runId} accepted and continues in the background. Completion arrives automatically; do not poll.\n${goals}\nArtifacts: ${runDir}` }],
					details: { runDir, jobId: runId, state: snapshot.state, backgroundReceipt: true, activities: snapshot.activities } satisfies SubagentDetails,
				};
			}
			let lastUpdateAt = 0;
			let updateTimer: ReturnType<typeof setTimeout> | undefined;
			const update = () => {
				lastUpdateAt = Date.now();
				updateTimer = undefined;
				const snapshot = handle.snapshot();
				const done = snapshot.activities.filter((activity) => !["queued", "running"].includes(activity.state)).length;
				onUpdate?.({
					content: [{ type: "text" as const, text: `Subagents: ${done}/${planned.length} complete` }],
					details: { runDir, activities: snapshot.activities } satisfies SubagentDetails,
				});
			};
			const scheduleUpdate = () => {
				const delay = Math.max(0, 150 - (Date.now() - lastUpdateAt));
				if (delay === 0) update();
				else if (!updateTimer) updateTimer = setTimeout(update, delay);
			};
			const unsubscribe = jobs.subscribe(scheduleUpdate);
			const onAbort = () => { void jobs.cancel(runId); };
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			update();
			const clockTimer = setInterval(scheduleUpdate, 1_000);
			clockTimer.unref?.();

			let results: SubagentResult[];
			try {
				results = await handle.completion;
			} finally {
				unsubscribe();
				signal?.removeEventListener("abort", onAbort);
				clearInterval(clockTimer);
				if (updateTimer) clearTimeout(updateTimer);
			}

			return {
				content: [{ type: "text" as const, text: summarize(results) }],
				details: { runDir, activities: results.map((result) => result.activity), results } satisfies SubagentDetails,
			};
		},

		renderCall(args: any, theme: any, context: any) {
			if (args?.action) {
				return new Text(`${theme.fg("toolTitle", theme.bold("subagent "))}${sanitizeTerminalText(args.action)}`, 0, 0);
			}
			const n = args?.tasks?.length ?? 0;
			const names = (args?.tasks ?? []).map((t: any) => sanitizeTerminalText(t.agent)).join(", ");
			return {
				render(width: number) {
					// Older TUI calls could block; new ones ignore async:false.
					const mode = args?.async === false && context?.state?.ranWithoutReceipt ? "blocking" : "background";
					return new Text(
						`${theme.fg("toolTitle", theme.bold("subagent "))}${theme.fg("accent", `×${n}`)}${names ? ` (${names})` : ""} ${theme.fg("dim", `[${mode}]`)}`,
						0,
						0,
					).render(width);
				},
				invalidate() {},
			};
		},

		renderResult(result: any, { expanded, isPartial }: any, theme: any, context: any) {
			const details = result.details as SubagentDetails | undefined;
			if (context?.state && details?.activities && !details.backgroundReceipt) context.state.ranWithoutReceipt = true;
			if (details?.backgroundReceipt) {
				return {
					render(width: number) {
						const count = details.activities.length;
						const lines = [
							theme.fg("muted", `Started ${count} background task${count === 1 ? "" : "s"}`),
							...details.activities.map((activity) => `  ${singleLineStatusText(activity.goal)}`),
							theme.fg("dim", `  job ${singleLineStatusText(details.jobId)}`),
						].map((line) => truncateToWidth(line, Math.max(1, width), "…"));
						if (!expanded) return lines;
						const text = `${expandedTaskText(details.activities)}\n\nArtifacts: ${details.runDir}`;
						return [...lines, "", ...new Text(sanitizeTerminalText(text), 0, 0).render(Math.max(1, width))];
					},
					invalidate() {},
				};
			}
			if (details?.statusSnapshot) {
				const text = sanitizeTerminalText(result.content?.find((item: any) => item.type === "text")?.text ?? "");
				if (expanded) return details.activities.some((activity) => activity.task)
					? new SubagentStatusComponent(buildStatusRows(details.activities), expandedTaskText(details.activities, text), theme)
					: new Text(text, 0, 0);
				const lines = text.split("\n").slice(0, details.activities.length + 1);
				lines[0] = `Status snapshot · ${lines[0]}`;
				return {
					render: (width: number) => lines.map((line) => truncateToWidth(theme.fg("dim", line), Math.max(1, width), "…")),
					invalidate() {},
				};
			}
			if (!details?.activities?.length) {
				const text = result.content?.find((item: any) => item.type === "text")?.text ?? "(no output)";
				return new Text(sanitizeTerminalText(text), 0, 0);
			}

			let output: string | undefined;
			if (expanded) {
				const completedOutput = isPartial
					? undefined
					: result.content?.find((item: any) => item.type === "text")?.text;
				output = expandedTaskText(details.activities, completedOutput);
			}
			return new SubagentStatusComponent(buildStatusRows(details.activities), output, theme);
		},
	});
	registerSubagentTool(false);
}
