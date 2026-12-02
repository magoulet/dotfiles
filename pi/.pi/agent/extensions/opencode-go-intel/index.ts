/**
 * opencode-go-intel - lists the opencode-go model catalog annotated with
 * intelligence benchmarks harvested from OpenRouter.
 *
 * Two data sources are joined:
 *   1. https://opencode.ai/zen/go/v1/models  -> live opencode-go catalog
 *      (canonical_id, context limits, pricing, capabilities)
 *   2. https://openrouter.ai/api/v1/models  -> OpenRouter catalog
 *      (benchmarks.artificial_analysis.intelligence_index,
 *       benchmarks.design_arena elo/rank per category)
 *
 * The join key is opencode-go's `canonical_id`, which is usually an OpenRouter
 * model id, modulo vendor-alias and version-format differences.
 *
 * Credentials come from pi's own auth.json via ctx.modelRegistry.getProviderAuth().
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, SelectList, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Type } from "typebox";

const OPENCODE_GO_MODELS_URL = "https://opencode.ai/zen/go/v1/models";
const OPENCODE_GO_USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

/** Go plans, cheapest first. Each model carries an allowance per plan. */
type Plan = "go" | "go-plus" | "go-teams";
const DEFAULT_PLAN: Plan = "go";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface GoModel {
	id: string;
	name: string;
	canonical_id?: string;
	family?: string;
	description?: string;
	knowledge?: string;
	release_date?: string;
	limit?: { context?: number; output?: number };
	cost?: {
		text?: {
			input?: { price?: number };
			output?: { price?: number };
		};
	};
	capabilities?: {
		tools?: { supported?: boolean };
		reasoning?: { supported?: boolean; effort?: string[] };
		structured_output?: boolean;
	};
	go?: { monthly_usage?: Record<string, number>; featured?: boolean };
}

interface ArenaEntry {
	arena: string;
	category: string;
	elo: number;
	win_rate: number;
	rank: number;
}

interface OrModel {
	id: string;
	name: string;
	context_length?: number;
	benchmarks?: {
		artificial_analysis?: { intelligence_index?: number | null };
		design_arena?: ArenaEntry[];
	};
}

interface CatalogEntry {
	id: string;
	name: string;
	canonicalId?: string;
	openrouterId?: string;
	matchMethod?: string;
	/** Artificial Analysis intelligence index, when OpenRouter publishes one. */
	intelligenceIndex?: number;
	/** Composite 0-100 score; derived from elo when no index is published. */
	score?: number;
	scoreSource?: "artificial_analysis" | "arena_elo" | "none";
	/**
	 * Value: intelligence per dollar per million output tokens. Higher is better.
	 * Undefined for free models and for models without a score or price.
	 */
	value?: number;
	/** Mean design_arena elo across the "models" arena. */
	arenaElo?: number;
	/** Mean design_arena rank across the "models" arena (lower is better). */
	arenaRank?: number;
	arenaCategories: number;
	contextWindow?: number;
	maxOutput?: number;
	inputPrice?: number;
	outputPrice?: number;
	/** Monthly usage allowance for the selected plan, in usage units (see docs). */
	monthlyAllowance?: number;
	/**
	 * Derived monthly capacity in millions of output tokens: allowance / output
	 * price. Undefined for free models and for models with no published allowance.
	 */
	monthlyOutputTokens?: number;
	/** True when the model costs nothing per token. */
	isFree?: boolean;
	tools?: boolean;
	reasoning?: boolean;
	featured?: boolean;
	knowledge?: string;
	description?: string;
}

// ---------------------------------------------------------------------------
// Model id resolution
// ---------------------------------------------------------------------------

/** opencode-go vendors whose OpenRouter namespace differs. */
const VENDOR_ALIAS: Record<string, string> = {
	zhipuai: "z-ai",
	zhipu: "z-ai",
	xai: "x-ai",
	alibaba: "qwen",
};

/** claude-haiku-5-5 -> claude-haiku-5.5, gpt-5-6 -> gpt-5.6 */
function normalizeVersion(s: string): string {
	return s.replace(/(\d)-(\d)(?=$|[-/])/g, "$1.$2");
}

function splitId(id: string): { vendor: string; slug: string } {
	const i = id.indexOf("/");
	if (i < 0) return { vendor: "", slug: id.toLowerCase() };
	return { vendor: id.slice(0, i).toLowerCase(), slug: id.slice(i + 1).toLowerCase() };
}

/** Trailing qualifiers that distinguish variants of the same underlying model. */
const VARIANT_SUFFIX = /-(prime|flashx.*|legal|latest|instruct|chat|it|base|preview-exp|\d{4}|\d{4}-\d{2}|\d{2}-\d{2})$/;

/**
 * Resolve an opencode-go model to its OpenRouter counterpart.
 * Tries exact, vendor-aliased, and version-normalized forms first, then falls
 * back to a fuzzy match that ignores variant suffixes. When several fuzzy
 * candidates exist, the one carrying benchmark data wins.
 */
