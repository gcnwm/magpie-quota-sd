import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { UsageAction } from "../src/actions/usage";
import type { QuotaEntry } from "../src/quota";
import { renderEntry, renderLoading } from "../src/render";

type Settings = { account?: string; window?: string; show?: "remaining" | "used"; interval?: string | number };

type SpyAction = {
	id: string;
	surface: "key" | "dial";
	images: string[];
	feedbacks: string[];
	alerts: number;
	failNextPush: boolean;
	isKey: () => boolean;
	isDial: () => boolean;
	setImage: (image: string) => Promise<void>;
	setFeedback: (payload: { "full-canvas": string }) => Promise<void>;
	showAlert: () => Promise<void>;
	getSettings: () => Promise<Settings>;
};

function createSpyAction(id: string, surface: "key" | "dial", settings: Settings = {}): SpyAction {
	const spy: SpyAction = {
		id,
		surface,
		images: [],
		feedbacks: [],
		alerts: 0,
		failNextPush: false,
		isKey: () => surface === "key",
		isDial: () => surface === "dial",
		setImage: async (image: string) => {
			if (spy.failNextPush) {
				spy.failNextPush = false;
				throw new Error("IPC setImage failed");
			}
			spy.images.push(image);
		},
		setFeedback: async (payload: { "full-canvas": string }) => {
			if (spy.failNextPush) {
				spy.failNextPush = false;
				throw new Error("IPC setFeedback failed");
			}
			spy.feedbacks.push(payload["full-canvas"]);
		},
		showAlert: async () => {
			spy.alerts++;
		},
		getSettings: async () => settings,
	};
	return spy;
}

const flush = async () => {
	await new Promise<void>((r) => setImmediate(r));
	await new Promise<void>((r) => setImmediate(r));
};

function makeQuotas(overrides?: { used5h?: number; resetsAt5h?: string; readError?: string }): QuotaEntry[] {
	return [
		{
			provider: "anthropic",
			name: "Claude",
			user: "alice@example.com",
			plan: "Max",
			kind: "subscription",
			readError: overrides?.readError,
			windows: [
				{
					name: "5h",
					used: overrides?.used5h ?? 30,
					remaining: 100 - (overrides?.used5h ?? 30),
					resetsAt: overrides?.resetsAt5h ?? "2026-12-15T16:56:00.000Z",
					span: 5 * 3600,
				},
				{
					name: "7d",
					used: 15,
					remaining: 85,
					resetsAt: "2026-12-22T12:00:00.000Z",
					span: 7 * 86400,
				},
			],
		},
		{
			provider: "openai",
			name: "OpenAI",
			user: "org-1",
			kind: "balance",
			balance: "$42.50",
		},
	];
}

let gatewayPort = 4100;
const nextGatewayUrl = () => `http://127.0.0.1:${gatewayPort++}`;

