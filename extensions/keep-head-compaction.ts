/**
 * pi-keep-head-compaction
 *
 * Custom compaction for the Pi coding agent that preserves BOTH ends of the
 * conversation when compaction fires:
 *
 *   - the first `headTokens` tokens of the session, verbatim, and
 *   - the last `tailTokens` tokens, verbatim (pi's kept tail, re-cut with
 *     pi's own cut-point logic when it differs from the session setting).
 *
 * If the model's context window cannot fit head + tail + reserve, both
 * budgets are scaled down proportionally while keeping their ratio.
 *
 * Only the middle span is summarized. The head is carried verbatim inside the
 * compaction entry's summary text (pi's cut-point model has a single
 * retention boundary, so this is the only way to retain both ends), and is
 * re-emitted unchanged on every subsequent compaction via the entry's
 * `details` field - repeated compactions never re-summarize or duplicate it.
 * "Verbatim" is pi's serialized rendering of the head (thinking omitted,
 * tool results truncated to 2000 chars), and a carried head is never re-cut
 * when the session switches to a smaller-window model.
 *
 * Configuration (optional), project overrides global, env overrides the head budget:
 *   - project:  <project>/.pi/keep-head-compaction.json
 *   - global:   ~/.pi/agent/keep-head-compaction.json
 *   - env:      PI_KEEP_HEAD_TOKENS=20000
 *
 * Config keys:
 *   - headTokens:       tokens of session start preserved verbatim (default 20000;
 *                       legacy alias: keepHeadTokens)
 *   - tailTokens:       tokens of session end preserved verbatim (default 20000;
 *                       overrides compaction.keepRecentTokens when they differ)
 *   - model:            summarizer override as "provider/model-id" (default: the
 *                       model the session is currently using)
 *   - maxTokens:        output budget for the middle summary (default 8192)
 *   - minMiddleTokens:  stand down and let default compaction run when the middle
 *                       span is smaller than this (default 500)
 *   - subagent:         optional object with any subset of the keys above;
 *                       shallow-merged over the base config only in sessions
 *                       hosted by a subagent runner (PI_SUBAGENT_CHILD=1)
 *
 * PI_KEEP_HEAD_TOKENS overrides the resolved head budget for both roles.
 *
 * When head + tail + reserveTokens exceed the model's context window, both
 * budgets are scaled down proportionally (same head:tail ratio) to fit; an
 * unknown context window uses the configured values as-is.
 *
 * If the span to summarize is too small to leave a meaningful middle (no
 * compression would happen), the extension stands down and pi's default
 * compaction runs instead.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	compact,
	convertToLlm,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	findCutPoint,
	serializeConversation,
} from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

// Host types not re-exported from the package root; derive them from the API surface.
type AgentMessage = Parameters<typeof convertToLlm>[0][number];
type SessionEntry = Parameters<typeof findCutPoint>[0][number];

interface FileOpsLike {
	read?: Iterable<string>;
	written?: Iterable<string>;
	edited?: Iterable<string>;
}

const DETAILS_KIND = "pi-keep-head-compaction";
const DETAILS_VERSION = 2;
const DEFAULT_KEEP_HEAD_TOKENS = 20000;
/** Below this much middle content, stand down and let default compaction run. */
const MIN_MIDDLE_TOKENS = 500;

interface RoleOverrides {
	headTokens?: number;
	tailTokens?: number;
	model?: string;
	maxTokens?: number;
	minMiddleTokens?: number;
}

interface ExtensionConfig {
	headTokens: number;
	tailTokens: number;
	model?: string;
	/** Opt-in override of the summary output budget; unset means the model's own limit. */
	maxTokens?: number;
	minMiddleTokens: number;
	subagent?: RoleOverrides;
}

type SessionRole = "parent" | "subagent";
type ConfigEnv = Record<string, string | undefined>;

function parseNonNegativeInteger(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
	return value;
}

function parseModelOverride(value: unknown): string | undefined {
	return typeof value === "string" && value.includes("/") ? value : undefined;
}

/** Parse the nested `subagent` block; invalid values degrade to absent. */
function parseRoleOverrides(value: unknown): RoleOverrides | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	const overrides: RoleOverrides = {};
	const headTokens = parseNonNegativeInteger(raw.headTokens);
	if (headTokens !== undefined) overrides.headTokens = headTokens;
	const tailTokens = parseNonNegativeInteger(raw.tailTokens);
	if (tailTokens !== undefined) overrides.tailTokens = tailTokens;
	const model = parseModelOverride(raw.model);
	if (model !== undefined) overrides.model = model;
	const maxTokens = parseNonNegativeInteger(raw.maxTokens);
	if (maxTokens !== undefined) overrides.maxTokens = maxTokens;
	const minMiddleTokens = parseNonNegativeInteger(raw.minMiddleTokens);
	if (minMiddleTokens !== undefined) overrides.minMiddleTokens = minMiddleTokens;
	return overrides;
}

