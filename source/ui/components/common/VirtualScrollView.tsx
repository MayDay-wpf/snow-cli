import React, {
	useCallback,
	useEffect,
	useLayoutEffect,
	useReducer,
	useRef,
} from 'react';
import {
	Box,
	Text,
	useInput,
	useMouse,
	useStdout,
	setFullScreenSelection,
	getFullScreenSelectionText,
} from 'ink';
import type {DOMElement, MouseEvent, FullScreenPoint} from 'ink';

/**
 * Lines scrolled per mouse wheel notch.
 */
const WHEEL_STEP = 3;

/**
 * Upper bound of consecutive self-triggered re-measure passes. Protects
 * against pathological layouts whose height oscillates between renders.
 */
const MAX_REMEASURE_PASSES = 6;

/**
 * Children may change their own height through internal state (spinners,
 * expanding panels...) without re-rendering this component. A cheap
 * periodic check of the Yoga layout keeps cached heights in sync.
 */
const REMEASURE_INTERVAL_MS = 250;

type Props<T extends object> = {
	/**
	 * Items to render. Item object identity is used as height-cache key, so
	 * an updated item MUST be a new object (the usual immutable React style).
	 */
	readonly items: readonly T[];
	readonly renderItem: (item: T, index: number) => React.ReactNode;
	/**
	 * Height guess (in terminal rows) for items that were never rendered.
	 */
	readonly estimateItemHeight: (item: T) => number;
	/**
	 * Total width including the 1-column scrollbar.
	 */
	readonly width: number;
	/**
	 * Any change invalidates every cached height (width, display modes...).
	 */
	readonly layoutKey: string;
	/**
	 * Live content rendered after the last item (interactive prompts,
	 * running command output...). It is always mounted so interactive
	 * components keep their state while the user scrolls through history.
	 */
	readonly footer?: React.ReactNode;
	/**
	 * Whenever this value changes the view jumps back to the bottom.
	 */
	readonly stickToBottomKey?: string | number;
	readonly keyboardActive?: boolean;
	readonly mouseActive?: boolean;
	readonly thumbColor?: string;
	readonly trackColor?: string;
	/**
	 * Called with the selected plain text when the user finishes a mouse
	 * drag selection inside the viewport. Mouse tracking disables the
	 * terminal's native selection in full-screen mode, so selection is
	 * implemented in-app (highlight painted by Ink).
	 */
	readonly onSelectionCopy?: (text: string) => void;
	/**
	 * True when older items exist above the loaded window. Scrolling to the
	 * top asks the parent for another page.
	 */
	readonly hasMoreBefore?: boolean;
	/**
	 * True while the parent is fetching the previous page. Guards repeated
	 * triggers for asynchronous loaders.
	 */
	readonly loadingBefore?: boolean;
	readonly onLoadMoreBefore?: () => void;
	/**
	 * Notifies when the view leaves / returns to the bottom sticky state.
	 * The paged conversation uses this to freeze the loaded window while the
	 * user reads history and to drop it again at the bottom.
	 */
	readonly onStickyChange?: (sticky: boolean) => void;
};

type RenderInfo<T> = {
	start: number;
	items: T[];
	usedHeights: number[];
	firstVisible: number;
	sticky: boolean;
	hasFooter: boolean;
};

type ScrollbarGeometry = {
	x: number;
	y: number;
	height: number;
};

type ViewportGeometry = {
	left: number;
	top: number;
	width: number;
	height: number;
};

type SelectionDrag = {
	anchor: FullScreenPoint;
	focus: FullScreenPoint;
	moved: boolean;
};

type LayoutSnapshot<T> = {
	items: readonly T[];
	anchorItem: T | undefined;
	anchorOffset: number;
};

const clamp = (value: number, min: number, max: number) =>
	Math.min(max, Math.max(min, value));

/**
 * Index of the first item (offsets has length n + 1, ascending) that ends
 * after `position`.
 */
const findItemAt = (offsets: number[], count: number, position: number) => {
	let low = 0;
	let high = count;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (offsets[mid + 1]! <= position) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}

	return low;
};