describe("UsageAction frame deduplication and gateway reload guard", () => {
	it("deduplicates identical key frames and repushes on reset minute, quota %, stale flag, or cycle change", async () => {
		const t0 = Date.parse("2026-12-15T12:00:00.000Z");
		mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
		const origFetch = globalThis.fetch;

		let currentQuotas = makeQuotas();
		let failGateway = false;
		globalThis.fetch = (async () => {
			if (failGateway) return new Response("err", { status: 500 });
			return new Response(JSON.stringify({ data: currentQuotas }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const usage = new UsageAction();
		usage.setGateway({ gateway: nextGatewayUrl() });
		const settings: Settings = { account: "anthropic|alice@example.com", window: "5h", interval: 60 };
		const key = createSpyAction("key-1", "key", settings);

		try {
			await usage.onWillAppear({ action: key, payload: { settings } } as never);
			assert.equal(key.images.length, 1, "initial appear pushes once");

			// Repeated draw with identical settings and same minute should be suppressed
			await usage.onDidReceiveSettings({ action: key, payload: { settings } } as never);
			assert.equal(key.images.length, 1, "identical draw is deduplicated");

			// +15s: still rounds to 4h56m -> no push
			mock.timers.tick(15_000);
			await flush();
			assert.equal(key.images.length, 1, "15s tick within same reset minute is deduplicated");

			// +30s total: Math.round((296m - 0.5m)) -> 296m (4h56m) still; +45s total -> 295m (4h55m) -> 1 new push
			mock.timers.tick(15_000);
			await flush();
			mock.timers.tick(15_000);
			await flush();
			assert.equal(key.images.length, 2, "reset minute change triggers a new push");

			// Next refresh at 60s with changed quota percentage -> new push
			currentQuotas = makeQuotas({ used5h: 45 });
			mock.timers.tick(15_000);
			await flush();
			assert.equal(key.images.length, 3, "quota percentage change triggers a new push");

			// Next refresh at 120s with gateway HTTP 500 (stale flag flips true, dimmed SVG) -> new push
			failGateway = true;
			for (let i = 0; i < 4; i++) {
				mock.timers.tick(15_000);
				await flush();
			}
			const countAfterStale = key.images.length;
			assert.ok(countAfterStale >= 4, "stale flag change triggers a new push");
			assert.match(decodeURIComponent(key.images.at(-1)!), /opacity="\.5"/, "stale frame is dimmed");

			// Short key tap increments cycle index -> switches from 5h to 7d -> new push
			usage.onKeyDown({ action: key } as never);
			await usage.onKeyUp({ action: key } as never);
			assert.equal(key.images.length, countAfterStale + 1, "cycle change triggers a new push");
		} finally {
			usage.onWillDisappear({ action: key } as never);
			globalThis.fetch = origFetch;
			mock.timers.reset();
		}
	});

	it("deduplicates identical dial frames and repushes on dial rotate", async () => {
		const t0 = Date.parse("2026-12-15T12:00:00.000Z");
		mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
		const origFetch = globalThis.fetch;

		const quotas = makeQuotas();
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: quotas }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;

		const usage = new UsageAction();
		usage.setGateway({ gateway: nextGatewayUrl() });
		const settings: Settings = { account: "anthropic|alice@example.com", window: "7d", interval: 60 };
		const dial = createSpyAction("dial-1", "dial", settings);

		try {
			await usage.onWillAppear({ action: dial, payload: { settings } } as never);
			assert.equal(dial.feedbacks.length, 1, "initial dial appear pushes once");

			// 4 ticks (60s) on a 7d window -> 0 additional pushes
			for (let i = 0; i < 4; i++) {
				mock.timers.tick(15_000);
				await flush();
			}
			assert.equal(dial.feedbacks.length, 1, "unchanged 7d dial does not repush");

			// Dial rotate changes cycle -> pushes new window frame
			await usage.onDialRotate({ action: dial, payload: { ticks: 1 } } as never);
			assert.equal(dial.feedbacks.length, 2, "dial rotate triggers a new push");
		} finally {
			usage.onWillDisappear({ action: dial } as never);
			globalThis.fetch = origFetch;
			mock.timers.reset();
		}
	});

	it("repaints initial frame after onWillDisappear and onWillAppear, and on manual live refresh", async () => {
		const t0 = Date.parse("2026-12-15T12:00:00.000Z");
		mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
		const origFetch = globalThis.fetch;

		const quotas = makeQuotas();
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: quotas }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;

		const usage = new UsageAction();
		usage.setGateway({ gateway: nextGatewayUrl() });
		const settings: Settings = { account: "openai|org-1", window: "$balance", interval: 60 };
		const key = createSpyAction("key-reappear", "key", settings);

		try {
			await usage.onWillAppear({ action: key, payload: { settings } } as never);
			assert.equal(key.images.length, 1);

			// Manual live refresh (hold >= 600ms): pushes loading SVG then balance SVG again
			usage.onKeyDown({ action: key } as never);
			mock.timers.tick(700);
			await usage.onKeyUp({ action: key } as never);
			assert.equal(key.images.length, 3, "live refresh pushes loading frame then quota frame");
			assert.equal(key.images[1], renderLoading("key"));
			assert.equal(key.images[2], renderEntry("key", { entry: quotas[1], window: undefined, showUsed: false, stale: false }));

			// Disappear and reappear starts with clean slot and repaints initial frame
			usage.onWillDisappear({ action: key } as never);
			await usage.onWillAppear({ action: key, payload: { settings } } as never);
			assert.equal(key.images.length, 4, "reappearing slot always paints initial frame");
		} finally {
			usage.onWillDisappear({ action: key } as never);
			globalThis.fetch = origFetch;
			mock.timers.reset();
		}
	});

	it("skips redundant slot refreshes when setGateway is called twice with identical normalized gateway and key", async () => {
		const t0 = Date.parse("2026-12-15T12:00:00.000Z");
		mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
		const origFetch = globalThis.fetch;

		let fetchCount = 0;
		const quotas = makeQuotas();
		globalThis.fetch = (async () => {
			fetchCount++;
			return new Response(JSON.stringify({ data: quotas }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		const usage = new UsageAction();
		const settings: Settings = { account: "openai|org-1", window: "$balance", interval: 60 };
		const key = createSpyAction("key-gw", "key", settings);

		try {
			await usage.onWillAppear({ action: key, payload: { settings } } as never);
			assert.equal(fetchCount, 1, "initial appear fetches once on default gateway");

			// Calling setGateway with empty/whitespace default settings is a no-op
			usage.setGateway({ gateway: "   ", key: "  " });
			await flush();
			assert.equal(fetchCount, 1, "unchanged default gateway skips refresh");

			// Switching to a custom gateway+key triggers one refresh
			const customUrl = nextGatewayUrl();
			usage.setGateway({ gateway: `  ${customUrl}  `, key: "  token-abc  " });
			await flush();
			assert.equal(fetchCount, 2, "new gateway+key triggers one refresh");

			// Second delivery (e.g. startup onDidReceiveGlobalSettings + getGlobalSettings) with identical normalized values is skipped
			usage.setGateway({ gateway: customUrl, key: "token-abc" });
			await flush();
			assert.equal(fetchCount, 2, "identical normalized gateway+key skips duplicate refresh");

			// Changing only key triggers a refresh
			usage.setGateway({ gateway: customUrl, key: "token-xyz" });
			await flush();
			assert.equal(fetchCount, 3, "changed key triggers refresh");
		} finally {
			usage.onWillDisappear({ action: key } as never);
			globalThis.fetch = origFetch;
			mock.timers.reset();
		}
	});

	it("retries failed setImage and setFeedback pushes on the next draw instead of suppressing them", async () => {
		const t0 = Date.parse("2026-12-15T12:00:00.000Z");
		mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
		const origFetch = globalThis.fetch;

		const quotas = makeQuotas();
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: quotas }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;

		const usage = new UsageAction();
		usage.setGateway({ gateway: nextGatewayUrl() });
		const settings: Settings = { account: "openai|org-1", window: "$balance", interval: 60 };
		const key = createSpyAction("key-fail", "key", settings);
		const dial = createSpyAction("dial-fail", "dial", settings);

		try {
			// Key: first push rejects
			key.failNextPush = true;
			await assert.rejects(
				usage.onWillAppear({ action: key, payload: { settings } } as never),
				/IPC setImage failed/,
			);
			assert.equal(key.images.length, 0, "failed setImage did not record a push");

			// Next draw with the exact same SVG retries and succeeds
			await usage.onDidReceiveSettings({ action: key, payload: { settings } } as never);
			assert.equal(key.images.length, 1, "subsequent draw retries after setImage failure");

			// Following identical draw is deduplicated
			await usage.onDidReceiveSettings({ action: key, payload: { settings } } as never);
			assert.equal(key.images.length, 1, "identical draw after successful retry is deduplicated");

			// Dial: first push rejects
			dial.failNextPush = true;
			await assert.rejects(
				usage.onWillAppear({ action: dial, payload: { settings } } as never),
				/IPC setFeedback failed/,
			);
			assert.equal(dial.feedbacks.length, 0, "failed setFeedback did not record a push");

			// Next draw retries and succeeds
			await usage.onDidReceiveSettings({ action: dial, payload: { settings } } as never);
			assert.equal(dial.feedbacks.length, 1, "subsequent draw retries after setFeedback failure");
		} finally {
			usage.onWillDisappear({ action: key } as never);
			usage.onWillDisappear({ action: dial } as never);
			globalThis.fetch = origFetch;
			mock.timers.reset();
		}
	});

	it("cuts steady-state pushes over 60 seconds across 15 active slots (5x 5h, 5x 7d, 5x balance)", async () => {
		const t0 = Date.parse("2026-12-15T12:00:00.000Z");
		mock.timers.enable({ apis: ["setInterval", "Date"], now: t0 });
		const origFetch = globalThis.fetch;

		const quotas = makeQuotas();
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ data: quotas }), {
				status: 200,
				headers: { "content-type": "application/json" },
			})) as typeof fetch;

		const usage = new UsageAction();
		usage.setGateway({ gateway: nextGatewayUrl() });
		const slots: { group: "5h" | "7d" | "balance"; action: SpyAction }[] = [];

		try {
			for (let i = 0; i < 5; i++) {
				const surface = i % 2 === 0 ? "key" : "dial";
				const settings: Settings = { account: "anthropic|alice@example.com", window: "5h", interval: 60 };
				const act = createSpyAction(`bench-5h-${i}`, surface, settings);
				slots.push({ group: "5h", action: act });
				await usage.onWillAppear({ action: act, payload: { settings } } as never);
			}
			for (let i = 0; i < 5; i++) {
				const surface = i % 2 === 0 ? "key" : "dial";
				const settings: Settings = { account: "anthropic|alice@example.com", window: "7d", interval: 60 };
				const act = createSpyAction(`bench-7d-${i}`, surface, settings);
				slots.push({ group: "7d", action: act });
				await usage.onWillAppear({ action: act, payload: { settings } } as never);
			}
			for (let i = 0; i < 5; i++) {
				const surface = i % 2 === 0 ? "key" : "dial";
				const settings: Settings = { account: "openai|org-1", window: "$balance", interval: 60 };
				const act = createSpyAction(`bench-bal-${i}`, surface, settings);
				slots.push({ group: "balance", action: act });
				await usage.onWillAppear({ action: act, payload: { settings } } as never);
			}

			// Clear initial appear pushes to measure 60 seconds of steady-state (4 ticks of 15s)
			for (const s of slots) {
				s.action.images.length = 0;
				s.action.feedbacks.length = 0;
			}

			for (let tick = 0; tick < 4; tick++) {
				mock.timers.tick(15_000);
				await flush();
			}

			const pushCount = (s: { action: SpyAction }) => s.action.images.length + s.action.feedbacks.length;
			for (const s of slots) {
				const n = pushCount(s);
				if (s.group === "5h") assert.ok(n <= 1, `5h slot ${s.action.id} pushed ${n} times in 60s (expected <= 1)`);
				else assert.equal(n, 0, `${s.group} slot ${s.action.id} pushed ${n} times in 60s (expected 0)`);
			}
		} finally {
			for (const s of slots) usage.onWillDisappear({ action: s.action } as never);
			globalThis.fetch = origFetch;
			mock.timers.reset();
		}
	});
});