/** Validate one raw config object (already merged across config layers). */
export function parseConfigObject(raw: unknown): ExtensionConfig {
	const merged =
		typeof raw === "object" && raw !== null && !Array.isArray(raw)
			? (raw as Record<string, unknown> & { keepHeadTokens?: unknown })
			: {};
	const subagent = parseRoleOverrides(merged.subagent);
	return {
		headTokens:
			parseNonNegativeInteger(merged.headTokens) ??
			parseNonNegativeInteger(merged.keepHeadTokens) ??
			DEFAULT_KEEP_HEAD_TOKENS,
		tailTokens: parseNonNegativeInteger(merged.tailTokens) ?? DEFAULT_KEEP_HEAD_TOKENS,
		model: parseModelOverride(merged.model),
		maxTokens: parseNonNegativeInteger(merged.maxTokens),
		minMiddleTokens: parseNonNegativeInteger(merged.minMiddleTokens) ?? MIN_MIDDLE_TOKENS,
		...(subagent !== undefined ? { subagent } : {}),
	};
}

/** The only role signal: a runner-hosted child process (never session lineage). */
export function detectSessionRole(env: ConfigEnv = process.env): SessionRole {
	return env.PI_SUBAGENT_CHILD === "1" ? "subagent" : "parent";
}

/** Shallow-merge the role block over the base config, then apply the env override. */
export function resolveRoleConfig(
	config: ExtensionConfig,
	role: SessionRole,
	env: ConfigEnv = process.env,
): ExtensionConfig {
	const overrides = role === "subagent" ? config.subagent : undefined;
	const merged = {
		headTokens: overrides?.headTokens ?? config.headTokens,
		tailTokens: overrides?.tailTokens ?? config.tailTokens,
		model: overrides?.model ?? config.model,
		maxTokens: overrides?.maxTokens ?? config.maxTokens,
		minMiddleTokens: overrides?.minMiddleTokens ?? config.minMiddleTokens,
	};
	const envRaw = env.PI_KEEP_HEAD_TOKENS;
	const envValue = envRaw !== undefined ? Number.parseInt(envRaw, 10) : Number.NaN;
	const headTokens =
		Number.isSafeInteger(envValue) && envValue >= 0 ? envValue : merged.headTokens;
	return { ...merged, headTokens };
}

interface MarkerDetails {
	kind: string;
	version: number;
	headText: string;
	priorMiddleSummary: string;
	/** Cumulative across compactions: pi skips hook-produced entries, so these are ours. */
	readFiles: string[];
	modifiedFiles: string[];
}

function readJsonConfig(configPath: string): Record<string, unknown> {
	try {
		const raw = fs.readFileSync(configPath, "utf8");
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

/** Project config wins over global, including nested `subagent` keys. */
export interface ConfigLayers {
	projectPath: string;
	globalPath: string;
	/** Files that actually contributed values, most specific first. */
	sources: string[];
	project: Record<string, unknown>;
	global: Record<string, unknown>;
}

/** Read the config layers once, keeping track of which files contributed. */
export function readConfigLayers(cwd: string, env: ConfigEnv = process.env): ConfigLayers {
	const projectPath = path.join(cwd, ".pi", "keep-head-compaction.json");
	const globalPath = path.join(env.HOME ?? "", ".pi", "agent", "keep-head-compaction.json");
	const project = readJsonConfig(projectPath);
	const global = readJsonConfig(globalPath);
	return {
		projectPath,
		globalPath,
		sources: [projectPath, globalPath].filter((_, i) =>
			i === 0 ? Object.keys(project).length > 0 : Object.keys(global).length > 0,
		),
		project,
		global,
	};
}

/** Shallow-merge the layers, deep-merging only the `subagent` block. */
export function mergedLayers(layers: ConfigLayers): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...layers.global, ...layers.project };
	const homeSubagent = layers.global.subagent;
	const projectSubagent = layers.project.subagent;
	if (homeSubagent !== undefined || projectSubagent !== undefined) {
		merged.subagent = {
			...(typeof homeSubagent === "object" &&
			homeSubagent !== null &&
			!Array.isArray(homeSubagent)
				? homeSubagent
				: {}),
			...(typeof projectSubagent === "object" &&
			projectSubagent !== null &&
			!Array.isArray(projectSubagent)
				? projectSubagent
				: {}),
		};
	}
	return merged;
}

export function loadConfig(cwd: string, env: ConfigEnv = process.env): ExtensionConfig {
	return parseConfigObject(mergedLayers(readConfigLayers(cwd, env)));
}

/**
 * Shrink head/tail proportionally when both cannot fit alongside the response
 * reserve. Unknown or zero context window uses the requested values as-is.
 */