const getAbsolutePosition = (node: DOMElement) => {
	let x = 0;
	let y = 0;
	let current: DOMElement | undefined = node;
	while (current?.yogaNode) {
		x += current.yogaNode.getComputedLeft();
		y += current.yogaNode.getComputedTop();
		current = current.parentNode;
	}

	return {x, y};
};

const measureNode = (node: DOMElement | undefined): number | undefined => {
	if (!node?.yogaNode) {
		return undefined;
	}

	return Math.max(0, Math.round(node.yogaNode.getComputedHeight()));
};

function Scrollbar({
	height,
	contentHeight,
	scrollTop,
	thumbColor,
	trackColor,
}: {
	height: number;
	contentHeight: number;
	scrollTop: number;
	thumbColor?: string;
	trackColor?: string;
}) {
	if (height <= 0 || contentHeight <= height) {
		return <Box width={1} flexShrink={0} />;
	}

	const maxScroll = contentHeight - height;
	const thumbSize = clamp(
		Math.round((height * height) / contentHeight),
		1,
		height,
	);
	const thumbTop = Math.round(
		(clamp(scrollTop, 0, maxScroll) / maxScroll) * (height - thumbSize),
	);

	const rows: React.ReactNode[] = [];
	for (let row = 0; row < height; row++) {
		const isThumb = row >= thumbTop && row < thumbTop + thumbSize;
		rows.push(
			isThumb ? (
				<Text key={row} color={thumbColor}>
					█
				</Text>
			) : (
				<Text key={row} color={trackColor} dimColor>
					│
				</Text>
			),
		);
	}

	return (
		<Box flexDirection="column" width={1} flexShrink={0}>
			{rows}
		</Box>
	);
}

/**
 * Fixed-height, virtualized, bottom-sticky scroll container for the
 * full-screen TUI. Only items intersecting the viewport (plus overscan) are
 * mounted, so render cost and memory stay bounded no matter how long the
 * conversation grows. Item heights are measured from the Yoga layout after
 * each commit and cached per item object.
 *
 * Interaction: mouse wheel, PageUp / PageDown, click or drag on scrollbar.
 */
