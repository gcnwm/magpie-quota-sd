export type QuotaWindow = {
	name: string;
	used?: number;
	remaining?: number;
	resetsAt?: string;
	span?: number;
	unlimited?: boolean;
	display?: string;
	amount?: number;
	limit?: number;
	unit?: string;
	text?: boolean;
	balance?: number;
	balanceText?: string;
	aside?: boolean;
};

export type QuotaEntry = {
	provider: string;
	name: string;
	user?: string;
	plan?: string;
	kind: "subscription" | "plan" | "balance";
	windows?: QuotaWindow[];
	balance?: string;
	error?: string;
	asOf?: string;
	readError?: string;
	readAt?: string;
	last?: boolean;
	resets?: { count?: number };
};

export type Gateway = { url: string; key?: string };

export const DEFAULT_GATEWAY = "http://127.0.0.1:3425";

type Cached = {
	at: number;
	data?: QuotaEntry[];
	error?: string;
	pendingKept?: Promise<Cached>;
	pendingLive?: Promise<Cached>;
};

type CacheEntry = Cached & { version: number };

const cache = new Map<string, CacheEntry>();
let nextVersion = 0;

const baseOf = (url: string) => (url.trim() || DEFAULT_GATEWAY).replace(/\/+$/, "").replace(/\/v1$/, "");

const snapshotOf = (entry: Cached): Cached => ({
	at: entry.at,
	data: entry.data,
	...(entry.error !== undefined ? { error: entry.error } : {}),
});

/**
 * Reads GET /v1/magpie/quotas. With `live` false it asks for the kept readings (`?kept=1`), which never
 * reaches the vendors; readings younger than `maxAgeMs` are shared between keys on the same gateway.
 */
export async function readQuotas(gw: Gateway, { live = false, maxAgeMs = 0 } = {}): Promise<Cached> {
	const base = baseOf(gw.url);
	const id = `${base}\n${gw.key ?? ""}`;
	const hit = cache.get(id);
	if (!live && hit && Date.now() - hit.at < maxAgeMs) return snapshotOf(hit);

	const lane = live ? "pendingLive" : "pendingKept";
	const otherLane = live ? "pendingKept" : "pendingLive";
	const existing = hit?.[lane];
	if (existing) return existing;

	const startVersion = ++nextVersion;
	const run = (async (): Promise<Cached> => {
		try {
			const headers: Record<string, string> = { accept: "application/json" };
			if (gw.key) headers.authorization = `Bearer ${gw.key}`;
			const res = await fetch(`${base}/v1/magpie/quotas${live ? "" : "?kept=1"}`, {
				headers,
				signal: AbortSignal.timeout(live ? 20_000 : 5_000),
			});
			if (!res.ok) return { at: Date.now(), error: `HTTP ${res.status}` };
			const body = (await res.json()) as { data?: QuotaEntry[] };
			return { at: Date.now(), data: body.data ?? [] };
		} catch (e) {
			const err = e as Error;
			const why = err.name === "TimeoutError" ? "timeout" : (err.cause as { code?: string })?.code ?? err.message;
			return { at: Date.now(), error: why === "ECONNREFUSED" ? "magpie off" : why };
		}
	})();

	const pending = run.then((done): Cached => {
		const current = cache.get(id);
		const otherPending = current?.[otherLane];
		const preservedOther = otherPending ? { [otherLane]: otherPending } : {};
		try {
			const hasCurrent = current !== undefined && current.version > 0;
			const currentIsNewer = hasCurrent && (current.version > startVersion || current.at > done.at);
			const currentIsValid = hasCurrent && !current.error && current.data !== undefined;
			const shouldWriteCache = !done.error
				? !hasCurrent || (live ? done.at >= current.at : !currentIsNewer || !currentIsValid)
				: !hasCurrent || !currentIsNewer || !currentIsValid;

			if (!current || shouldWriteCache) {
				const merged: Cached = {
					at: done.at,
					data: done.error ? current?.data : done.data,
					...(done.error !== undefined ? { error: done.error } : {}),
				};
				cache.set(id, { ...merged, version: ++nextVersion, ...preservedOther });
				return merged;
			}

			cache.set(id, {
				at: current.at,
				data: current.data,
				...(current.error !== undefined ? { error: current.error } : {}),
				version: current.version,
				...preservedOther,
			});
			return done.error !== undefined
				? { at: done.at, data: current.data, error: done.error }
				: snapshotOf(current);
		} catch (e) {
			if (current) {
				const cleaned: CacheEntry = { ...current };
				delete cleaned[lane];
				cache.set(id, cleaned);
			}
			throw e;
		}
	});

	cache.set(id, { ...(hit ?? { at: -Infinity, version: 0 }), [lane]: pending });
	return pending;
}

export const accountId = (e: QuotaEntry) => `${e.provider}|${e.user ?? ""}`;

export const accountLabel = (e: QuotaEntry) =>
	[e.name, e.user, e.plan && `(${e.plan})`].filter(Boolean).join(" · ").replace(" · (", " (");

/** A window that says something routing could read: a share used, or a wallet's figure. */
export const hasReading = (w: QuotaWindow) => !w.text && (w.used !== undefined || w.balance !== undefined || !!w.unlimited);

/** The windows worth cycling through, the one the account stops at soonest first. */
export function rankedWindows(e: QuotaEntry): QuotaWindow[] {
	const ws = (e.windows ?? []).filter((w) => hasReading(w) || w.display);
	const score = (w: QuotaWindow) =>
		(w.aside ? 1000 : 0) + (w.unlimited ? 500 : 0) + (w.used !== undefined ? (w.remaining ?? 100 - w.used) : w.balance !== undefined ? 200 : 400);
	return ws.sort((a, b) => score(a) - score(b));
}

/** The `window` setting that picks the account's balance. */
export const BALANCE = "$balance";

/**
 * What a tap cycles through: the ranked windows plus the account's balance (`undefined`), the balance
 * first for a key's balance or for an account whose windows routing never reads.
 */
export function views(e: QuotaEntry): (QuotaWindow | undefined)[] {
	const ws: (QuotaWindow | undefined)[] = rankedWindows(e);
	if (!e.balance) return ws.length ? ws : [undefined];
	const balanceFirst = e.kind === "balance" || ws.every((w) => w?.aside);
	return balanceFirst ? [undefined, ...ws] : [...ws, undefined];
}

export const viewName = (w?: QuotaWindow) => w?.name ?? BALANCE;

/** `window` settings that pick a window by its length, whatever a vendor names it. */
const SPANS: Record<string, { secs: number; name: RegExp }> = {
	"5h": { secs: 5 * 3600, name: /(^|\D)5\s*(h\b|hours?|小时)/i },
	"7d": { secs: 7 * 86400, name: /(^|\D)7\s*(d\b|days?|天)|week|周/i },
};

/** Where the `window` setting points in `list`, or 0 (the tightest) when the account hasn't it. */
export function viewIndex(list: (QuotaWindow | undefined)[], setting = "") {
	if (!setting) return 0;
	const span = SPANS[setting];
	const i = list.findIndex((w) => (span ? !!w && (w.span === span.secs || span.name.test(w.name)) : viewName(w) === setting));
	return Math.max(0, i);
}