function scaleBudgets(
	headTokens: number,
	tailTokens: number,
	contextWindow: number,
	reserveTokens: number,
): { headTokens: number; tailTokens: number } {
	if (!contextWindow || contextWindow <= 0) return { headTokens, tailTokens };
	const available = contextWindow - Math.max(0, reserveTokens);
	if (headTokens + tailTokens <= available) return { headTokens, tailTokens };
	if (available <= 0) return { headTokens: 0, tailTokens: 0 };
	const ratio = headTokens / (headTokens + tailTokens);
	const scaledHead = Math.floor(available * ratio);
	return { headTokens: scaledHead, tailTokens: available - scaledHead };
}

/**
 * Split leading messages into a verbatim head of ~keepHeadTokens tokens.
 *
 * The head ends at the message that crosses the budget. A span that never
 * crosses the budget is the entire head (empty middle), and a zero budget
 * preserves nothing - both are deliberate outcomes, never silent head loss.
 */
export function splitHead(
	messages: AgentMessage[],
	keepHeadTokens: number,
): { head: AgentMessage[]; middle: AgentMessage[] } {
	if (!Number.isFinite(keepHeadTokens) || keepHeadTokens <= 0) {
		return { head: [], middle: [...messages] };
	}
	let headTokens = 0;
	let cut = 0;
	for (const message of messages) {
		headTokens += estimateTokens(message);
		cut += 1;
		if (headTokens >= keepHeadTokens) break;
	}
	return { head: messages.slice(0, cut), middle: messages.slice(cut) };
}

export interface CompactionNotice {
	role: SessionRole;
	headTokens: number;
	tailTokens: number;
	/** Messages newly carved as head in this run; 0 when the head is carried. */
	headMessages: number;
	/** Size of the head text re-emitted unchanged from an earlier compaction entry. */
	retainedHeadChars?: number;
	middleCount: number;
	/** What triggered the compaction, when reporting a confirmed outcome. */
	reason?: string;
	/** Whether the aborted turn is retried after this compaction. */
	willRetry?: boolean;
}

/** One line naming exactly what was kept verbatim and what was summarized. */
export function formatCompactionNotice(notice: CompactionNotice): string {
	const head =
		notice.retainedHeadChars !== undefined
			? `head=${notice.retainedHeadChars} chars carried from the earlier compaction`
			: `head=${notice.headMessages} messages`;
	const base = `keep-head-compaction: ${notice.role} profile: ${notice.headTokens}h/${notice.tailTokens}t - preserving ${head} + tail=${notice.tailTokens}t verbatim, summarizing ${notice.middleCount} middle messages`;
	return notice.reason !== undefined
		? `${base} (${notice.reason}${notice.willRetry ? ", retrying" : ""})`
		: base;
}

interface PriorMarkerScan {
	marker: MarkerDetails | undefined;
	/** A non-extension compaction entry sits after the marker: pi summarized on its own since. */
	interveningNativeCompaction: boolean;
}

/**
 * Find the most recent compaction entry produced by this extension, and
 * whether pi compacted natively after it (a newer compaction entry without
 * our marker). The native summary then covers a span the stored middle
 * summary does not, so it must seed the next update instead of being
 * replaced by the older stored summary.
 */
function scanPriorMarker(branchEntries: SessionEntry[]): PriorMarkerScan {
	let interveningNativeCompaction = false;
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i] as { type?: string; details?: unknown };
		if (entry.type !== "compaction" || entry.details === undefined) continue;
		const details = entry.details as Partial<MarkerDetails>;
		if (details.kind === DETAILS_KIND && typeof details.headText === "string") {
			return {
				marker: {
					kind: DETAILS_KIND,
					// Version 1 markers carry no file lists; they still carry the head.
					version: DETAILS_VERSION,
					headText: details.headText,
					priorMiddleSummary:
						typeof details.priorMiddleSummary === "string" ? details.priorMiddleSummary : "",
					readFiles: Array.isArray(details.readFiles)
						? details.readFiles.filter((f): f is string => typeof f === "string")
						: [],
					modifiedFiles: Array.isArray(details.modifiedFiles)
						? details.modifiedFiles.filter((f): f is string => typeof f === "string")
						: [],
				},
				interveningNativeCompaction,
			};
		}
		interveningNativeCompaction = true;
	}
	return { marker: undefined, interveningNativeCompaction };
}

/** Find the most recent compaction entry produced by this extension. */
function findPriorMarker(branchEntries: SessionEntry[]): MarkerDetails | undefined {
	return scanPriorMarker(branchEntries).marker;
}

function entryId(entry: SessionEntry | undefined): string {
	return (entry as { id?: string } | undefined)?.id ?? "";
}

function entryMessage(entry: SessionEntry): AgentMessage | undefined {
	return entry.type === "message" ? entry.message : undefined;
}