export default function VirtualScrollView<T extends object>({
	items,
	renderItem,
	estimateItemHeight,
	width,
	layoutKey,
	footer,
	stickToBottomKey,
	keyboardActive = true,
	mouseActive = true,
	thumbColor,
	trackColor,
	onSelectionCopy,
	hasMoreBefore = false,
	loadingBefore = false,
	onLoadMoreBefore,
	onStickyChange,
}: Props<T>) {
	const [, forceUpdate] = useReducer((value: number) => value + 1, 0);
	const {stdout} = useStdout();

	const viewportRef = useRef<DOMElement | null>(null);
	const innerRef = useRef<DOMElement | null>(null);
	const rowRef = useRef<DOMElement | null>(null);

	const heightCacheRef = useRef(new WeakMap<T, number>());
	const estimateCacheRef = useRef(new WeakMap<T, number>());
	const layoutKeyRef = useRef(layoutKey);

	const viewportHeightRef = useRef(
		Math.max(1, (process.stdout.rows || 24) - 8),
	);
	const footerHeightRef = useRef(0);
	const scrollTopRef = useRef(0);
	const stickyRef = useRef(true);
	/**
	 * True after the user manually scrolled away from the bottom. While set,
	 * content growth/shrink must not re-attach the viewport to the bottom.
	 */
	const holdPagingRef = useRef(false);
	const maxScrollRef = useRef(0);
	const draggingRef = useRef(false);
	const geometryRef = useRef<ScrollbarGeometry>({x: -1, y: -1, height: 0});
	const viewportGeometryRef = useRef<ViewportGeometry>({
		left: 0,
		top: 0,
		width: 0,
		height: 0,
	});
	const selectionDragRef = useRef<SelectionDrag | null>(null);
	const hasSelectionRef = useRef(false);
	const onSelectionCopyRef = useRef(onSelectionCopy);
	onSelectionCopyRef.current = onSelectionCopy;
	const onLoadMoreBeforeRef = useRef(onLoadMoreBefore);
	onLoadMoreBeforeRef.current = onLoadMoreBefore;
	const hasMoreBeforeRef = useRef(hasMoreBefore);
	hasMoreBeforeRef.current = hasMoreBefore;
	const loadingBeforeRef = useRef(loadingBefore);
	loadingBeforeRef.current = loadingBefore;
	const onStickyChangeRef = useRef(onStickyChange);
	onStickyChangeRef.current = onStickyChange;
	const canLoadMoreRef = useRef(true);
	const pendingLoadItemCountRef = useRef<number | null>(null);
	const itemCountRef = useRef(items.length);
	itemCountRef.current = items.length;
	const layoutSnapshotRef = useRef<LayoutSnapshot<T> | null>(null);
	const itemKeysRef = useRef(new WeakMap<T, number>());
	const nextItemKeyRef = useRef(0);
	const remeasurePassesRef = useRef(0);
	const renderInfoRef = useRef<RenderInfo<T>>({
		start: 0,
		items: [],
		usedHeights: [],
		firstVisible: 0,
		sticky: true,
		hasFooter: false,
	});

	// Width / display mode changes invalidate every measured height.
	const layoutChanged = layoutKeyRef.current !== layoutKey;
	if (layoutChanged) {
		layoutKeyRef.current = layoutKey;
		heightCacheRef.current = new WeakMap();
		estimateCacheRef.current = new WeakMap();
	}

	const stickKeyRef = useRef(stickToBottomKey);
	if (stickKeyRef.current !== stickToBottomKey) {
		stickKeyRef.current = stickToBottomKey;
		stickyRef.current = true;
		holdPagingRef.current = false;
	}

	// ---- Layout computation ------------------------------------------------
	const viewportHeight = viewportHeightRef.current;
	const count = items.length;
	const heights: number[] = new Array(count);
	const offsets: number[] = new Array(count + 1);
	const heightCache = heightCacheRef.current;
	const estimateCache = estimateCacheRef.current;

	let total = 0;
	for (let index = 0; index < count; index++) {
		const item = items[index]!;
		let height = heightCache.get(item);
		if (height === undefined) {
			height = estimateCache.get(item);
			if (height === undefined) {
				height = Math.max(0, Math.round(estimateItemHeight(item)));
				estimateCache.set(item, height);
			}
		}

		heights[index] = height;
		offsets[index] = total;
		total += height;
	}

	offsets[count] = total;

	const hasFooter = footer !== undefined && footer !== null;
	const contentHeight = total + (hasFooter ? footerHeightRef.current : 0);
	const maxScroll = Math.max(0, contentHeight - viewportHeight);
	// A shrink can clamp the old position to the bottom. Do not re-attach to
	// the bottom while the user is reading history.
	if (
		!stickyRef.current &&
		!holdPagingRef.current &&
		scrollTopRef.current >= maxScroll
	) {
		stickyRef.current = true;
	}

	let sticky = stickyRef.current;
	let scrollTop = sticky
		? maxScroll
		: clamp(scrollTopRef.current, 0, maxScroll);

	// Prepending a page must not move the text the user is looking at. Keep
	// the previously first visible item at the same offset inside the
	// viewport by adding the height of everything inserted before it.
	const previousLayout = layoutSnapshotRef.current;
	if (
		!sticky &&
		!layoutChanged &&
		previousLayout &&
		previousLayout.items !== items &&
		previousLayout.anchorItem !== undefined
	) {
		const anchorIndex = items.indexOf(previousLayout.anchorItem);
		if (anchorIndex >= 0) {
			scrollTop = clamp(
				offsets[anchorIndex]! + previousLayout.anchorOffset,
				0,
				maxScroll,
			);
		}
	}

	// While the user is reading history (holdPaging), keep the position even
	// if the content no longer overflows the viewport.
	if (!sticky && scrollTop >= maxScroll && !holdPagingRef.current) {
		sticky = true;
		scrollTop = maxScroll;
	}

	stickyRef.current = sticky;
	scrollTopRef.current = scrollTop;
	maxScrollRef.current = maxScroll;

	const overscan = Math.max(8, viewportHeight);
	const windowStart = Math.max(0, scrollTop - overscan);
	const windowEnd = scrollTop + viewportHeight + overscan;

	const start = findItemAt(offsets, count, windowStart);
	let end = start;
	if (sticky) {
		end = count;
	} else {
		while (end < count && offsets[end]! < windowEnd) {
			end++;
		}
	}

	const firstVisible = findItemAt(offsets, count, scrollTop);

	// Remember where the viewport starts so a prepended page can be offset
	// out in the next layout pass (see the anchor adjustment above).
	const anchorItem = firstVisible < count ? items[firstVisible] : undefined;
	layoutSnapshotRef.current = {
		items,
		anchorItem,
		anchorOffset:
			anchorItem !== undefined ? scrollTop - offsets[firstVisible]! : 0,
	};

	// Re-arm the top loader once the loaded page has been applied, the
	// viewport moved away from the top, or there is nothing left to load.
	// Item count comparison is required because a short conversation can
	// stay at scrollTop 0 even after a page was prepended.
	const loadApplied =
		pendingLoadItemCountRef.current !== null &&
		pendingLoadItemCountRef.current !== count;
	if (!hasMoreBefore || loadApplied || scrollTop > 0) {
		pendingLoadItemCountRef.current = null;
		canLoadMoreRef.current = true;
	}

	// Sticky + overflowing: anchor the content to the viewport bottom with
	// flex-end. Bottom alignment then stays exact even while live content
	// (footer) changes height between measurements.
	const anchorBottom = sticky && contentHeight > viewportHeight;
	const marginTop = anchorBottom
		? 0
		: (start < count ? offsets[start]! : total) - scrollTop;

	const visibleItems = items.slice(start, end);
	renderInfoRef.current = {
		start,
		items: visibleItems,
		usedHeights: heights.slice(start, end),
		firstVisible,
		sticky,
		hasFooter,
	};

	// ---- Measurement -------------------------------------------------------
	const measure = useCallback((): boolean => {
		let changed = false;
		let anchorDelta = 0;

		const viewportMeasured = measureNode(viewportRef.current ?? undefined);
		if (
			viewportMeasured !== undefined &&
			viewportMeasured !== viewportHeightRef.current
		) {
			viewportHeightRef.current = viewportMeasured;
			changed = true;
		}

		const info = renderInfoRef.current;
		const children = innerRef.current?.childNodes ?? [];
		const cache = heightCacheRef.current;

		for (let k = 0; k < info.items.length; k++) {
			const measured = measureNode(children[k] as DOMElement | undefined);
			if (measured === undefined) {
				continue;
			}

			const item = info.items[k]!;
			const previous = cache.get(item) ?? info.usedHeights[k]!;
			if (measured !== previous) {
				changed = true;
				// Keep the first visible line anchored when items above it
				// turn out taller/shorter than assumed.
				if (!info.sticky && info.start + k < info.firstVisible) {
					anchorDelta += measured - previous;
				}
			}

			cache.set(item, measured);
		}

		if (info.hasFooter) {
			const measured = measureNode(
				children[info.items.length] as DOMElement | undefined,
			);
			if (measured !== undefined && measured !== footerHeightRef.current) {
				footerHeightRef.current = measured;
				changed = true;
			}
		}

		if (anchorDelta !== 0 && !stickyRef.current) {
			scrollTopRef.current += anchorDelta;
		}

		const row = rowRef.current;
		if (row?.yogaNode) {
			const position = getAbsolutePosition(row);
			geometryRef.current = {
				x: Math.round(position.x + row.yogaNode.getComputedWidth() - 1),
				y: Math.round(position.y),
				height: viewportHeightRef.current,
			};
		}

		const viewport = viewportRef.current;
		if (viewport?.yogaNode) {
			const position = getAbsolutePosition(viewport);
			viewportGeometryRef.current = {
				left: Math.round(position.x),
				top: Math.round(position.y),
				width: Math.round(viewport.yogaNode.getComputedWidth()),
				height: viewportHeightRef.current,
			};
		}

		return changed;
	}, []);

	// Runs after every commit; Ink has already computed the Yoga layout in
	// resetAfterCommit, which precedes layout effects.
	useLayoutEffect(() => {
		if (measure()) {
			if (remeasurePassesRef.current < MAX_REMEASURE_PASSES) {
				remeasurePassesRef.current++;
				forceUpdate();
			}
		} else {
			remeasurePassesRef.current = 0;
		}
	});

	useEffect(() => {
		const timer = setInterval(() => {
			if (measure()) {
				remeasurePassesRef.current = 0;
				forceUpdate();
			}
		}, REMEASURE_INTERVAL_MS);
		return () => {
			clearInterval(timer);
		};
	}, [measure]);

	// Let the paged conversation freeze / release its loaded window when the
	// user leaves / returns to the bottom.
	useEffect(() => {
		onStickyChangeRef.current?.(sticky);
	}, [sticky]);

	// ---- Scrolling ---------------------------------------------------------
	const requestMoreBefore = useCallback(() => {
		if (!hasMoreBeforeRef.current || loadingBeforeRef.current) {
			return;
		}

		if (!canLoadMoreRef.current) {
			return;
		}

		canLoadMoreRef.current = false;
		pendingLoadItemCountRef.current = itemCountRef.current;
		onLoadMoreBeforeRef.current?.();
	}, []);

	const scrollTo = useCallback(
		(target: number) => {
			const max = maxScrollRef.current;
			const next = clamp(Math.round(target), 0, max);
			const current = stickyRef.current
				? maxScrollRef.current
				: scrollTopRef.current;
			const wantsEarlier = next <= 0 && hasMoreBeforeRef.current;

			// At the top of the loaded window the user is reading history, not
			// following the bottom, even if the current window does not
			// overflow the viewport yet.
			const nextSticky = next >= max && !wantsEarlier;

			if (next < current || wantsEarlier) {
				holdPagingRef.current = true;
			}

			if (nextSticky) {
				holdPagingRef.current = false;
			}

			// Commit the detached state before asking the parent for a page.
			// Otherwise a synchronous page load can render while this view
			// still reports sticky=true and immediately reset the window.
			if (next !== scrollTopRef.current || nextSticky !== stickyRef.current) {
				stickyRef.current = nextSticky;
				scrollTopRef.current = next;
				forceUpdate();
			}

			if (wantsEarlier) {
				requestMoreBefore();
			}
		},
		[requestMoreBefore],
	);

	const scrollBy = useCallback(
		(delta: number) => {
			const current = stickyRef.current
				? maxScrollRef.current
				: scrollTopRef.current;
			scrollTo(current + delta);
		},
		[scrollTo],
	);

	const scrollToRow = useCallback(
		(screenRow: number) => {
			const geometry = geometryRef.current;
			if (geometry.height <= 0) {
				return;
			}

			const ratio = clamp(
				(screenRow - geometry.y) / Math.max(1, geometry.height - 1),
				0,
				1,
			);
			scrollTo(ratio * maxScrollRef.current);
		},
		[scrollTo],
	);

	// ---- Text selection ----------------------------------------------------
	// Full-screen mode enables terminal mouse tracking (wheel / scrollbar),
	// which disables the terminal's native text selection. Selection is
	// therefore implemented in-app: drag inside the viewport to select,
	// releasing the button copies the text. Ink paints the highlight as an
	// overlay on the last frame and extracts the text from it.
	const clearSelection = useCallback(() => {
		selectionDragRef.current = null;
		if (hasSelectionRef.current) {
			hasSelectionRef.current = false;
			setFullScreenSelection(undefined, stdout);
		}
	}, [stdout]);

	const applySelection = useCallback(
		(drag: SelectionDrag) => {
			const viewport = viewportGeometryRef.current;
			hasSelectionRef.current = true;
			setFullScreenSelection(
				{
					anchor: drag.anchor,
					focus: drag.focus,
					bounds: {
						left: viewport.left,
						top: viewport.top,
						right: viewport.left + viewport.width,
						bottom: viewport.top + viewport.height,
					},
				},
				stdout,
			);
		},
		[stdout],
	);

	const isInsideViewport = (column: number, row: number) => {
		const viewport = viewportGeometryRef.current;
		return (
			viewport.width > 0 &&
			viewport.height > 0 &&
			column >= viewport.left &&
			column < viewport.left + viewport.width &&
			row >= viewport.top &&
			row < viewport.top + viewport.height
		);
	};

	useInput(
		(_input, key) => {
			// Any key press dismisses a visible selection highlight.
			clearSelection();
			const page = Math.max(1, viewportHeightRef.current - 1);
			if (key.pageUp) {
				scrollBy(-page);
			} else if (key.pageDown) {
				scrollBy(page);
			}
		},
		{isActive: keyboardActive},
	);

	useMouse(
		(event: MouseEvent) => {
			const column = event.x - 1;
			const row = event.y - 1;

			switch (event.action) {
				case 'wheelUp': {
					// Screen-based selection would point at different text
					// after scrolling, so drop it.
					clearSelection();
					scrollBy(-WHEEL_STEP);
					break;
				}

				case 'wheelDown': {
					clearSelection();
					scrollBy(WHEEL_STEP);
					break;
				}

				case 'press': {
					clearSelection();
					if (event.button !== 'left') {
						break;
					}

					const geometry = geometryRef.current;
					if (
						column >= geometry.x - 1 &&
						column <= geometry.x &&
						row >= geometry.y &&
						row < geometry.y + geometry.height
					) {
						draggingRef.current = true;
						scrollToRow(row);
						break;
					}

					if (isInsideViewport(column, row)) {
						selectionDragRef.current = {
							anchor: {x: column, y: row},
							focus: {x: column, y: row},
							moved: false,
						};
					}

					break;
				}

				case 'drag': {
					if (draggingRef.current) {
						scrollToRow(row);
						break;
					}

					const drag = selectionDragRef.current;
					if (drag) {
						if (drag.focus.x === column && drag.focus.y === row) {
							break;
						}

						drag.focus = {x: column, y: row};
						drag.moved = true;
						applySelection(drag);
					}

					break;
				}

				case 'release': {
					draggingRef.current = false;
					const drag = selectionDragRef.current;
					selectionDragRef.current = null;
					if (!drag?.moved) {
						// Plain click: nothing selected.
						clearSelection();
						break;
					}

					const text = getFullScreenSelectionText(stdout);
					if (text.trim().length > 0) {
						onSelectionCopyRef.current?.(text);
					}

					break;
				}

				default: {
					break;
				}
			}
		},
		{isActive: mouseActive},
	);

	useEffect(() => {
		if (!mouseActive) {
			draggingRef.current = false;
			clearSelection();
		}
	}, [mouseActive, clearSelection]);

	// Never leave a highlight behind when the view goes away.
	useEffect(() => clearSelection, [clearSelection]);

	const contentWidth = Math.max(1, width - 1);

	// Stable React keys keep visible rows mounted when an older page is
	// prepended (index-based keys would remount every row on every page load).
	const getItemKey = (item: T): number => {
		const keys = itemKeysRef.current;
		let itemKey = keys.get(item);
		if (itemKey === undefined) {
			itemKey = nextItemKeyRef.current;
			nextItemKeyRef.current += 1;
			keys.set(item, itemKey);
		}

		return itemKey;
	};

	return (
		<Box
			ref={rowRef}
			flexDirection="row"
			flexGrow={1}
			flexShrink={1}
			flexBasis={0}
			width={width}
			overflow="hidden"
		>
			<Box
				ref={viewportRef}
				flexDirection="column"
				justifyContent={anchorBottom ? 'flex-end' : 'flex-start'}
				flexGrow={1}
				flexShrink={1}
				width={contentWidth}
				overflow="hidden"
			>
				<Box
					ref={innerRef}
					flexDirection="column"
					flexShrink={0}
					marginTop={marginTop}
					width={contentWidth}
				>
					{visibleItems.map((item, k) => (
						<Box
							key={`item-${getItemKey(item)}`}
							flexDirection="column"
							flexShrink={0}
							width={contentWidth}
						>
							{renderItem(item, start + k)}
						</Box>
					))}
					{hasFooter && (
						<Box
							key="__footer__"
							flexDirection="column"
							flexShrink={0}
							width={contentWidth}
						>
							{footer}
						</Box>
					)}
				</Box>
			</Box>
			<Scrollbar
				height={viewportHeight}
				contentHeight={contentHeight}
				scrollTop={scrollTop}
				thumbColor={thumbColor}
				trackColor={trackColor}
			/>
		</Box>
	);
}
