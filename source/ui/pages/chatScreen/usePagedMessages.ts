import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

/**
 * Number of raw messages loaded per page in full-screen mode.
 *
 * The window is measured in raw `messages` entries (including streaming
 * lines), so the number of rendered rows per page may vary with content.
 */
export const CONVERSATION_PAGE_SIZE = 80;

type Options = {
	pageSize?: number;
	/**
	 * Any change (session switch, clear, compaction...) resets the window to
	 * the latest page. ChatScreen bumps remountKey for those transitions.
	 */
	resetKey?: string | number;
};

type PagedMessages<T> = {
	/** Loaded window. The window always ends at the newest message. */
	items: readonly T[];
	/** Index of items[0] in the full messages array. */
	startIndex: number;
	hasMoreBefore: boolean;
	/** Prepend the previous page (idempotent at index 0). */
	loadEarlier: () => void;
	/**
	 * Freeze the current window start so streaming appends no longer push
	 * already visible messages out of the window.
	 */
	lockWindow: () => void;
};

type Snapshot = {
	resetKey: string | number;
	length: number;
	first: unknown;
};

/**
 * Paginated view window over the conversation.
 *
 * Only the newest page is materialized initially; scrolling to the top asks
 * for another page. This keeps the rendered window (and every height/offset
 * array in VirtualScrollView) bounded instead of growing with the whole
 * session history.
 *
 * The underlying `messages` array is intentionally not trimmed: it is also
 * the model conversation context and the rollback index source. Paging is a
 * rendering concern; data-level eviction would change chat semantics.
 */
export function usePagedMessages<T extends object>(
	messages: readonly T[],
	{pageSize = CONVERSATION_PAGE_SIZE, resetKey = 0}: Options = {},
): PagedMessages<T> {
	const [explicitStart, setExplicitStart] = useState<number | null>(null);
	const snapshotRef = useRef<Snapshot>({
		resetKey,
		length: messages.length,
		first: messages[0],
	});

	const total = messages.length;
	const firstMessage = messages[0];
	const previous = snapshotRef.current;
	const resetDetected =
		previous.resetKey !== resetKey ||
		total < previous.length ||
		(total > 0 && previous.length > 0 && firstMessage !== previous.first);

	// The snapshot is committed only after the reset state is applied. While
	// a reset is pending, every render keeps deriving the latest page, so a
	// concurrent / double render can never briefly materialize the whole
	// history.
	useEffect(() => {
		snapshotRef.current = {
			resetKey,
			length: total,
			first: firstMessage,
		};

		if (resetDetected) {
			setExplicitStart(null);
		}
	}, [resetDetected, resetKey, total, firstMessage]);

	const tailStart = Math.max(0, total - pageSize);
	const startIndex =
		resetDetected || explicitStart === null
			? tailStart
			: Math.min(Math.max(0, explicitStart), tailStart);

	const items = useMemo(
		() => (startIndex === 0 ? messages : messages.slice(startIndex)),
		[messages, startIndex],
	);

	const loadEarlier = useCallback(() => {
		setExplicitStart(current => {
			const base = current ?? Math.max(0, total - pageSize);
			return Math.max(0, base - pageSize);
		});
	}, [total, pageSize]);

	const lockWindow = useCallback(() => {
		setExplicitStart(current => current ?? Math.max(0, total - pageSize));
	}, [total, pageSize]);

	return {
		items,
		startIndex,
		hasMoreBefore: startIndex > 0,
		loadEarlier,
		lockWindow,
	};
}
