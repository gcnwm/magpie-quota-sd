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

type Cached = { at: number; data?: QuotaEntry[]; error?: string; pending?: Promise<Cached> };
const cache = new Map<string, Cached>();

function isLoopbackHost(hostname: string): boolean {
	const host = hostname.toLowerCase().replace(/\.$/, "");
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function parseGatewayBase(url: string): { base: string } | { error: string } {
	const raw = url.trim() || DEFAULT_GATEWAY;
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		return { error: "Invalid gateway URL" };
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { error: "Unsupported gateway scheme" };
	}
	if (parsed.username || parsed.password) {
		return { error: "Gateway URL must not contain credentials" };
	}
	if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
		return { error: "HTTPS required for remote gateway" };
	}
	const pathname = parsed.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
	return { base: `${parsed.origin}${pathname}` };
}

/**
 * Reads GET /v1/magpie/quotas. With `live` false it asks for the kept readings (`?kept=1`), which never
 * reaches the vendors; readings younger than `maxAgeMs` are shared between keys on the same gateway.
 */
export async function readQuotas(gw: Gateway, { live = false, maxAgeMs = 0 } = {}): Promise<Cached> {
	const parsed = parseGatewayBase(gw.url);
	if ("error" in parsed) return { at: Date.now(), error: parsed.error };
	const { base } = parsed;
	const id = `${base}\n${gw.key ?? ""}`;
	const hit = cache.get(id);
	if (hit?.pending) return hit.pending;
	if (!live && hit && Date.now() - hit.at < maxAgeMs) return hit;

	const pending = (async (): Promise<Cached> => {
		try {
			const headers: Record<string, string> = { accept: "application/json" };
			if (gw.key) headers.authorization = `Bearer ${gw.key}`;
			const res = await fetch(`${base}/v1/magpie/quotas${live ? "" : "?kept=1"}`, {
				headers,
				redirect: "error",
				signal: AbortSignal.timeout(live ? 20_000 : 5_000),
			});
			if (res.status >= 300 && res.status < 400) return { at: Date.now(), data: hit?.data, error: "Redirect blocked" };
			if (!res.ok) return { at: Date.now(), data: hit?.data, error: `HTTP ${res.status}` };
			const body = (await res.json()) as { data?: QuotaEntry[] };
			return { at: Date.now(), data: body.data ?? [] };
		} catch (e) {
			const err = e as Error;
			const cause = err.cause as { code?: string; message?: string } | undefined;
			const why =
				err.name === "TimeoutError"
					? "timeout"
					: /redirect/i.test(cause?.message ?? "") || /redirect/i.test(err.message)
						? "Redirect blocked"
						: (cause?.code ?? err.message);
			return { at: Date.now(), data: hit?.data, error: why === "ECONNREFUSED" ? "magpie off" : why };
		}
	})();
	cache.set(id, { ...(hit ?? { at: 0 }), pending });
	const done = await pending;
	cache.set(id, done);
	return done;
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
