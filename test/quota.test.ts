import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Gateway, type QuotaEntry, readQuotas } from "../src/quota";

let nextPort = 4500;
const nextGateway = (): Gateway => ({ url: `http://127.0.0.1:${nextPort++}` });

const makeEntry = (used: number): QuotaEntry[] => [
	{
		provider: "anthropic",
		name: "Claude",
		user: "alice@example.com",
		kind: "subscription",
		windows: [{ name: "5h", used, remaining: 100 - used }],
	},
];

const jsonResponse = (data: QuotaEntry[], status = 200) =>
	new Response(JSON.stringify({ data }), {
		status,
		headers: { "content-type": "application/json" },
	});

type Deferred<T> = {
	promise: Promise<T>;
	resolve: (value: T) => void;
	reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("readQuotas separate live and kept in-flight lanes", () => {
	it("returns fresh cache in < 1 ms and runs stale !live on ?kept=1 while a 150 ms live fetch is in flight", async () => {
		const origFetch = globalThis.fetch;
		const urls: string[] = [];

		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = String(input);
			urls.push(url);
			const isKept = url.includes("?kept=1");
			await delay(isKept ? 10 : 150);
			return jsonResponse(makeEntry(isKept ? 25 : 40));
		}) as typeof fetch;

		try {
			// Fresh cache during 150 ms live fetch
			const gwFresh = nextGateway();
			const primed = await readQuotas(gwFresh);
			assert.equal(primed.data?.[0].windows?.[0].used, 25);

			const liveFresh = readQuotas(gwFresh, { live: true });
			const t0 = performance.now();
			const cachedRead = await readQuotas(gwFresh, { maxAgeMs: 5_000 });
			const freshElapsedMs = performance.now() - t0;

			assert.ok(freshElapsedMs < 5, `fresh cache read took ${freshElapsedMs.toFixed(3)} ms (expected < 1 ms)`);
			assert.equal(cachedRead.data?.[0].windows?.[0].used, 25);
			const liveFreshDone = await liveFresh;
			assert.equal(liveFreshDone.data?.[0].windows?.[0].used, 40);

			// Stale cache during 150 ms live fetch runs on ?kept=1 lane without waiting for live
			const gwStale = nextGateway();
			await readQuotas(gwStale);
			const liveStale = readQuotas(gwStale, { live: true });
			const t1 = performance.now();
			const staleRead = await readQuotas(gwStale, { maxAgeMs: 0 });
			const staleElapsedMs = performance.now() - t1;

			assert.ok(staleElapsedMs < 80, `stale !live read took ${staleElapsedMs.toFixed(3)} ms (blocked behind 150 ms live fetch)`);
			assert.equal(staleRead.data?.[0].windows?.[0].used, 25);
			const liveStaleDone = await liveStale;
			assert.equal(liveStaleDone.data?.[0].windows?.[0].used, 40);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("does not coalesce a live: true call onto an in-flight ?kept=1 fetch", async () => {
		const origFetch = globalThis.fetch;
		const keptGate = deferred<Response>();
		const liveGate = deferred<Response>();
		const requestedUrls: string[] = [];

		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input);
			requestedUrls.push(url);
			return url.includes("?kept=1") ? keptGate.promise : liveGate.promise;
		}) as typeof fetch;

		try {
			const gw = nextGateway();
			const keptPromise = readQuotas(gw, { maxAgeMs: 5_000 });
			const livePromise = readQuotas(gw, { live: true });

			assert.equal(requestedUrls.length, 2, "live call issues its own fetch instead of coalescing on ?kept=1");
			assert.ok(requestedUrls[0].endsWith("/v1/magpie/quotas?kept=1"));
			assert.ok(requestedUrls[1].endsWith("/v1/magpie/quotas"));

			liveGate.resolve(jsonResponse(makeEntry(60)));
			const liveResult = await livePromise;
			assert.equal(liveResult.data?.[0].windows?.[0].used, 60);

			keptGate.resolve(jsonResponse(makeEntry(20)));
			await keptPromise;
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("deduplicates concurrent calls on the same lane (two live share one fetch; two !live misses share one ?kept=1 fetch)", async () => {
		const origFetch = globalThis.fetch;
		const keptGate = deferred<Response>();
		const liveGate = deferred<Response>();
		const requestedUrls: string[] = [];

		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input);
			requestedUrls.push(url);
			return url.includes("?kept=1") ? keptGate.promise : liveGate.promise;
		}) as typeof fetch;

		try {
			const gw = nextGateway();
			const kept1 = readQuotas(gw, { maxAgeMs: 5_000 });
			const kept2 = readQuotas(gw, { maxAgeMs: 5_000 });
			const live1 = readQuotas(gw, { live: true });
			const live2 = readQuotas(gw, { live: true });

			assert.equal(requestedUrls.length, 2, "two kept misses and two live calls produce exactly two fetches");
			assert.equal(requestedUrls.filter((u) => u.endsWith("/v1/magpie/quotas?kept=1")).length, 1);
			assert.equal(requestedUrls.filter((u) => u.endsWith("/v1/magpie/quotas")).length, 1);

			keptGate.resolve(jsonResponse(makeEntry(15)));
			liveGate.resolve(jsonResponse(makeEntry(55)));

			const [k1, k2, l1, l2] = await Promise.all([kept1, kept2, live1, live2]);
			assert.equal(k1.data?.[0].windows?.[0].used, 15);
			assert.equal(k2.data?.[0].windows?.[0].used, 15);
			assert.equal(l1.data?.[0].windows?.[0].used, 55);
			assert.equal(l2.data?.[0].windows?.[0].used, 55);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("preserves newer live data and active other-lane pending promise when a slower ?kept=1 or failed fetch finishes out of order", async () => {
		const origFetch = globalThis.fetch;
		const kept1Gate = deferred<Response>();
		const live1Gate = deferred<Response>();
		const live2Gate = deferred<Response>();
		let liveCalls = 0;
		const requestedUrls: string[] = [];

		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input);
			requestedUrls.push(url);
			if (url.includes("?kept=1")) return kept1Gate.promise;
			liveCalls++;
			return liveCalls === 1 ? live1Gate.promise : live2Gate.promise;
		}) as typeof fetch;

		try {
			// Sub-scenario 1: slower ?kept=1 finishes after newer successful live fetch while a second live fetch is in flight
			const gw = nextGateway();
			const keptSlow = readQuotas(gw, { maxAgeMs: 5_000 });
			const liveFirst = readQuotas(gw, { live: true });

			live1Gate.resolve(jsonResponse(makeEntry(70)));
			const liveFirstRes = await liveFirst;
			assert.equal(liveFirstRes.data?.[0].windows?.[0].used, 70);

			// Start a second live fetch while keptSlow is still in flight
			const liveSecondA = readQuotas(gw, { live: true });
			assert.equal(requestedUrls.length, 3);

			// Now keptSlow resolves with older data (10)
			kept1Gate.resolve(jsonResponse(makeEntry(10)));
			const keptSlowRes = await keptSlow;
			assert.equal(keptSlowRes.data?.[0].windows?.[0].used, 70, "out-of-order kept returns newer live data");

			// Cache must retain newer live data (70)
			const cachedAfterKept = await readQuotas(gw, { maxAgeMs: 5_000 });
			assert.equal(cachedAfterKept.data?.[0].windows?.[0].used, 70, "cache retains newer live data");
			assert.equal(cachedAfterKept.error, undefined);

			// Completing keptSlow must NOT have clobbered liveSecondA's pendingLive promise
			const liveSecondB = readQuotas(gw, { live: true });
			assert.equal(requestedUrls.length, 3, "concurrent live call still coalesces onto active pendingLive");

			live2Gate.resolve(jsonResponse(makeEntry(85)));
			const [resA, resB] = await Promise.all([liveSecondA, liveSecondB]);
			assert.equal(resA.data?.[0].windows?.[0].used, 85);
			assert.equal(resB.data?.[0].windows?.[0].used, 85);
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("preserves newer live data when a slower ?kept=1 fetch fails after live succeeds, and cleans up on sync throw", async () => {
		const origFetch = globalThis.fetch;
		const keptFailGate = deferred<Response>();
		const liveSuccessGate = deferred<Response>();
		let mode: "normal" | "sync-throw" = "normal";
		let fetchCount = 0;

		globalThis.fetch = ((input: string | URL | Request) => {
			fetchCount++;
			if (mode === "sync-throw") throw new Error("sync failure");
			const url = String(input);
			return url.includes("?kept=1") ? keptFailGate.promise : liveSuccessGate.promise;
		}) as typeof fetch;

		try {
			const gw = nextGateway();
			const keptPromise = readQuotas(gw, { maxAgeMs: 5_000 });
			const livePromise = readQuotas(gw, { live: true });

			liveSuccessGate.resolve(jsonResponse(makeEntry(90)));
			const liveRes = await livePromise;
			assert.equal(liveRes.data?.[0].windows?.[0].used, 90);

			// Slower ?kept=1 fails with HTTP 500
			keptFailGate.resolve(new Response("boom", { status: 500 }));
			const keptErr = await keptPromise;
			assert.equal(keptErr.error, "HTTP 500");
			assert.equal(keptErr.data?.[0].windows?.[0].used, 90, "failed fetch falls back to latest valid data");

			// Cache still holds the valid live response without error
			const freshHit = await readQuotas(gw, { maxAgeMs: 5_000 });
			assert.equal(freshHit.data?.[0].windows?.[0].used, 90);
			assert.equal(freshHit.error, undefined);

			// Synchronous fetch throw cleans up pending lane so subsequent calls still work
			const gwSync = nextGateway();
			mode = "sync-throw";
			const beforeSync = fetchCount;
			const err1 = await readQuotas(gwSync, { live: true });
			assert.equal(err1.error, "sync failure");
			const err2 = await readQuotas(gwSync, { live: true });
			assert.equal(err2.error, "sync failure");
			assert.equal(fetchCount - beforeSync, 2, "pending lane was cleaned up after synchronous throw");
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});