function messagesBetween(entries: SessionEntry[], from: number, to: number): AgentMessage[] {
	const out: AgentMessage[] = [];
	for (let i = from; i < to && i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) break;
		const message = entryMessage(entry);
		if (message) out.push(message);
	}
	return out;
}

function countMessageEntries(entries: SessionEntry[], from: number, to: number): number {
	let count = 0;
	for (let i = from; i < to && i < entries.length; i++) {
		const entry = entries[i];
		if (!entry) break;
		if (entryMessage(entry)) count++;
	}
	return count;
}

// ---------------------------------------------------------------------------
// Middle summary: delegate to the host's own summarization pipeline.
//
// The extension decides WHAT survives compaction; Pi decides HOW the summarized
// span is turned into prose. Calling the host function keeps the summary format,
// the update path, the split-turn merge, the file blocks, the output-limit
// behaviour and the retry policy from drifting away from the host again.
// ---------------------------------------------------------------------------

export interface RetrySettingsLike {
	enabled: boolean;
	maxRetries: number;
	baseDelayMs: number;
	maxAgentDelayMs: number;
}

/**
 * Pi's own retry defaults (`settings-defaults.js`), which the package does not
 * re-export at its root. `pi.getSettings().retry` reports what the user configured
 * and nothing otherwise, so these literals are the fallback the host would apply.
 */
export const DEFAULT_RETRY_SETTINGS: RetrySettingsLike = {
	enabled: true,
	maxRetries: 3,
	baseDelayMs: 2000,
	maxAgentDelayMs: 60000,
};

export interface DelegatedCompaction {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	usage?: Usage;
	details?: unknown;
}

export interface DelegationDeps {
	compact: (
		preparation: unknown,
		model: unknown,
		apiKey: unknown,
		headers: Record<string, string> | undefined,
		customInstructions: string | undefined,
		signal: AbortSignal,
		thinkingLevel: string | undefined,
		streamFn: undefined,
		env: Record<string, string | undefined>,
		retry: RetrySettingsLike,
		callbacks: unknown,
		sessionId: string | undefined,
	) => Promise<DelegatedCompaction>;
	resolveAuth: () => Promise<{ ok?: boolean; apiKey?: unknown; headers?: Record<string, string> }>;
	getRetrySettings: () => Partial<RetrySettingsLike> | undefined;
}

interface PreparationLike {
	firstKeptEntryId: string;
	messagesToSummarize: AgentMessage[];
	turnPrefixMessages: AgentMessage[];
	isSplitTurn: boolean;
	tokensBefore: number;
	previousSummary?: string;
	fileOps?: FileOpsLike;
	settings: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
}

interface ModelLike {
	id: string;
	provider?: string;
	api?: string;
	maxTokens?: number;
	contextWindow?: number;
	reasoning?: boolean;
}

export interface MiddleSummaryArgs {
	preparation: PreparationLike;
	model: ModelLike;
	customInstructions?: string;
	signal: AbortSignal;
	thinkingLevel?: string;
	env: Record<string, string | undefined>;
	/** The middle summary this extension stored on the previous compaction. */
	prior?: { priorMiddleSummary: string };
	/** Pi compacted natively after the stored marker, so preparation.previousSummary is newer. */
	interveningCompaction?: boolean;
	/** File lists carried by a previous version-2 marker. */
	priorFileLists?: { readFiles?: readonly string[]; modifiedFiles?: readonly string[] };
	/** Configured output-budget override; absent means the model's own limit. */
	maxTokensCap?: number;
	deps: DelegationDeps;
}

export interface MiddleSummary {
	summary: string;
	usage?: Usage;
	readFiles: string[];
	modifiedFiles: string[];
}

function toStringSet(value: unknown): Set<string> {
	if (value instanceof Set) return new Set([...value].filter((v): v is string => typeof v === "string"));
	if (Array.isArray(value)) return new Set(value.filter((v): v is string => typeof v === "string"));
	return new Set();
}

function sortedUnique(values: Iterable<string>): string[] {
	return [...new Set(values)].sort();
}

/**
 * Summarize the middle span through the host's `compact()`, returning undefined for
 * every stand-down so Pi's default compaction runs instead. Never throws.
 */