function resolveOpenRouterId(
	goId: string,
	canonicalId: string | undefined,
	orIds: Set<string>,
	hasBenchmarks?: (id: string) => boolean,
): { id: string | null; how: string } {
	const candidates: { id: string; how: string }[] = [];
	const push = (id: string | undefined | null, how: string) => {
		if (id && !candidates.some((c) => c.id === id)) candidates.push({ id, how });
	};

	for (const base of [canonicalId, goId].filter(Boolean) as string[]) {
		const { vendor, slug } = splitId(base);
		const aliased = VENDOR_ALIAS[vendor] ?? vendor;
		push(base, "canonical");
		push(`${aliased}/${slug}`, "vendor-alias");
		push(`${aliased}/${normalizeVersion(slug)}`, "vendor-alias+version");
		push(`${vendor}/${normalizeVersion(slug)}`, "version");
		push(normalizeVersion(base), "version");
	}

	for (const c of candidates) {
		if (orIds.has(c.id)) return { id: c.id, how: c.how };
	}
	for (const c of candidates) {
		if (orIds.has(c.id.toLowerCase())) return { id: c.id, how: `${c.how}(ci)` };
	}

	for (const c of candidates) {
		const { vendor, slug } = splitId(c.id);
		const base = slug.replace(VARIANT_SUFFIX, "");
		if (!base) continue;
		const matches: string[] = [];
		for (const orId of orIds) {
			const o = splitId(orId);
			if (o.vendor !== vendor && VENDOR_ALIAS[o.vendor] !== vendor) continue;
			if (o.slug.replace(VARIANT_SUFFIX, "") === base) matches.push(orId);
		}
		if (matches.length === 0) continue;
		if (matches.length === 1 || !hasBenchmarks) return { id: matches[0], how: `fuzzy(${base})` };
		const ranked = matches
			.map((id) => ({ id, bench: hasBenchmarks(id) ? 1 : 0 }))
			.sort((a, b) => b.bench - a.bench || a.id.length - b.id.length);
		return { id: ranked[0].id, how: `fuzzy(${base})` };
	}

	return { id: null, how: "none" };
}

// ---------------------------------------------------------------------------
// Fetching
// ---------------------------------------------------------------------------

async function fetchJson<T>(url: string, apiKey: string, signal?: AbortSignal): Promise<T> {
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
		signal,
	});
	if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
	return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Map an arena elo to a 0-100 scale comparable to the Artificial Analysis
 * intelligence index. Coefficients are fitted across every OpenRouter model
 * that publishes both an intelligence index and arena elo (R^2 ~= 0.79), so the
 * fallback stays calibrated to the same scale.
 */
const ELO_TO_SCORE = { intercept: -149.955, slope: 0.1459 };

function eloToScore(elo: number): number {
	return Math.max(0, Math.min(100, ELO_TO_SCORE.intercept + ELO_TO_SCORE.slope * elo));
}

function mean(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	return values.reduce((a, b) => a + b, 0) / values.length;
}

