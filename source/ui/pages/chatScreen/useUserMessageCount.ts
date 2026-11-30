import {useRef} from 'react';
import type {Message} from '../../components/chat/MessageList.js';

type Cache = {
	source: readonly Message[] | null;
	count: number;
};

/**
 * Count user messages incrementally instead of scanning the whole history on
 * every streaming update. The count is only used to detect "the user sent a
 * new message" for stick-to-bottom behaviour, so append-only updates are the
 * common case and O(delta) is enough.
 */
export function useUserMessageCount(messages: readonly Message[]): number {
	const cacheRef = useRef<Cache>({source: null, count: 0});
	const cache = cacheRef.current;

	if (cache.source !== messages) {
		const previous = cache.source;
		let count = 0;
		let start = 0;

		if (
			previous &&
			messages.length >= previous.length &&
			(previous.length === 0 || messages[0] === previous[0])
		) {
			count = cache.count;
			start = previous.length;
		}

		for (let i = start; i < messages.length; i++) {
			if (messages[i]?.role === 'user') {
				count++;
			}
		}

		cacheRef.current = {source: messages, count};
	}

	return cacheRef.current.count;
}
