/*---------------------------------------------------------------------------------------------
 *  Width-aware text helpers (CJK counts as 2 columns)
 *
 *  Shared by the multi-agent TUI layout and the pinned footer so both measure
 *  text the same way. Kept in its own module to avoid a circular import between
 *  `agentMultiAgentTui.ts` and `agentFooter.ts`.
 *--------------------------------------------------------------------------------------------*/

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(s: string): string {
	return String(s ?? '').replace(ANSI_RE, '');
}

export function charWidth(cp: number): number {
	if (cp === 0) return 0;
	if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 || cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) return 2;
	return 1;
}

export function displayWidth(s: string): number {
	let w = 0;
	for (const ch of stripAnsi(s)) w += charWidth(ch.codePointAt(0) || 0);
	return w;
}

/** Truncate to at most `width` display columns, appending `…` when cut. */
export function truncateToWidth(s: string, width: number): string {
	const text = stripAnsi(s);
	if (width <= 0) return '';
	if (displayWidth(text) <= width) return text;
	let out = '';
	let w = 0;
	for (const ch of text) {
		const cw = charWidth(ch.codePointAt(0) || 0);
		if (w + cw > width - 1) break;
		out += ch;
		w += cw;
	}
	return out + '…';
}

/** Truncate then pad with spaces to exactly `width` display columns. */
export function padToWidth(s: string, width: number): string {
	const t = truncateToWidth(s, width);
	const w = displayWidth(t);
	return t + ' '.repeat(Math.max(0, width - w));
}

/** Truncate then pad with `fill` to exactly `width` display columns. */
export function fitToWidth(s: string, width: number, fill: string): string {
	const t = truncateToWidth(s, width);
	const w = displayWidth(t);
	return t + fill.repeat(Math.max(0, width - w));
}

/** Hard-wrap a line to `width` display columns (no word breaking). */
export function wrapToWidth(s: string, width: number): string[] {
	const text = stripAnsi(s);
	if (width <= 0) return [''];
	if (text.length === 0) return [''];
	const out: string[] = [];
	let cur = '';
	let w = 0;
	for (const ch of text) {
		const cw = charWidth(ch.codePointAt(0) || 0);
		if (w + cw > width && cur.length > 0) {
			out.push(cur);
			cur = '';
			w = 0;
		}
		cur += ch;
		w += cw;
	}
	if (cur.length > 0 || out.length === 0) out.push(cur);
	return out;
}
