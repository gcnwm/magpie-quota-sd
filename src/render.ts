import type { QuotaEntry, QuotaWindow } from "./quota";

export type Surface = "key" | "dial";

const FONT =
	process.platform === "win32"
		? "'Segoe UI Variable','Segoe UI','Microsoft YaHei',sans-serif"
		: "-apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif";
const LOW = "#FF6764";
const MARK =
	'<path d="M8.7 31.3A16 16 0 1 1 31.3 31.3" stroke-width="3.5" opacity=".35"/><path d="M8.7 31.3A16 16 0 0 1 28.5 6.4" stroke-width="3.5"/><path d="M20 20l6-8" stroke-width="3"/><circle cx="20" cy="20" r="2.6" fill="#fff" stroke="none"/>';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Width of one glyph at font size 1, for a semibold UI face. */
const glyph = (c: string) =>
	/\s/u.test(c) ? 0.33 : /[ilI1|.,:;'!`]/u.test(c) ? 0.3 : /[MW@#%&]/u.test(c) ? 0.85 : /[0-9]/u.test(c) ? 0.58 : /[A-Z]/u.test(c) ? 0.64 : c.codePointAt(0)! > 767 ? 1 : 0.56;
/** Stream Deck draws large figures a little wider than the table above. */
const WIDEN = 1.1;
/** A figure's decimals (".56") are drawn at this share of its size. */
const CENTS = 0.6;

const isCents = (part: string) => /^\.\d+$/.test(part);
const parts = (s: string, cents: boolean) => (cents ? s.split(/(\.\d+)/).filter(Boolean) : [s]);
const em = (s: string, cents = false) =>
	parts(s, cents).reduce((n, p) => n + [...p].reduce((m, c) => m + glyph(c), 0) * (cents && isCents(p) ? CENTS : 1), 0);

function clip(s: string, width: number, size: number, cents = false) {
	if (em(s, cents) * size <= width) return s;
	const out = [...s];
	while (out.length > 1 && (em(out.join(""), cents) + 0.6) * size > width) out.pop();
	return `${out.join("").trimEnd()}…`;
}

const fit = (s: string, width: number, max: number, min = 14, cents = false) =>
	Math.max(min, Math.min(max, Math.floor(width / Math.max(em(s, cents), 0.1))));

type Text = { x: number; y: number; size: number; text: string; width: number; muted?: boolean; color?: string; end?: boolean; cents?: boolean };

function textEl({ x, y, size, text, width, muted, color, end, cents = false }: Text) {
	if (!text) return "";
	const body = parts(clip(text, width, size, cents), cents)
		.map((p) => (cents && isCents(p) ? `<tspan font-size="${Math.round(size * CENTS)}">${esc(p)}</tspan>` : esc(p)))
		.join("");
	return `<text x="${x}" y="${y}"${end ? ' text-anchor="end"' : ""} font-family="${FONT}" font-size="${size}" font-weight="600" fill="${color ?? "#fff"}"${muted ? ' fill-opacity=".5"' : ""}>${body}</text>`;
}

/** A large figure, its decimals smaller, at the biggest size that fits `width`. */
const figure = (x: number, y: number, value: string, width: number, max: number, color?: string) =>
	textEl({ x, y, size: fit(value, width / WIDEN, max, 14, true), text: value, width: width / WIDEN, color, cents: true });

/** A rounded meter: a faint track and its fill, from the bottom when vertical, from the left when not. */
function meter(x: number, y: number, w: number, h: number, percent: number, color = "#fff") {
	const share = Math.max(0, Math.min(100, percent)) / 100;
	const track = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="4" fill="#fff" fill-opacity=".1"/>`;
	if (share <= 0) return track;
	const fill = h > w ? `x="${x}" y="${(y + h * (1 - share)).toFixed(2)}" width="${w}" height="${(h * share).toFixed(2)}"` : `x="${x}" y="${y}" width="${(w * share).toFixed(2)}" height="${h}"`;
	return `${track}<rect ${fill} rx="4" fill="${color}"/>`;
}

const svg = (w: number, h: number, body: string, dim?: boolean) =>
	`data:image/svg+xml,${encodeURIComponent(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="#111"/><g${dim ? ' opacity=".5"' : ""}>${body}</g></svg>`,
	)}`;

/** What one key or dial shows, before it is laid out for either. */
type Face = {
	caption: string;
	value: string;
	/** What the value is of: the window's name, "Balance"… */
	label?: string;
	/** Under it: when the window starts again, a unit, an account. */
	detail?: string;
	/** A share used or left, drawn as a meter; none for a balance or a message. */
	percent?: number;
	showUsed?: boolean;
	color?: string;
	dim?: boolean;
	message?: boolean;
};

function paintKey(f: Face) {
	const width = f.percent === undefined ? 116 : 100;
	const body = [
		textEl({ x: 16, y: 33, size: 18, text: f.caption, width }),
		figure(16, 72, f.value, width, 32, f.color),
		textEl({ x: 16, y: 101, size: 18, text: f.label && f.showUsed && f.percent !== undefined ? `${f.label} used` : (f.label ?? ""), width, muted: true }),
		textEl({ x: 16, y: 123, size: 18, text: f.detail ?? "", width, muted: true }),
		f.percent === undefined ? "" : meter(120, 16, 8, 112, f.percent, f.color),
	].join("");
	return svg(144, 144, body, f.dim);
}

function paintDial(f: Face) {
	const label = f.message ? "" : (f.label ?? "").replace(/^(\d+)\s*(h|d)(?:ours?|ays?)$/i, (_, n: string, u: string) => `${n}${u.toLowerCase()}`);
	const labelW = label ? Math.min(em(label) * 16 + 2, 80, Math.max(56, 144 - em(f.caption) * 16)) : 0;
	const head =
		`<g transform="translate(12 12) scale(.5)" fill="none" stroke="#fff" stroke-linecap="round">${MARK}</g>` +
		textEl({ x: 36, y: 27, size: 16, text: f.caption, width: 152 - labelW - (labelW ? 8 : 0) }) +
		textEl({ x: 188, y: 27, size: 16, text: label, width: labelW, muted: true, end: true });

	if (f.message) {
		const [l1 = "", l2 = ""] = wrap([f.label, f.detail].filter(Boolean).join(" "), 176, 16, 2);
		return svg(200, 100, head + textEl({ x: 12, y: 62, size: 16, text: l1, width: 176, muted: true }) + textEl({ x: 12, y: 84, size: 16, text: l2, width: 176, muted: true }), f.dim);
	}

	if (f.percent === undefined) {
		const detailW = f.detail ? Math.min(80, em(f.detail) * 16 + 2) : 0;
		const valueW = 176 - detailW - (detailW ? 8 : 0);
		return svg(
			200,
			100,
			head + figure(12, 80, f.value, valueW, 30, f.color) + textEl({ x: 188, y: 80, size: 16, text: f.detail ?? "", width: detailW, muted: true, end: true }),
			f.dim,
		);
	}

	const value = `${f.value} ${f.showUsed ? "used" : "left"}`;
	const detailW = 176 - Math.min(96, em(value) * 16 + 2) - 8;
	return svg(
		200,
		100,
		head +
			meter(12, 46, 176, 8, f.percent, f.color) +
			textEl({ x: 12, y: 84, size: 16, text: value, width: 96, color: f.color }) +
			textEl({ x: 188, y: 84, size: 16, text: f.detail ?? "", width: detailW, muted: true, end: true }),
		f.dim,
	);
}

const paint = (surface: Surface, f: Face) => (surface === "dial" ? paintDial(f) : paintKey(f));

/** When a window starts again: the time left under a day ("4h56m"), else the date ("Dec 11"). */
export function resetText(iso?: string, now = Date.now()) {
	const at = iso ? Date.parse(iso) : NaN;
	if (Number.isNaN(at)) return undefined;
	const mins = Math.max(0, Math.round((at - now) / 60_000));
	if (mins < 60) return `${mins}m`;
	if (mins < 24 * 60) return `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
	return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

function wrap(message: string, width: number, size: number, max: number) {
	const lines: string[] = [];
	let line = "";
	for (const word of message.split(/(\s+)/)) {
		if (em(line + word) * size > width && line.trim()) {
			lines.push(line.trim());
			line = word.trimStart();
		} else line += word;
	}
	if (line.trim()) lines.push(line.trim());
	if (lines.length > max) lines.splice(max - 1, Infinity, `${lines[max - 1]} ${lines[max]}…`);
	return lines;
}

function messageFace(caption: string, message: string, dim?: boolean): Face {
	const [label, detail] = wrap(message, 116, 18, 2);
	return { caption, value: "—", label, detail, dim, message: true };
}

export const renderMessage = (surface: Surface, caption: string, message: string) => paint(surface, messageFace(caption, message));

export function renderLoading(surface: Surface) {
	const bar = (x: number, y: number, w: number, h: number) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.min(8, h / 2)}" fill="#fff" fill-opacity=".1"/>`;
	if (surface === "dial") return svg(200, 100, bar(12, 12, 20, 20) + bar(36, 13, 72, 18) + bar(12, 46, 176, 8) + bar(12, 70, 64, 18) + bar(124, 70, 64, 18));
	return svg(144, 144, bar(16, 18, 64, 18) + bar(16, 45, 72, 32) + bar(16, 86, 64, 18) + bar(16, 108, 72, 18) + bar(120, 16, 8, 112));
}

export type View = { entry: QuotaEntry; window?: QuotaWindow; showUsed: boolean; stale: boolean };

function describe({ entry, window: w, showUsed, stale: dim }: View, surface: Surface): Face {
	const caption = entry.name || entry.provider;
	if (entry.error && !w) return messageFace(caption, entry.error, dim);

	if (!w) {
		const [, big, unit] = (entry.balance ?? "—").match(/^(\S+)\s+(\p{L}.*)$/u) ?? [, entry.balance ?? "—", ""];
		const who = entry.kind === "balance" ? entry.user : entry.plan;
		return surface === "dial"
			? { caption, value: big, label: who ?? "Balance", detail: unit, dim }
			: { caption, value: big, label: unit || "Balance", detail: unit ? (who ?? "Balance") : who, dim };
	}

	const reset = resetText(w.resetsAt);
	if (w.unlimited) return { caption, value: "∞", label: w.name, detail: "Unlimited", percent: 100, dim };

	if (w.used === undefined) {
		const value = w.balance !== undefined ? (w.balanceText ?? w.balance.toLocaleString("en-US")) : (w.display ?? "—");
		return { caption, value, label: w.name, detail: w.balance !== undefined ? (w.unit ?? "left") : reset, dim };
	}

	const remaining = Math.max(0, Math.min(100, w.remaining ?? 100 - w.used));
	const shown = showUsed ? Math.max(0, w.used) : remaining;
	const resets = entry.resets?.count;
	const withResets = reset && resets ? `${reset} · ${resets} reset${resets === 1 ? "" : "s"}` : undefined;
	const room = surface === "dial" ? 80 : 100;
	return {
		caption,
		value: `${Math.round(shown)}%`,
		label: w.name,
		detail: (withResets && em(withResets) * (surface === "dial" ? 16 : 18) <= room ? withResets : reset) || w.display || entry.plan,
		percent: Math.min(100, shown),
		showUsed,
		color: remaining <= 10 ? LOW : undefined,
		dim,
	};
}

export const renderEntry = (surface: Surface, view: View) => paint(surface, describe(view, surface));
