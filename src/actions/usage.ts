import streamDeck, {
	action,
	type DialAction,
	type DialDownEvent,
	type DialRotateEvent,
	type DidReceiveSettingsEvent,
	type KeyAction,
	type KeyDownEvent,
	type KeyUpEvent,
	type SendToPluginEvent,
	SingletonAction,
	type TouchTapEvent,
	type WillAppearEvent,
	type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { JsonValue } from "@elgato/utils";
import { accountId, accountLabel, BALANCE, DEFAULT_GATEWAY, type Gateway, hasReading, type QuotaEntry, readQuotas, viewIndex, viewName, views } from "../quota";
import { renderEntry, renderLoading, renderMessage, type Surface } from "../render";

type Settings = { account?: string; window?: string; show?: "remaining" | "used"; interval?: string | number };
export type GlobalSettings = { gateway?: string; key?: string };

type Slot = {
	action: KeyAction<Settings> | DialAction<Settings>;
	surface: Surface;
	settings: Settings;
	cycle: number;
	fetchedAt: number;
	pressedAt?: number;
	data?: QuotaEntry[];
	error?: string;
	lastImage?: string;
};

const HOLD_MS = 600;
const TICK_MS = 15_000;

const intervalMs = (s: Settings) => Math.max(15, Number(s.interval) || 60) * 1000;

@action({ UUID: "dev.s2m.magpie-quota-sd.usage" })
export class UsageAction extends SingletonAction<Settings> {
	#slots = new Map<string, Slot>();
	#gateway: Gateway = { url: DEFAULT_GATEWAY };
	#timer?: NodeJS.Timeout;

	setGateway(g: GlobalSettings) {
		const next: Gateway = { url: g.gateway?.trim() || DEFAULT_GATEWAY, key: g.key?.trim() || undefined };
		if (next.url === this.#gateway.url && next.key === this.#gateway.key) return;
		this.#gateway = next;
		for (const id of this.#slots.keys()) void this.#refresh(id);
	}

	override async onWillAppear(ev: WillAppearEvent<Settings>) {
		const a = ev.action;
		if (!a.isKey() && !a.isDial()) return;
		this.#slots.set(a.id, { action: a, surface: a.isDial() ? "dial" : "key", settings: ev.payload.settings, cycle: 0, fetchedAt: 0 });
		this.#timer ??= setInterval(() => this.#tick(), TICK_MS);
		await this.#refresh(a.id);
	}

	override onWillDisappear(ev: WillDisappearEvent<Settings>) {
		this.#slots.delete(ev.action.id);
		if (this.#slots.size === 0 && this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<Settings>) {
		const slot = this.#slots.get(ev.action.id);
		if (!slot) return;
		const accountChanged = slot.settings.account !== ev.payload.settings.account;
		slot.settings = ev.payload.settings;
		slot.cycle = 0;
		await this.#draw(slot);
		if (accountChanged) await streamDeck.ui.sendToPropertyInspector({ event: "getWindows", items: this.#windowItems(slot) });
	}

	override onKeyDown(ev: KeyDownEvent<Settings>) {
		const slot = this.#slots.get(ev.action.id);
		if (slot) slot.pressedAt = Date.now();
	}

	override async onKeyUp(ev: KeyUpEvent<Settings>) {
		const slot = this.#slots.get(ev.action.id);
		if (!slot) return;
		if (Date.now() - (slot.pressedAt ?? Date.now()) >= HOLD_MS) await this.#readLive(slot);
		else await this.#step(slot, 1);
	}

	override async onDialRotate(ev: DialRotateEvent<Settings>) {
		const slot = this.#slots.get(ev.action.id);
		if (slot) await this.#step(slot, Math.sign(ev.payload.ticks));
	}

	override async onDialDown(ev: DialDownEvent<Settings>) {
		const slot = this.#slots.get(ev.action.id);
		if (slot) await this.#readLive(slot);
	}

	override async onTouchTap(ev: TouchTapEvent<Settings>) {
		const slot = this.#slots.get(ev.action.id);
		if (!slot) return;
		if (ev.payload.hold) await this.#readLive(slot);
		else await this.#step(slot, 1);
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, Settings>) {
		const p = ev.payload;
		if (!(p instanceof Object) || !("event" in p)) return;
		const slot = this.#slots.get(ev.action.id);
		if (p.event === "getAccounts") {
			const r = await readQuotas(this.#gateway, { maxAgeMs: 5_000 });
			const items = [
				{ value: "", label: "First account with a reading" },
				...(r.data ?? []).map((e) => ({ value: accountId(e), label: accountLabel(e) })),
			];
			await streamDeck.ui.sendToPropertyInspector({ event: "getAccounts", items });
		} else if (p.event === "getWindows" && slot) {
			slot.settings = await ev.action.getSettings();
			await streamDeck.ui.sendToPropertyInspector({ event: "getWindows", items: this.#windowItems(slot) });
		}
	}

	#windowItems(slot: Slot) {
		const entry = this.#pick(slot);
		const own = (entry ? views(entry) : []).filter((w) => !!w).map((w) => ({ value: viewName(w), label: w.aside ? `${w.name} (aside)` : w.name }));
		return [
			{ value: "", label: "Tightest first (auto)" },
			{ value: "5h", label: "5 hours" },
			{ value: "7d", label: "7 days / weekly" },
			{ value: BALANCE, label: entry?.balance ? `Balance (${entry.balance})` : "Balance" },
			...(own.length ? [{ label: entry?.name ?? "This account", children: own }] : []),
		];
	}

	#tick() {
		const now = Date.now();
		for (const [id, slot] of this.#slots) {
			if (now - slot.fetchedAt >= intervalMs(slot.settings)) void this.#refresh(id);
			else void this.#draw(slot);
		}
	}

	async #refresh(id: string, live = false) {
		const slot = this.#slots.get(id);
		if (!slot) return;
		const r = await readQuotas(this.#gateway, { live, maxAgeMs: 10_000 });
		if (r.error && r.error !== slot.error) streamDeck.logger.warn(`Reading ${this.#gateway.url} failed: ${r.error}`);
		slot.data = r.data;
		slot.error = r.error;
		slot.fetchedAt = Date.now();
		await this.#draw(slot);
	}

	async #step(slot: Slot, by: number) {
		if (!by) return;
		slot.cycle += by;
		await this.#draw(slot);
	}

	async #readLive(slot: Slot) {
		await this.#show(slot, renderLoading(slot.surface));
		await this.#refresh(slot.action.id, true);
		const entry = this.#pick(slot);
		const failure = slot.error ?? entry?.readError ?? entry?.error ?? (entry ? undefined : "account not found");
		if (!failure) return;
		streamDeck.logger.warn(`Reading ${entry ? `${entry.provider} (${entry.user ?? ""})` : "magpie"} again failed: ${failure}`);
		await slot.action.showAlert();
	}

	#pick(slot: Slot): QuotaEntry | undefined {
		const all = slot.data ?? [];
		if (slot.settings.account) return all.find((e) => accountId(e) === slot.settings.account);
		return all.find((e) => !e.error && (e.windows ?? []).some(hasReading)) ?? all.find((e) => !e.error) ?? all[0];
	}

	async #show(slot: Slot, image: string) {
		if (image === slot.lastImage) return;
		try {
			if (slot.action.isDial()) await slot.action.setFeedback({ "full-canvas": image });
			else await slot.action.setImage(image);
			slot.lastImage = image;
		} catch (err) {
			slot.lastImage = undefined;
			throw err;
		}
	}

	async #draw(slot: Slot) {
		const { surface } = slot;
		if (!slot.data) {
			if (!slot.error) return this.#show(slot, renderLoading(surface));
			return this.#show(slot, renderMessage(surface, "magpie", slot.error === "magpie off" ? "Not running" : slot.error));
		}
		const entry = this.#pick(slot);
		if (!entry) return this.#show(slot, renderMessage(surface, "magpie", slot.settings.account ? "Account not found" : "No accounts"));

		const list = views(entry);
		const index = (((viewIndex(list, slot.settings.window) + slot.cycle) % list.length) + list.length) % list.length;
		await this.#show(
			slot,
			renderEntry(surface, { entry, window: list[index], showUsed: slot.settings.show === "used", stale: !!slot.error || !!entry.readError }),
		);
	}
}