function buildCatalog(goModels: GoModel[], orModels: OrModel[], plan: Plan = DEFAULT_PLAN): CatalogEntry[] {
	const orIds = new Set(orModels.map((m) => m.id));
	const orById = new Map(orModels.map((m) => [m.id, m]));
	const hasBenchmarks = (id: string) => {
		const b = orById.get(id)?.benchmarks;
		return !!(b?.artificial_analysis?.intelligence_index != null || (b?.design_arena?.length ?? 0) > 0);
	};

	return goModels.map((m) => {
		const resolved = resolveOpenRouterId(m.id, m.canonical_id, orIds, hasBenchmarks);
		const or = resolved.id ? orById.get(resolved.id) : undefined;
		const aa = or?.benchmarks?.artificial_analysis?.intelligence_index ?? undefined;
		const modelsArena = (or?.benchmarks?.design_arena ?? []).filter((d) => d.arena === "models");
		const arenaElo = mean(modelsArena.map((d) => d.elo));
		const arenaRank = mean(modelsArena.map((d) => d.rank));

		let score: number | undefined;
		let scoreSource: CatalogEntry["scoreSource"] = "none";
		if (aa != null) {
			score = aa;
			scoreSource = "artificial_analysis";
		} else if (arenaElo != null) {
			score = eloToScore(arenaElo);
			scoreSource = "arena_elo";
		}

		const inputPrice = m.cost?.text?.input?.price;
		const outputPrice = m.cost?.text?.output?.price;
		const isFree = outputPrice === 0 && (inputPrice ?? 0) === 0;

		// Console documents `go.monthly_usage` as the model's monthly usage limit
		// on each plan. Dividing it by the output price turns it into a directly
		// comparable capacity: millions of output tokens per month.
		const monthlyAllowance = m.go?.monthly_usage?.[plan] ?? undefined;
		const monthlyOutputTokens =
			monthlyAllowance != null && outputPrice != null && outputPrice > 0
				? monthlyAllowance / outputPrice
				: undefined;

		// Value = intelligence per dollar per Mtok of output. Free models are
		// excluded: their constraint is rate limiting, not budget, so a ratio
		// against a zero price would be meaningless.
		const value =
			score != null && outputPrice != null && outputPrice > 0
				? Math.round((score / outputPrice) * 10) / 10
				: undefined;

		return {
			id: m.id,
			name: m.name,
			canonicalId: m.canonical_id,
			openrouterId: resolved.id ?? undefined,
			matchMethod: resolved.how,
			intelligenceIndex: aa,
			score: score != null ? Math.round(score * 10) / 10 : undefined,
			scoreSource,
			value,
			arenaElo: arenaElo != null ? Math.round(arenaElo) : undefined,
			arenaRank: arenaRank != null ? Math.round(arenaRank) : undefined,
			arenaCategories: modelsArena.length,
			contextWindow: m.limit?.context,
			maxOutput: m.limit?.output,
			inputPrice,
			outputPrice,
			monthlyAllowance,
			monthlyOutputTokens,
			isFree,
			tools: m.capabilities?.tools?.supported,
			reasoning: m.capabilities?.reasoning?.supported,
			featured: m.go?.featured,
			knowledge: m.knowledge,
			description: m.description,
		};
	});
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function fmtCtx(n?: number): string {
	if (!n) return "-";
	return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M` : `${Math.round(n / 1000)}k`;
}

function fmtPrice(p?: number): string {
	if (p == null) return "-";
	return p === 0 ? "free" : `$${p}`;
}

/** Millions of output tokens per month, at a consistent width. */
function fmtTokens(n?: number): string {
	if (n == null) return "-";
	if (n >= 1000) return `${(n / 1000).toFixed(1)}B`;
	if (n >= 10) return `${Math.round(n)}M`;
	return `${n.toFixed(1)}M`;
}

/** The allowance unit is undocumented; show it as a bare number to avoid asserting a currency. */
function fmtAllowance(n?: number, isFree?: boolean): string {
	if (isFree) return "free";
	if (n == null) return "-";
	return String(n);
}

function fmtInt(n: number): string {
	return n.toLocaleString("en-US");
}

// ---------------------------------------------------------------------------
// Session history scanning
// ---------------------------------------------------------------------------

interface ModelUsage {
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

/**
 * Session files live under `<agent>/sessions/<project>/`. getSessionDir()
 * returns the current project's directory, so its parent is the root.
 */
function sessionsRoot(ctx: any): string {
	const dir = ctx.sessionManager?.getSessionDir?.();
	if (dir) return dirname(dir);
	const agent = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	return join(agent, "sessions");
}

function readMonthUsage(root: string, start: Date, end: Date): Map<string, ModelUsage> {
	const out = new Map<string, ModelUsage>();
	let projects: string[];
	try {
		projects = readdirSync(root);
	} catch {
		return out;
	}

	for (const project of projects) {
		let files: string[];
		try {
			files = readdirSync(join(root, project)).filter((f) => f.endsWith(".jsonl"));
		} catch {
			continue;
		}

		for (const file of files) {
			let content: string;
			try {
				content = readFileSync(join(root, project, file), "utf8");
			} catch {
				continue;
			}

			for (const line of content.split("\n")) {
				// Cheap pre-filter: only lines carrying a usage block can matter.
				if (!line.includes('"usage"') || !line.includes('"opencode-go"')) continue;
				let record: any;
				try {
					record = JSON.parse(line);
				} catch {
					continue;
				}

				const message = record?.message;
				if (!message || message.provider !== "opencode-go") continue;
				const usage = message.usage;
				if (!usage) continue;

				const stamp = record.timestamp ?? message.timestamp;
				if (!stamp) continue;
				const when = new Date(stamp);
				if (Number.isNaN(when.getTime()) || when < start || when >= end) continue;

				const id: string = message.model ?? "unknown";
				const entry = out.get(id) ?? {
					requests: 0,
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
				};
				entry.requests += 1;
				entry.input += usage.input ?? 0;
				entry.output += usage.output ?? 0;
				entry.cacheRead += usage.cacheRead ?? 0;
				entry.cacheWrite += usage.cacheWrite ?? 0;
				entry.cost += usage.cost?.total ?? 0;
				out.set(id, entry);
			}
		}
	}

	return out;
}

function sortEntries(entries: CatalogEntry[], sort: string): CatalogEntry[] {
	const sorted = [...entries];
	switch (sort) {
		case "value":
			// Best intelligence per dollar first; unscored/free models sink.
			sorted.sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
			break;
		case "price":
			sorted.sort((a, b) => (a.inputPrice ?? 1e9) - (b.inputPrice ?? 1e9));
			break;
		case "context":
			sorted.sort((a, b) => (b.contextWindow ?? 0) - (a.contextWindow ?? 0));
			break;
		case "name":
			sorted.sort((a, b) => a.name.localeCompare(b.name));
			break;
		case "intelligence":
		default:
			sorted.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
			break;
	}
	return sorted;
}

/**
 * Compact table. OpenRouter ids and score provenance are deliberately dropped
 * here to keep it readable; both remain in the tool's structured details.
 * A trailing ~ on Intel means the score was estimated from arena elo.
 */
function renderTable(entries: CatalogEntry[]): string {
	const header = ["Model", "Intel", "Value", "Ctx", "$/In", "$/Out", "Allow", "Toks/mo"];
	const rows = entries.map((e) => [
		e.name,
		e.score != null ? `${e.score}${e.scoreSource === "arena_elo" ? "~" : ""}` : "-",
		e.value != null ? e.value.toFixed(0) : "-",
		fmtCtx(e.contextWindow),
		fmtPrice(e.inputPrice),
		fmtPrice(e.outputPrice),
		fmtAllowance(e.monthlyAllowance, e.isFree),
		e.isFree ? "free" : fmtTokens(e.monthlyOutputTokens),
	]);

	const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
	const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
	return [line(header), line(widths.map((w) => "-".repeat(w))), ...rows.map(line)].join("\n");
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

interface UsageMeter {
	status?: string;
	percent?: number;
	resetsAt?: string;
}

interface Usage {
	rolling?: UsageMeter;
	weekly?: UsageMeter;
	monthly?: UsageMeter;
}

/**
 * Account-level Go usage meters. These are NOT per-model: the endpoint ignores
 * any model filter, so they describe total consumption across the plan.
 * Fetched fresh on every call because they change constantly, and failure is
 * non-fatal since the model catalog is still useful without them.
 */
async function loadUsage(goKey: string, signal?: AbortSignal): Promise<{ usage?: Usage; error?: string }> {
	try {
		const payload = await fetchJson<{ usage?: Usage }>(OPENCODE_GO_USAGE_URL, goKey, signal);
		return { usage: payload.usage };
	} catch (err) {
		return { error: (err as Error).message };
	}
}

function fmtMeter(label: string, meter?: UsageMeter): string | null {
	if (!meter || meter.percent == null) return null;
	const status = meter.status === "rate-limited" ? " RATE LIMITED" : "";
	const reset = meter.resetsAt ? ` resets ${meter.resetsAt.slice(0, 16).replace("T", " ")}Z` : "";
	return `${label} ${meter.percent}%${status}${reset}`;
}

function renderUsage(usage?: Usage, error?: string): string | null {
	if (error) return `Go usage unavailable: ${error}`;
	if (!usage) return null;
	const parts = [
		fmtMeter("5h", usage.rolling),
		fmtMeter("weekly", usage.weekly),
		fmtMeter("monthly", usage.monthly),
	].filter(Boolean);
	if (parts.length === 0) return null;
	return `Go usage (account-wide): ${parts.join("  |  ")}`;
}

interface LoadResult {
	entries: CatalogEntry[];
	fetchedAt: number;
	plan: Plan;
	goCount: number;
	orCount: number;
	matched: number;
	scored: number;
	/** Set when the OpenRouter side could not be loaded; the Go catalog still works. */
	warning?: string;
}

async function loadCatalog(ctx: any, plan: Plan = DEFAULT_PLAN, signal?: AbortSignal): Promise<LoadResult> {
	const goAuth = await ctx.modelRegistry.getProviderAuth("opencode-go");
	const goKey = (goAuth as any)?.auth?.apiKey;
	if (!goKey) {
		throw new Error(
			"No opencode-go credential found. Run /login opencode-go (or set OPENCODE_API_KEY) before listing models.",
		);
	}

	const goPayload = await fetchJson<{ data: GoModel[] }>(OPENCODE_GO_MODELS_URL, goKey, signal);
	const goModels = goPayload.data ?? [];

	// The OpenRouter side is optional: without it we still list the Go catalog,
	// just without intelligence scores.
	const orAuth = await ctx.modelRegistry.getProviderAuth("openrouter");
	const orKey = (orAuth as any)?.auth?.apiKey;
	if (!orKey) {
		return {
			entries: buildCatalog(goModels, [], plan),
			fetchedAt: Date.now(),
			plan,
			goCount: goModels.length,
			orCount: 0,
			matched: 0,
			scored: 0,
			warning:
				"No openrouter credential found, so intelligence scores are unavailable. Run /login openrouter to enable them.",
		};
	}

	const orPayload = await fetchJson<{ data: OrModel[] }>(OPENROUTER_MODELS_URL, orKey, signal);

	const entries = buildCatalog(goModels, orPayload.data ?? [], plan);
	return {
		entries,
		fetchedAt: Date.now(),
		plan,
		goCount: goModels.length,
		orCount: (orPayload.data ?? []).length,
		matched: entries.filter((e) => e.openrouterId).length,
		scored: entries.filter((e) => e.score != null).length,
	};
}

/** Resolve the Go key once, for callers that need it outside the cached catalog path. */
async function getGoKey(ctx: any): Promise<string | undefined> {
	const auth = await ctx.modelRegistry.getProviderAuth("opencode-go");
	return (auth as any)?.auth?.apiKey;
}

let cache: LoadResult | null = null;
let inflight: Promise<LoadResult> | null = null;

async function getCatalog(
	ctx: any,
	plan: Plan = DEFAULT_PLAN,
	signal?: AbortSignal,
	force = false,
): Promise<LoadResult> {
	if (!force && cache && cache.plan === plan && Date.now() - cache.fetchedAt < CACHE_TTL_MS) return cache;
	if (inflight) return inflight;
	inflight = loadCatalog(ctx, plan, signal)
		.then((result) => {
			cache = result;
			return result;
		})
		.finally(() => {
			inflight = null;
		});
	return inflight;
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

const ListParams = Type.Object({
	sort: Type.Optional(
		StringEnum(["value", "intelligence", "price", "context", "name"] as const, {
			description: "Sort key. `value` ranks intelligence per dollar. Default: intelligence",
		}),
	),
	filter: Type.Optional(
		StringEnum(["all", "free", "paid", "reasoning", "tools"] as const, {
			description: "Filter models. Default: all",
		}),
	),
	minTokens: Type.Optional(
		Type.Number({
			description:
				"Only models with at least this much monthly capacity, in millions of output tokens. " +
				"Free and allowance-less models are always kept.",
		}),
	),
	plan: Type.Optional(
		StringEnum(["go", "go-plus", "go-teams"] as const, { description: "Subscription plan. Default: go" }),
	),
	limit: Type.Optional(
		Type.Number({ description: "Maximum number of models to return. Default: all" }),
	),
});

const ModelSchema = Type.Object({
	id: Type.String(),
	name: Type.String(),
	canonicalId: Type.Optional(Type.String()),
	openrouterId: Type.Optional(Type.String()),
	matchMethod: Type.Optional(Type.String()),
	intelligenceIndex: Type.Optional(Type.Number()),
	score: Type.Optional(Type.Number()),
	value: Type.Optional(Type.Number()),
	scoreSource: Type.Optional(StringEnum(["artificial_analysis", "arena_elo", "none"] as const)),
	arenaElo: Type.Optional(Type.Number()),
	arenaRank: Type.Optional(Type.Number()),
	arenaCategories: Type.Number(),
	contextWindow: Type.Optional(Type.Number()),
	maxOutput: Type.Optional(Type.Number()),
	inputPrice: Type.Optional(Type.Number()),
	outputPrice: Type.Optional(Type.Number()),
	monthlyAllowance: Type.Optional(Type.Number()),
	monthlyOutputTokens: Type.Optional(Type.Number()),
	isFree: Type.Optional(Type.Boolean()),
	tools: Type.Optional(Type.Boolean()),
	reasoning: Type.Optional(Type.Boolean()),
	featured: Type.Optional(Type.Boolean()),
	knowledge: Type.Optional(Type.String()),
	description: Type.Optional(Type.String()),
});

const UsageMeterSchema = Type.Object({
	status: Type.Optional(Type.String()),
	percent: Type.Optional(Type.Number()),
	resetsAt: Type.Optional(Type.String()),
});

const OutputSchema = Type.Object({
	total: Type.Number(),
	matched: Type.Number(),
	scored: Type.Number(),
	fetchedAt: Type.Number(),
	plan: StringEnum(["go", "go-plus", "go-teams"] as const),
	/** Account-wide, not per-model. */
	usage: Type.Optional(
		Type.Object({
			rolling: Type.Optional(UsageMeterSchema),
			weekly: Type.Optional(UsageMeterSchema),
			monthly: Type.Optional(UsageMeterSchema),
		}),
	),
	usageError: Type.Optional(Type.String()),
	warning: Type.Optional(Type.String()),
	models: Type.Array(ModelSchema),
});

export default function opencodeGoIntel(pi: ExtensionAPI) {
	// LLM-callable tool
	pi.registerTool({
		name: "opencode_go_models",
		label: "OpenCode Go Models",
		description:
			"List the opencode-go model catalog with intelligence benchmarks from OpenRouter plus each model's " +
			"Go subscription quota. Returns intelligence score, monthly capacity in millions of output tokens, " +
			"context window, per-Mtok pricing, and OpenRouter counterpart. Use minTokens to exclude models whose " +
			"monthly allowance is too small for the intended workload.",
		promptSnippet: "List opencode-go models with intelligence scores, quota, and monthly capacity",
		promptGuidelines: [
			"Use opencode_go_models to compare opencode-go models. Intelligence alone is misleading on Go: " +
				"monthly allowance varies up to 300x between models, so pass minTokens when the user needs " +
				"sustained usage rather than peak capability.",
		],
		parameters: ListParams,
		outputSchema: OutputSchema,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			onUpdate?.({
				content: [{ type: "text", text: "Fetching opencode-go catalog and OpenRouter benchmarks..." }],
				details: {},
			});

			const plan: Plan = params.plan ?? DEFAULT_PLAN;

			let result: LoadResult;
			let usage: Usage | undefined;
			let usageError: string | undefined;
			try {
				result = await getCatalog(ctx, plan, signal);
				// Usage is time-sensitive, so it bypasses the 6h catalog cache.
				const goKey = await getGoKey(ctx);
				if (goKey) {
					const loaded = await loadUsage(goKey, signal);
					usage = loaded.usage;
					usageError = loaded.error;
				}
			} catch (err) {
				// Surface the failure to the model instead of throwing an opaque error.
				const message = (err as Error).message;
				return {
					content: [{ type: "text", text: `Could not load the opencode-go catalog: ${message}` }],
					details: { error: message },
					isError: true,
				};
			}

			let entries = result.entries;
			switch (params.filter) {
				case "free":
					entries = entries.filter((e) => e.inputPrice === 0);
					break;
				case "paid":
					entries = entries.filter((e) => (e.inputPrice ?? 0) > 0);
					break;
				case "reasoning":
					entries = entries.filter((e) => e.reasoning);
					break;
				case "tools":
					entries = entries.filter((e) => e.tools);
					break;
			}

			// Unknown capacity is kept rather than dropped: free models have no
			// monthly allowance at all, and they remain usable under minTokens.
			if (params.minTokens != null) {
				entries = entries.filter(
					(e) => e.monthlyOutputTokens == null || e.monthlyOutputTokens >= params.minTokens!,
				);
			}

			entries = sortEntries(entries, params.sort ?? "intelligence");
			if (params.limit != null) entries = entries.slice(0, params.limit);

			const usageLine = renderUsage(usage, usageError);
			const header =
				`opencode-go (${plan}): ${result.goCount} models, ${result.matched} matched to OpenRouter, ` +
				`${result.scored} with benchmark scores.` +
				(params.minTokens != null ? ` Showing ${entries.length} with >= ${params.minTokens} Mtok/mo.` : "") +
				(usageLine ? `\n${usageLine}` : "") +
				(result.warning ? `\nWARNING: ${result.warning}` : "") +
				"\n\n" +
				renderTable(entries);

			const details = {
				total: result.goCount,
				matched: result.matched,
				scored: result.scored,
				fetchedAt: result.fetchedAt,
				plan,
				usage,
				usageError,
				warning: result.warning,
				models: entries,
			};

			return {
				content: [{ type: "text", text: header }],
				details,
				structuredContent: details as unknown as Record<string, unknown>,
			};
		},

		renderResult(result, _options, theme) {
			const details = result.details as { models?: CatalogEntry[]; scored?: number } | undefined;
			if (!details?.models?.length) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			const lines = details.models.map((m) =>
				[
					theme.fg("toolTitle", theme.bold(m.name)),
					theme.fg("text", m.score != null ? `score ${m.score}` : "no score"),
					theme.fg(
						"muted",
						`${fmtCtx(m.contextWindow)} ctx · ${fmtPrice(m.inputPrice)}/${fmtPrice(m.outputPrice)} · ${m.isFree ? "free" : fmtTokens(m.monthlyOutputTokens)}/mo`,
					),
				].join("  "),
			);
			return new Text(lines.join("\n"), 0, 0);
		},
	});

	// Interactive command
	pi.registerCommand("go-models", {
		description: "Browse opencode-go models with intelligence and quota (usage: /go-models [sort] [minTokens=N])",
		getArgumentCompletions: (prefix: string) => {
			const options = ["intelligence", "price", "context", "name", "minTokens="];
			const items = options
				.filter((o) => o.startsWith(prefix))
				.map((o) => ({ value: o, label: o.startsWith("minTokens") ? "minimum Mtok/month" : `sort by ${o}` }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const sort =
				(["value", "intelligence", "price", "context", "name"] as const).find((s) => args.trim().startsWith(s)) ??
				"intelligence";
			const minMatch = args.match(/minTokens=(\d+(?:\.\d+)?)/i);
			const minTokens = minMatch ? Number(minMatch[1]) : undefined;

			let result: LoadResult;
			let usage: Usage | undefined;
			let usageError: string | undefined;
			try {
				result = await getCatalog(ctx, DEFAULT_PLAN);
				const goKey = await getGoKey(ctx);
				if (goKey) {
					const loaded = await loadUsage(goKey);
					usage = loaded.usage;
					usageError = loaded.error;
				}
			} catch (err) {
				const message = `Failed to load catalog: ${(err as Error).message}`;
				// ctx.ui.notify is a no-op in print/json mode, so also write to stderr.
				console.error(message);
				ctx.ui.notify(message, "error");
				return;
			}

			let filtered = result.entries;
			if (minTokens != null) {
				filtered = filtered.filter(
					(e) => e.monthlyOutputTokens == null || e.monthlyOutputTokens >= minTokens,
				);
			}
			const entries = sortEntries(filtered, sort);
			const usageLine = renderUsage(usage, usageError);

			if (ctx.mode !== "tui") {
				console.log(
					`opencode-go (${DEFAULT_PLAN}): ${result.goCount} models, ${result.matched} matched to OpenRouter, ${result.scored} scored` +
						(minTokens != null ? ` — showing ${entries.length} with >= ${minTokens} Mtok/mo` : "") +
						(usageLine ? `\n${usageLine}` : "") +
						(result.warning ? `\nWARNING: ${result.warning}` : "") +
						"\n",
				);
				console.log(renderTable(entries));
				return;
			}

			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				const container = new Container();

				container.addChild(
					new Text(
						theme.fg(
							"accent",
							`opencode-go models - ${result.goCount} total, ${result.matched} matched, ${result.scored} scored (sort: ${sort})`,
						),
					),
				);

				if (result.warning) {
					container.addChild(new Text(theme.fg("warning", result.warning)));
				}

				// Account-wide meters get their own line, visually separated from the
				// per-model quota columns so the two are not confused.
				if (usageLine) {
					container.addChild(new Text(theme.fg("dim", usageLine)));
				}

				const items = entries.map((e) => ({
					value: e.id,
					label: e.name,
					description: [
						e.score != null ? `score ${e.score}${e.scoreSource === "arena_elo" ? "~" : ""}` : "no score",
						e.contextWindow ? `ctx ${fmtCtx(e.contextWindow)}` : "",
						e.isFree ? "free" : `quota ${fmtAllowance(e.monthlyAllowance)} = ${fmtTokens(e.monthlyOutputTokens)}/mo`,
						`${fmtPrice(e.inputPrice)}/${fmtPrice(e.outputPrice)}`,
						e.openrouterId ?? "unmatched",
					]
						.filter(Boolean)
						.join("  |  "),
				}));

				const selectList = new SelectList(items, Math.min(items.length, 12), {
					selectedPrefix: (text) => theme.fg("accent", text),
					selectedText: (text) => theme.fg("accent", text),
					description: (text) => theme.fg("muted", text),
					scrollInfo: (text) => theme.fg("dim", text),
					noMatch: (text) => theme.fg("warning", text),
				});
				selectList.onSelect = (item) => {
					const entry = entries.find((e) => e.id === item.value);
					if (entry) {
						const detail = [
							entry.name,
							`score ${entry.score ?? "-"}${entry.scoreSource === "arena_elo" ? " (estimated from arena elo)" : ""}`,
							entry.intelligenceIndex != null ? `AA index ${entry.intelligenceIndex}` : "",
							entry.arenaElo != null ? `arena elo ${entry.arenaElo} (rank ${entry.arenaRank})` : "",
							entry.isFree
								? "quota: free model, no monthly allowance"
								: `quota: ${fmtAllowance(entry.monthlyAllowance)} units = ${fmtTokens(entry.monthlyOutputTokens)} output tokens/month`,
							`context ${fmtCtx(entry.contextWindow)} / output ${fmtCtx(entry.maxOutput)}`,
							`pricing $${entry.inputPrice ?? 0}/$${entry.outputPrice ?? 0} per Mtok`,
							`openrouter: ${entry.openrouterId ?? "unmatched"} (${entry.matchMethod})`,
						]
							.filter(Boolean)
							.join("\n");
						ctx.ui.notify(detail, "info");
					}
					done();
				};
				selectList.onCancel = () => done();

				container.addChild(selectList);
				container.addChild(new Text(theme.fg("dim", "up/down navigate | enter show details | esc close")));

				return {
					capturesViewportInput: selectList.capturesViewportInput,
					render(width: number) {
						return container.render(width).map((line) => truncateToWidth(line, width));
					},
					invalidate() {
						container.invalidate();
					},
					handleInput(data: string) {
						selectList.handleInput(data);
						tui.requestRender();
					},
				};
			});
		},
	});

	// One-answer command: best intelligence per dollar, with the numbers behind it.
	pi.registerCommand("go-value", {
		description: "Show the best-value opencode-go models (intelligence per dollar)",
		handler: async (args, ctx) => {
			const top = Math.max(1, Math.min(20, Number(args.trim()) || 8));

			let result: LoadResult;
			try {
				result = await getCatalog(ctx, DEFAULT_PLAN);
			} catch (err) {
				const message = `Failed to load catalog: ${(err as Error).message}`;
				console.error(message);
				ctx.ui.notify(message, "error");
				return;
			}

			const ranked = sortEntries(
				result.entries.filter((e) => e.value != null),
				"value",
			).slice(0, top);

			if (ranked.length === 0) {
				const message = "No scored, paid models to rank. Run /login openrouter for benchmark data.";
				console.error(message);
				ctx.ui.notify(message, "error");
				return;
			}

			const lines = [
				`Best value on the Go plan - intelligence per $/Mtok of output (top ${ranked.length})`,
				"",
				...ranked.map((e, i) => {
					const rank = `${i + 1}.`.padStart(3);
					const name = e.name.padEnd(26);
					const intel = `intel ${e.score}${e.scoreSource === "arena_elo" ? "~" : ""}`.padEnd(11);
					const price = `$${e.outputPrice}`.padEnd(6);
					const cap = e.isFree ? "free" : `${fmtTokens(e.monthlyOutputTokens)}/mo`;
					return `${rank} ${name} ${intel} ${price} = ${String(e.value?.toFixed(0)).padStart(4)} value | ${cap}`;
				}),
				"",
				"Higher value = more intelligence per dollar. ~ means the score is estimated.",
				"This ignores how much you can actually use; run /go-models for that.",
			];

			if (ctx.mode !== "tui") {
				console.log(lines.join("\n"));
				return;
			}

			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				const container = new Container();
				container.addChild(new Text(theme.fg("accent", lines[0] ?? "")));
				container.addChild(new Text(theme.fg("text", lines.slice(1).join("\n"))));
				container.addChild(new Text(theme.fg("dim", "esc close")));
				return {
					render(width: number) {
						return container.render(width).map((line) => truncateToWidth(line, width));
					},
					invalidate() {
						container.invalidate();
					},
					handleInput(data: string) {
						// Raw byte comparison misses escape; use pi-tui's matcher so the
						// configured cancel keys actually close the view.
						if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
							done();
							return;
						}
						tui.requestRender();
					},
				};
			});
		},
	});

	// Per-model usage report, reconstructed from pi's own session files.
	//
	// The upstream Go usage endpoint only exposes account-wide percentages, so
	// per-model consumption has to be derived locally. pi records exact token
	// counts and list-price cost per message alongside the provider, which lets
	// us attribute spend to a model and compare it against that model's
	// dollar-denominated allowance.
	pi.registerCommand("go-usage", {
		description: "Month-to-date opencode-go usage per model, from session history (/go-usage [YYYY-MM|all])",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const now = new Date();
			let start: Date;
			let end: Date;
			let label: string;

			if (arg === "all") {
				start = new Date(0);
				end = new Date(8640000000000000);
				label = "all time";
			} else if (/^\d{4}-\d{2}$/.test(arg)) {
				const [y, m] = arg.split("-").map(Number);
				start = new Date(y, m - 1, 1);
				end = new Date(y, m, 1);
				label = arg;
			} else {
				start = new Date(now.getFullYear(), now.getMonth(), 1);
				end = new Date(now.getFullYear(), now.getMonth() + 1, 1);
				label = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
			}

			const root = sessionsRoot(ctx);
			const usage = readMonthUsage(root, start, end);

			let catalog: LoadResult | undefined;
			let usageMeters: Usage | undefined;
			let metersError: string | undefined;
			try {
				catalog = await getCatalog(ctx, DEFAULT_PLAN);
				const goKey = await getGoKey(ctx);
				if (goKey) {
					const loaded = await loadUsage(goKey);
					usageMeters = loaded.usage;
					metersError = loaded.error;
				}
			} catch {
				// The catalog only supplies names and allowances; the report still works without it.
			}

			const byId = new Map((catalog?.entries ?? []).map((e) => [e.id, e]));
			const rows = [...usage.entries()].map(([id, u]) => {
				const entry = byId.get(id);
				const allowance = entry?.monthlyAllowance;
				return {
					id,
					name: entry?.name ?? id,
					score: entry?.score,
					tokens: u.input + u.output + u.cacheRead + u.cacheWrite,
					requests: u.requests,
					cost: u.cost,
					allowance,
					pct: allowance ? (u.cost / allowance) * 100 : undefined,
				};
			});
			rows.sort((a, b) => b.cost - a.cost);

			const totals = rows.reduce(
				(acc, r) => ({
					tokens: acc.tokens + r.tokens,
					requests: acc.requests + r.requests,
					cost: acc.cost + r.cost,
				}),
				{ tokens: 0, requests: 0, cost: 0 },
			);

			const metersLine = renderUsage(usageMeters, metersError);
			const header = [`opencode-go usage - ${label} (list-price) | ${root}`];
			if (metersLine) header.push(metersLine);
			if (rows.length === 0) header.push("", "No opencode-go usage recorded in this window.");

			const table =
				rows.length === 0
					? []
					: [
						"Model                       Intel  Reqs     Tokens   Spent$  Allow$  %Bucket",
						"--------------------------  -----  ----  ---------  -------  ------  -------",
						...rows.map((r) =>
							[
								r.name.padEnd(26),
								(r.score != null ? String(r.score) : "-").padStart(5),
								String(r.requests).padStart(5),
								fmtInt(r.tokens).padStart(9),
								`$${r.cost.toFixed(3)}`.padStart(7),
								(r.allowance != null ? String(r.allowance) : "-").padStart(6),
								(r.pct != null ? `${r.pct.toFixed(2)}%` : "-").padStart(7),
							].join("  "),
						),
						"".padEnd(83, "-"),
						[
							"TOTAL".padEnd(26),
							"".padStart(5),
							String(totals.requests).padStart(5),
							fmtInt(totals.tokens).padStart(9),
							`$${totals.cost.toFixed(3)}`.padStart(7),
							"".padStart(6),
							"".padStart(7),
						].join("  "),
					];

			const lines = [...header, "", ...table];

			if (ctx.mode !== "tui") {
				console.log(lines.join("\n"));
				return;
			}

			await ctx.ui.custom<void>((tui, theme, _kb, done) => {
				const container = new Container();
				container.addChild(new Text(theme.fg("accent", lines[0] ?? "")));
				// One Text for the body: separate children would each get their own spacing.
				container.addChild(new Text(theme.fg("text", lines.slice(1).join("\n"))));
				container.addChild(new Text(theme.fg("dim", "esc close")));
				return {
					render(width: number) {
						return container.render(width).map((line) => truncateToWidth(line, width));
					},
					invalidate() {
						container.invalidate();
					},
					handleInput(data: string) {
						// Raw byte comparison misses escape; use pi-tui's matcher so the
						// configured cancel keys actually close the view.
						if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || data === "q") {
							done();
							return;
						}
						tui.requestRender();
					},
				};
			});
		},
	});
}