export async function summarizeMiddleSpan(args: MiddleSummaryArgs): Promise<MiddleSummary | undefined> {
	const { preparation, model, deps } = args;

	// Only OUR stored middle summary may seed the host's update path. The raw
	// previousSummary of one of our compactions contains the verbatim head block,
	// which must never be fed back through the summarizer. When pi compacted
	// natively after our last compaction, its summary covers a newer span than
	// the stored one, so seed from it (with the older middle kept underneath)
	// instead of replacing newer history with stale marker state.
	const previousSummary =
		args.interveningCompaction && preparation.previousSummary
			? [preparation.previousSummary, args.prior?.priorMiddleSummary]
				.filter((s): s is string => typeof s === "string" && s.length > 0)
				.join("\n\n## Earlier compacted history (before the intervening compaction)\n")
			: args.prior && args.prior.priorMiddleSummary
				? args.prior.priorMiddleSummary
				: preparation.previousSummary;

	// Pi skips hook-produced compactions when accumulating file lists, so the
	// cumulative history is ours to carry. Written files merge into modified.
	const read = new Set([...toStringSet(preparation.fileOps?.read), ...toStringSet(args.priorFileLists?.readFiles)]);
	const edited = new Set([
		...toStringSet(preparation.fileOps?.edited),
		...toStringSet(preparation.fileOps?.written),
		...toStringSet(args.priorFileLists?.modifiedFiles),
	]);

	const prepared = {
		...preparation,
		previousSummary,
		fileOps: { read, written: new Set<string>(), edited },
	};

	// The host derives the output limit from the model (options.maxTokens is never
	// set on its summarization path), so a configured override is applied as a
	// model view. The session model itself is never mutated.
	const modelView =
		args.maxTokensCap !== undefined ? { ...model, maxTokens: args.maxTokensCap } : model;

	let auth: { ok?: boolean; apiKey?: unknown; headers?: Record<string, string> } | undefined;
	try {
		auth = await deps.resolveAuth();
	} catch {
		return undefined;
	}
	// The host's `ok` verdict is authoritative: a keyless local model resolves
	// with ok:true and neither key nor headers, and pi calls it fine. Only
	// hosts that predate `ok` fall back to judging key/header presence.
	if (auth?.ok === false) return undefined;
	if (auth?.ok !== true) {
		const hasKey = typeof auth?.apiKey === "string" && auth.apiKey.length > 0;
		const hasHeaders = !!auth?.headers && Object.keys(auth.headers).length > 0;
		if (!hasKey && !hasHeaders) return undefined;
	}

	const retry: RetrySettingsLike = { ...DEFAULT_RETRY_SETTINGS, ...(deps.getRetrySettings() ?? {}) };

	let result: DelegatedCompaction;
	try {
		result = await deps.compact(
			prepared,
			modelView,
			auth?.apiKey,
			auth?.headers ?? {},
			args.customInstructions,
			args.signal,
			args.thinkingLevel,
			undefined,
			args.env,
			retry,
			undefined,
			undefined,
		);
	} catch {
		// The host throws on a failed or length-capped summarization
		// ("Summarization failed: ..."); retry is already its policy, so a throw
		// means the retries are spent and we stand down.
		return undefined;
	}

	if (!result?.summary || !result.summary.trim()) return undefined;

	return {
		summary: result.summary,
		usage: result.usage,
		readFiles: sortedUnique(read),
		modifiedFiles: sortedUnique(edited),
	};
}

type DepsFactory = (
	pi: ExtensionAPI,
	ctx: { modelRegistry: unknown },
	model: ModelLike,
) => DelegationDeps;

/** Production deps: the host function plus the host's own credential resolution. */
function createHostDeps(pi: ExtensionAPI, ctx: { modelRegistry: unknown }, model: ModelLike): DelegationDeps {
	return {
		compact: compact as unknown as DelegationDeps["compact"],
		resolveAuth: async () => {
			const registry = ctx.modelRegistry as {
				getApiKeyAndHeaders?: (model: unknown) => Promise<{ apiKey?: unknown; headers?: Record<string, string> }>;
			};
			if (!registry.getApiKeyAndHeaders) {
				throw new Error("host model registry cannot resolve request credentials");
			}
			return await registry.getApiKeyAndHeaders(model);
		},
		// pi.getSettings() is an ExtensionAPI method on 1.5.x hosts; older hosts
		// (and the 1.4 type surface) may not expose it, and the compaction must
		// survive that: absent settings fall back to pi's own literals (D7).
		getRetrySettings: () =>
			typeof pi.getSettings === "function" ? pi.getSettings()?.retry : undefined,
	};
}

let depsFactory: DepsFactory = createHostDeps;

/** Test-only seam: swap the delegation deps (pass nothing to restore the host). */
export function setDelegationDepsFactoryForTests(factory?: DepsFactory): void {
	depsFactory = factory ?? createHostDeps;
}

/**
 * Last outcome of this extension in the session, for `/keep-head-status`.
 * Observability only: it never feeds back into the compaction decision.
 */
export interface ExtensionStatus {
	role: SessionRole;
	roleSignal: string;
	configSources: string[];
	headTokens: number;
	tailTokens: number;
	keepRecentTokens: number;
	configuredHeadTokens: number;
	configuredTailTokens: number;
	messagesInSession: number;
	headCarriedChars?: number;
	headMessages?: number;
	filesRead: number;
	filesModified: number;
	maxTokens?: number;
	summarizerModel: string;
	lastOutcome: string;
}

