/**
 * Full-screen (alternate screen) rendering helpers.
 *
 * In full-screen mode Ink no longer appends output to the terminal's
 * scrollback. Instead it switches to the alternate screen buffer, keeps the
 * whole frame at exactly `rows` lines and repaints only the lines that
 * changed (absolute cursor addressing). Memory usage is therefore bounded
 * by the viewport size regardless of how long the session runs.
 */

import sliceAnsi from 'slice-ansi';
import stringWidth from 'string-width';

/**
 * Enter alternate screen, disable auto-wrap (prevents accidental scrolling
 * when a line is exactly `columns` wide), enable mouse tracking
 * (press/release + drag + wheel, SGR encoding) and hide the cursor.
 */
export const ENTER_FULLSCREEN_SEQUENCE =
	'\u001B[?1049h\u001B[?7l\u001B[?1000h\u001B[?1002h\u001B[?1006h\u001B[?25l\u001B[2J\u001B[H';

/**
 * Disable mouse tracking, restore auto-wrap and leave the alternate screen.
 */
export const LEAVE_FULLSCREEN_SEQUENCE =
	'\u001B[?1006l\u001B[?1002l\u001B[?1000l\u001B[?7h\u001B[?1049l';

// Synchronized output (DEC mode 2026). Terminals that don't support it
// simply ignore the sequence; supporting terminals present the frame
// atomically which removes tearing during partial repaints.
const BEGIN_SYNC = '\u001B[?2026h';
const END_SYNC = '\u001B[?2026l';

const SHOW_CURSOR = '\u001B[?25h';
const HIDE_CURSOR = '\u001B[?25l';

/**
 * Process-wide controller shared with application code (e.g. terminal reset
 * helpers) that must behave differently while full-screen mode is active.
 * Stored on globalThis via Symbol.for so every module copy sees the same one.
 */
export type FullScreenController = {
	isActive: () => boolean;
	requestRepaint: () => void;
	leave: () => void;
};

export const FULLSCREEN_CONTROLLER_KEY = Symbol.for(
	'snow-cli.ink.fullscreen-controller',
);

export const registerFullScreenController = (
	controller: FullScreenController | undefined,
): void => {
	(globalThis as Record<symbol, unknown>)[FULLSCREEN_CONTROLLER_KEY] =
		controller;
};

/**
 * Point on the visible full-screen frame (0-based column / row).
 */
export type FullScreenPoint = {
	x: number;
	y: number;
};

/**
 * In-app text selection for full-screen mode.
 *
 * Mouse tracking is enabled in full-screen mode, so the terminal no longer
 * performs its native selection. The application therefore tracks the drag
 * itself and Ink paints the highlight and extracts the selected text from
 * the last rendered frame. Coordinates are screen based (rows of the
 * visible frame). `bounds` restricts the selection to a rectangular region
 * (e.g. the conversation viewport) so that the scrollbar, header or input
 * box are never part of the copied text. left/top inclusive, right/bottom
 * exclusive.
 */
export type FullScreenSelection = {
	anchor: FullScreenPoint;
	focus: FullScreenPoint;
	bounds: {left: number; top: number; right: number; bottom: number};
};

export type FullScreenFrameState = {
	previousLines: string[];
	previousCursor: string;
	needsClear: boolean;
	/**
	 * Lines of the last frame BEFORE the selection highlight was applied.
	 * Used to extract the selected text.
	 */
	sourceLines: string[];
	selection?: FullScreenSelection;
};

export const createFullScreenFrameState = (): FullScreenFrameState => ({
	previousLines: [],
	previousCursor: '',
	needsClear: true,
	sourceLines: [],
	selection: undefined,
});