/** A compaction decision awaiting its `session_compact` / `session_compact_failed` outcome. */
type PendingOutcome =
	| { kind: "proposed"; notice: CompactionNotice }
	| { kind: "stood-down"; reason: string; trigger: string; notified: boolean };

/** Mutable, per-extension-instance state for the status command. */
interface StatusTracker {
	lastOutcome: string;
	pending: PendingOutcome | undefined;
}

export function buildStatusReport(
	status: ExtensionStatus,
	noticeSink = { lines: [] as string[] },
): string[] {
	const lines: string[] = [];
	lines.push(`keep-head-compaction: role: ${status.role} (${status.roleSignal})`);
	lines.push(`  config: ${status.configSources.length ? status.configSources.join(", ") : "defaults only"}`);
	lines.push(
		`  head budget: ${status.headTokens} tokens (configured ${status.configuredHeadTokens})`,
	);
	lines.push(
		`  tail budget: ${status.tailTokens} tokens (configured ${status.configuredTailTokens}, pi keepRecentTokens ${status.keepRecentTokens})`,
	);
	if (status.headCarriedChars !== undefined) {
		lines.push(
			`  head: carried verbatim across compactions (${status.headCarriedChars} chars, re-emitted unchanged)`,
		);
	} else if (status.headMessages) {
		lines.push(`  head: ${status.headMessages} messages still verbatim (no compaction yet)`);
	} else {
		lines.push("  head: not active");
	}
	lines.push(`  summarizer model: ${status.summarizerModel}`);
	lines.push(`  session: ${status.messagesInSession} entries`);
	lines.push(`  files: ${status.filesRead} read, ${status.filesModified} modified (cumulative)`);
	lines.push(
		status.maxTokens === undefined
			? "  summary output budget: model default (no cap)"
			: `  summary output budget: ${status.maxTokens} tokens (cap)`,
	);
	lines.push(`  last outcome: ${status.lastOutcome}`);
	noticeSink.lines.push(...lines);
	return lines;
}

export default function (pi: ExtensionAPI) {
	const statusTracker: StatusTracker = { lastOutcome: "no compaction decision taken yet", pending: undefined };
	/** Record why the extension stood down, then return the stand-down value. */
	function standDown(
		reason: string,
		options: { trigger?: string; notified?: boolean } = {},
	): undefined {
		statusTracker.lastOutcome = `stood down: ${reason}`;
		statusTracker.pending = {
			kind: "stood-down",
			reason,
			trigger: options.trigger ?? "manual",
			notified: options.notified ?? false,
		};
		return undefined;
	}

	pi.on("session_before_compact", async (event, ctx) => {
		statusTracker.pending = undefined;
		const { preparation, branchEntries, signal } = event;
		const role = detectSessionRole();
		const config = resolveRoleConfig(loadConfig(ctx.cwd), role);

		// Window-aware head/tail budgets; scaled down proportionally when both
		// cannot fit alongside the response reserve.
		const { headTokens, tailTokens } = scaleBudgets(
			config.headTokens,
			config.tailTokens,
			ctx.model?.contextWindow ?? 0,
			preparation.settings.reserveTokens,
		);

		// Documented opt-out: a zero head budget keeps no head, so hand back to
		// pi's default compaction instead of summarizing a headless span.
		if (headTokens <= 0) return standDown("head budget is 0", { trigger: event.reason })


		// tailTokens overrides pi's compaction.keepRecentTokens: re-cut the tail
		// with pi's own cut-point logic and adjust the summarized span accordingly.
		let prep = preparation;
		if (tailTokens !== preparation.settings.keepRecentTokens && !preparation.isSplitTurn) {
			const piCutIndex = branchEntries.findIndex((e) => e.id === preparation.firstKeptEntryId);
			if (piCutIndex >= 0) {
				const cut = findCutPoint(branchEntries, 0, branchEntries.length, tailTokens);
				if (cut.firstKeptEntryIndex > piCutIndex) {
					// Smaller tail than pi's: extend the summarized span with the
					// messages pi would have kept.
					prep = {
						...preparation,
						messagesToSummarize: [
							...preparation.messagesToSummarize,
							...messagesBetween(branchEntries, piCutIndex, cut.firstKeptEntryIndex),
						],
						firstKeptEntryId: entryId(branchEntries[cut.firstKeptEntryIndex]),
					};
				} else if (cut.firstKeptEntryIndex < piCutIndex) {
					// Bigger tail than pi's: keep more, drop the trailing span messages.
					const drop = countMessageEntries(
						branchEntries,
						cut.firstKeptEntryIndex,
						piCutIndex,
					);
					prep = {
						...preparation,
						messagesToSummarize: preparation.messagesToSummarize.slice(
							0,
							Math.max(0, preparation.messagesToSummarize.length - drop),
						),
						firstKeptEntryId: entryId(branchEntries[cut.firstKeptEntryIndex]),
					};
				}
			}
		}

		const scan = scanPriorMarker(branchEntries);
		const prior = scan.marker;
		const { head, middle: middleSpan } = prior
			? { head: [], middle: [...prep.messagesToSummarize] }
			: splitHead(prep.messagesToSummarize, headTokens);

		// A split turn's prefix stays with the host, which summarizes it with its own
		// prompt and merges it under "Turn Context (split turn)". Folding it into the
		// middle span here used to produce a summary shaped differently from pi's.

		if (head.length === 0 && middleSpan.length === 0) return standDown("nothing to preserve and nothing to summarize", { trigger: event.reason });
		if (head.length === 0 && prior === undefined) return standDown("no head found within the budget", { trigger: event.reason });

		if (
			prior === undefined &&
			middleSpan.reduce((sum, m) => sum + estimateTokens(m), 0) < config.minMiddleTokens
		) {
			return standDown("middle smaller than minMiddleTokens", { trigger: event.reason });
		}

		const headText = prior ? prior.headText : serializeConversation(convertToLlm(head));

		// Summarizer: config.model override ("provider/model-id") or the session's current model.
		let model = ctx.model;
		if (config.model) {
			const slash = config.model.indexOf("/");
			model = ctx.modelRegistry.find(config.model.slice(0, slash), config.model.slice(slash + 1));
			if (!model) {
				ctx.ui.notify(
					`keep-head-compaction: model "${config.model}" not found, using session model`,
					"warning",
				);
				model = ctx.model;
			}
		}
		if (!model) {
			ctx.ui.notify("keep-head-compaction: no active model, using default compaction", "warning");
			return standDown("no active model", { trigger: event.reason, notified: true });
		}

		// No line yet: the outcome is confirmed on `session_compact`, once pi
		// has actually saved the compaction, not when it is merely proposed.
		const notice: CompactionNotice = {
			role,
			headTokens,
			tailTokens,
			headMessages: head.length,
			...(prior ? { retainedHeadChars: headText.length } : {}),
			middleCount: middleSpan.length,
			reason: event.reason,
			willRetry: event.willRetry,
		};
		statusTracker.pending = { kind: "proposed", notice };
		statusTracker.lastOutcome = `proposed ${event.reason} compaction, awaiting confirmation`;

		try {
			// The verbatim head is ours, never the host's input: the span handed to the
			// summarizer is the middle only. A split turn's prefix is left exactly as
			// the host produced it, so it summarizes that part with its own prompt.
			const delegated = await summarizeMiddleSpan({
				preparation: { ...prep, messagesToSummarize: middleSpan },
				model,
				...(event.customInstructions !== undefined ? { customInstructions: event.customInstructions } : {}),
				signal,
				...(ctx.thinkingLevel !== undefined ? { thinkingLevel: ctx.thinkingLevel } : {}),
				env: process.env,
				...(prior ? { prior: { priorMiddleSummary: prior.priorMiddleSummary } } : {}),
				...(prior && scan.interveningNativeCompaction ? { interveningCompaction: true } : {}),
				...(prior
					? {
							priorFileLists: {
								readFiles: prior.readFiles,
								modifiedFiles: prior.modifiedFiles,
							},
						}
					: {}),
				...(config.maxTokens !== undefined ? { maxTokensCap: config.maxTokens } : {}),
				deps: depsFactory(pi, ctx, model),
			});
			if (!delegated) {
				if (!signal.aborted) {
					ctx.ui.notify("keep-head-compaction: summarizer gave no usable summary, using default compaction", "warning");
				}
				return standDown(signal.aborted ? "aborted during summarization" : "summarizer returned nothing usable", {
					trigger: event.reason,
					notified: !signal.aborted,
				});
			}

			const summary = [
				"<verbatim-conversation-start>",
				"The following is the beginning of this session, preserved exactly as it happened:",
				headText,
				"</verbatim-conversation-start>",
				"",
				"## Compacted middle history",
				delegated.summary,
			].join("\n");

			// lastOutcome stays "proposed" until session_compact confirms it.

			return {
				compaction: {
					summary,
					firstKeptEntryId: prep.firstKeptEntryId,
					tokensBefore: prep.tokensBefore,
					usage: delegated.usage,
					details: {
						kind: DETAILS_KIND,
						version: DETAILS_VERSION,
						headText,
						priorMiddleSummary: delegated.summary,
						readFiles: delegated.readFiles,
						modifiedFiles: delegated.modifiedFiles,
					} satisfies MarkerDetails,
				},
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`keep-head-compaction failed: ${message} - using default compaction`, "error");
			return standDown(`delegation threw: ${message}`, { trigger: event.reason, notified: true });
		}
	});

	// Confirm (or refute) the decision `session_before_compact` just made, now
	// that pi has actually saved the compaction. One line per cycle: the
	// confirmation when our entry landed, the fallback when pi's default ran.
	pi.on("session_compact", (event, ctx) => {
		const pending = statusTracker.pending;
		statusTracker.pending = undefined;
		if (!pending) return;
		if (pending.kind === "proposed") {
			const details = (event.compactionEntry as { details?: unknown } | undefined)?.details as
				| Partial<MarkerDetails>
				| undefined;
			if (event.fromExtension && details?.kind === DETAILS_KIND) {
				const line = formatCompactionNotice({
					...pending.notice,
					reason: event.reason,
					willRetry: event.willRetry,
				});
				ctx.ui.notify(line, "info");
				statusTracker.lastOutcome = line.replace(/^keep-head-compaction: /, "");
				if (ctx.mode === "tui") {
					const head = pending.notice.retainedHeadChars !== undefined
						? `${pending.notice.retainedHeadChars} chars carried`
						: `${pending.notice.headMessages} head messages`;
					ctx.ui.setStatus("keep-head-compaction", `head retained: ${head}`);
				}
				return;
			}
			ctx.ui.notify(
				`keep-head-compaction: ${event.reason} compaction fell back to pi default`,
				"warning",
			);
			statusTracker.lastOutcome = `fell back to pi default (${event.reason})`;
			return;
		}
		if (!pending.notified) {
			ctx.ui.notify(
				`keep-head-compaction: ${pending.trigger} compaction used pi default (stood down: ${pending.reason})`,
				"info",
			);
			statusTracker.lastOutcome = `fell back to pi default (${pending.trigger}): stood down: ${pending.reason}`;
		}
	});

	pi.on("session_compact_failed", (event, ctx) => {
		const pending = statusTracker.pending;
		statusTracker.pending = undefined;
		const detail = event.errorMessage ?? (event.aborted ? "aborted" : "unknown error");
		statusTracker.lastOutcome = `compaction failed (${event.reason}): ${detail}`;
		if (pending?.kind === "proposed" && !event.aborted) {
			ctx.ui.notify(
				`keep-head-compaction: ${event.reason} compaction failed: ${detail}`,
				"warning",
			);
		}
	});

	pi.registerCommand("keep-head-status", {
		description: "Report this extension's budgets, head status, file history and last outcome",
		handler: async (_args, ctx) => {
			const env = process.env;
			const role = detectSessionRole(env);
			const layers = readConfigLayers(ctx.cwd, env);
			const config = resolveRoleConfig(parseConfigObject(mergedLayers(layers)), role);
			const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
			const scaled = scaleBudgets(
				config.headTokens,
				config.tailTokens,
				ctx.model?.contextWindow ?? 0,
				settings?.compaction?.reserveTokens ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
			);
			const branch = ctx.sessionManager.getBranch();
			const marker = findPriorMarker(branch);
			// Without a marker, the head is still the opening messages of the
			// current branch: report how many the scaled budget would keep.
			const prospectiveHead = marker
				? undefined
				: splitHead(
						branch.flatMap((entry) => {
							const message = entryMessage(entry);
							return message ? [message] : [];
					}),
					scaled.headTokens,
				).head.length;
			const summarizerModel = config.model
				? (() => {
						const slash = config.model.indexOf("/");
						const found = ctx.modelRegistry.find(
							config.model.slice(0, slash),
							config.model.slice(slash + 1),
						);
						return found
							? `${found.provider}/${found.id} (override)`
							: `model override "${config.model}" not found, would fall back to session model`;
					})()
				: ctx.model
					? `${ctx.model.provider}/${ctx.model.id} (session model)`
					: "no active model";
			const report = buildStatusReport({
				role,
				roleSignal:
					role === "subagent" ? "PI_SUBAGENT_CHILD=1" : "PI_SUBAGENT_CHILD unset",
				configSources: layers.sources.length
					? layers.sources.map((f) => f.replace(env.HOME ?? "", "~"))
					: ["defaults"],
				headTokens: scaled.headTokens,
				tailTokens: scaled.tailTokens,
				configuredHeadTokens: config.headTokens,
				configuredTailTokens: config.tailTokens,
				keepRecentTokens:
					settings?.compaction?.keepRecentTokens ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
				messagesInSession: ctx.sessionManager.getEntries().length,
				...(marker ? { headCarriedChars: marker.headText.length } : {}),
				...(prospectiveHead !== undefined ? { headMessages: prospectiveHead } : {}),
				filesRead: marker?.readFiles.length ?? 0,
				filesModified: marker?.modifiedFiles.length ?? 0,
				...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
				summarizerModel,
				lastOutcome: statusTracker.lastOutcome,
			});
			ctx.ui.notify(report.join("\n"), "info");
		},
	});
}