// eslint-disable-next-line no-control-regex
const ANSI_RE =
	/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B\[[0-?]*[ -/]*[@-~]|\u001B[@-Z\\-_]/g;

const stripAnsi = (text: string): string => text.replace(ANSI_RE, '');

const INVERSE = '\u001B[7m';
const RESET = '\u001B[0m';

type SelectionRowRange = {row: number; start: number; end: number};

/**
 * Convert a selection into per-row column ranges ([start, end), clamped to
 * the selection bounds). Linear (text-editor like) selection: the first row
 * starts at the anchor, middle rows span the full bounds width and the last
 * row ends at (and includes) the focus column.
 */
const getSelectionRows = (
	selection: FullScreenSelection,
	rows: number,
): SelectionRowRange[] => {
	const {bounds} = selection;
	const left = Math.max(0, bounds.left);
	const right = Math.max(left, bounds.right);
	const top = Math.max(0, bounds.top);
	const bottom = Math.min(rows, bounds.bottom);
	if (right <= left || bottom <= top) {
		return [];
	}

	const clampPoint = (point: FullScreenPoint): FullScreenPoint => ({
		x: Math.min(right - 1, Math.max(left, point.x)),
		y: Math.min(bottom - 1, Math.max(top, point.y)),
	});

	const a = clampPoint(selection.anchor);
	const b = clampPoint(selection.focus);
	const [start, end] =
		a.y < b.y || (a.y === b.y && a.x <= b.x) ? [a, b] : [b, a];

	const ranges: SelectionRowRange[] = [];
	for (let row = start.y; row <= end.y; row++) {
		const colStart = row === start.y ? start.x : left;
		const colEnd = row === end.y ? end.x + 1 : right;
		if (colEnd > colStart) {
			ranges.push({row, start: colStart, end: colEnd});
		}
	}

	return ranges;
};

const padToWidth = (text: string, width: number): string => {
	const missing = width - stringWidth(stripAnsi(text));
	return missing > 0 ? text + ' '.repeat(missing) : text;
};

/**
 * Paint columns [start, end) of `line` in inverse video.
 */
const highlightLine = (line: string, start: number, end: number): string => {
	const before = padToWidth(sliceAnsi(line, 0, start), start);
	const middle = padToWidth(
		stripAnsi(sliceAnsi(line, start, end)),
		end - start,
	);
	const after = sliceAnsi(line, end);
	return `${before}${RESET}${INVERSE}${middle}${RESET}${after}`;
};

/**
 * Plain text currently covered by the selection (taken from the last
 * rendered frame). Trailing spaces of every row are trimmed.
 */
export const getFullScreenSelectionText = (
	state: FullScreenFrameState,
): string => {
	if (!state.selection) {
		return '';
	}

	return getSelectionRows(state.selection, state.sourceLines.length)
		.map(({row, start, end}) =>
			stripAnsi(sliceAnsi(state.sourceLines[row] ?? '', start, end)).trimEnd(),
		)
		.join('\n');
};

/**
 * Build the escape sequence that brings the screen from `state` to the new
 * frame. Returns an empty string when nothing changed. Mutates `state`.
 *
 * @param output Rendered frame (lines joined by `\n`).
 * @param rows Terminal height.
 * @param cursor Absolute cursor position relative to the top of `output`.
 */
export const buildFullScreenFrame = (
	state: FullScreenFrameState,
	output: string,
	rows: number,
	cursor: {x: number; y: number} | undefined,
): {sequence: string; cropTop: number} => {
	const safeRows = Math.max(1, rows);
	let lines = output.split('\n');
	let cropTop = 0;

	// Frame taller than the screen: keep the bottom part (input box lives
	// there), exactly like a normal terminal would after scrolling.
	if (lines.length > safeRows) {
		cropTop = lines.length - safeRows;
		lines = lines.slice(cropTop);
	}

	let body = '';

	if (state.needsClear) {
		body += '\u001B[2J';
		state.previousLines = [];
		state.needsClear = false;
	}

	// Keep the un-highlighted frame for selection text extraction, then
	// paint the selection (inverse video) on top of it.
	state.sourceLines = lines.slice(0, safeRows);
	const highlighted = new Map<number, {start: number; end: number}>();
	if (state.selection) {
		for (const range of getSelectionRows(state.selection, safeRows)) {
			highlighted.set(range.row, range);
		}
	}

	const nextLines: string[] = [];
	for (let row = 0; row < safeRows; row++) {
		const range = highlighted.get(row);
		const line = range
			? highlightLine(lines[row] ?? '', range.start, range.end)
			: lines[row] ?? '';
		nextLines.push(line);

		if (state.previousLines[row] !== line) {
			// Erase the whole line first, then draw. Erasing *after* drawing
			// (EL 0) would wipe the last column when the line is exactly
			// `columns` wide because the cursor is in the pending-wrap state.
			body += `\u001B[${row + 1};1H\u001B[2K${line}\u001B[0m`;
		}
	}

	state.previousLines = nextLines;

	let cursorSequence = HIDE_CURSOR;
	if (cursor) {
		const y = cursor.y - cropTop;
		if (y >= 0 && y < safeRows) {
			cursorSequence = `\u001B[${y + 1};${
				Math.max(0, cursor.x) + 1
			}H${SHOW_CURSOR}`;
		}
	}

	if (body.length === 0 && cursorSequence === state.previousCursor) {
		return {sequence: '', cropTop};
	}

	state.previousCursor = cursorSequence;

	// Hide the cursor while painting so it doesn't visibly jump around.
	return {
		sequence: BEGIN_SYNC + HIDE_CURSOR + body + cursorSequence + END_SYNC,
		cropTop,
	};
};
