import anyTest, {type TestFn} from 'ava';
import React from 'react';
import {Box, Text, useInput} from 'ink';
import {render} from 'ink-testing-library';
import {usePagedMessages} from '../ui/pages/chatScreen/usePagedMessages.js';
import VirtualScrollView from '../ui/components/common/VirtualScrollView.js';

const test = anyTest as unknown as TestFn;
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type Item = {id: number};

const makeItems = (count: number, offset = 0): Item[] =>
	Array.from({length: count}, (_, index) => ({id: offset + index}));

function Probe({
	items,
	pageSize,
	resetKey,
}: {
	items: Item[];
	pageSize: number;
	resetKey: number;
}) {
	const {
		items: windowItems,
		startIndex,
		hasMoreBefore,
		loadEarlier,
		lockWindow,
	} = usePagedMessages(items, {pageSize, resetKey});

	useInput(input => {
		if (input === 'u') loadEarlier();
		if (input === 'l') lockWindow();
	});

	return (
		<Box flexDirection="column">
			<Text>{`start:${startIndex}`}</Text>
			<Text>{`count:${windowItems.length}`}</Text>
			<Text>{`more:${hasMoreBefore ? 1 : 0}`}</Text>
			<Text>{`first:${windowItems[0]?.id ?? -1}`}</Text>
		</Box>
	);
}

const frameOf = (instance: ReturnType<typeof render>) =>
	(instance.lastFrame() || '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

function ScrollHarness({
	allItems,
	pageSize,
	emptyRows = false,
}: {
	allItems: Item[];
	pageSize: number;
	emptyRows?: boolean;
}) {
	const {items, startIndex, hasMoreBefore, loadEarlier, lockWindow} =
		usePagedMessages(allItems, {pageSize, resetKey: 0});

	return (
		<Box flexDirection="column" height={24} width={40}>
			<Text>{`start:${startIndex}`}</Text>
			<VirtualScrollView
				items={items}
				renderItem={item =>
					emptyRows ? null : <Text>{`row-${item.id}`}</Text>
				}
				estimateItemHeight={() => 1}
				width={40}
				layoutKey="scroll-harness"
				hasMoreBefore={hasMoreBefore}
				onLoadMoreBefore={loadEarlier}
				onStickyChange={sticky => {
					if (!sticky) {
						lockWindow();
					}
				}}
			/>
		</Box>
	);
}

test('Paged window: starts at the latest page only', async t => {
	const instance = render(
		<Probe items={makeItems(200)} pageSize={50} resetKey={0} />,
	);
	await delay(50);

	const frame = frameOf(instance);
	t.true(frame.includes('start:150'), frame);
	t.true(frame.includes('count:50'), frame);
	t.true(frame.includes('more:1'), frame);

	instance.unmount();
});

test('Paged window: loads previous pages on demand', async t => {
	const instance = render(
		<Probe items={makeItems(200)} pageSize={50} resetKey={0} />,
	);
	await delay(50);

	instance.stdin.write('u');
	await delay(50);
	let frame = frameOf(instance);
	t.true(frame.includes('start:100'), frame);
	t.true(frame.includes('count:100'), frame);

	instance.stdin.write('u');
	await delay(50);
	frame = frameOf(instance);
	t.true(frame.includes('start:50'), frame);
	t.true(frame.includes('count:150'), frame);

	instance.unmount();
});

test('Paged window: locked window keeps its start when new messages arrive', async t => {
	const items = makeItems(200);
	const instance = render(<Probe items={items} pageSize={50} resetKey={0} />);
	await delay(50);

	instance.stdin.write('l');
	await delay(50);

	// Append-only update: the prefix objects keep their identity, exactly like
	// the live conversation state.
	instance.rerender(
		<Probe
			items={[...items, ...makeItems(30, 200)]}
			pageSize={50}
			resetKey={0}
		/>,
	);
	await delay(50);

	const frame = frameOf(instance);
	t.true(frame.includes('start:150'), frame);
	t.true(frame.includes('count:80'), frame);

	instance.unmount();
});

test('Paged window: a different session resets to its own latest page', async t => {
	const instance = render(
		<Probe items={makeItems(200)} pageSize={50} resetKey={0} />,
	);
	await delay(50);

	instance.stdin.write('u');
	await delay(50);
	t.true(frameOf(instance).includes('start:100'));

	instance.rerender(
		<Probe items={makeItems(500, 1000)} pageSize={50} resetKey={1} />,
	);
	await delay(50);

	const frame = frameOf(instance);
	t.true(frame.includes('start:450'), frame);
	t.true(frame.includes('count:50'), frame);
	t.true(frame.includes('first:1450'), frame);

	instance.unmount();
});

test('Paged window: cannot load before the first message', async t => {
	const instance = render(
		<Probe items={makeItems(120)} pageSize={50} resetKey={0} />,
	);
	await delay(50);

	for (let index = 0; index < 4; index++) {
		instance.stdin.write('u');
		await delay(30);
	}

	const frame = frameOf(instance);
	t.true(frame.includes('start:0'), frame);
	t.true(frame.includes('count:120'), frame);
	t.true(frame.includes('more:0'), frame);

	instance.unmount();
});

test('Virtual scroll: PageUp reaches the first page by loading earlier pages', async t => {
	const instance = render(
		<ScrollHarness allItems={makeItems(250)} pageSize={100} />,
	);
	await delay(60);

	for (let index = 0; index < 20; index++) {
		instance.stdin.write('\u001B[5~');
		await delay(20);
	}

	await delay(80);
	const frame = frameOf(instance);
	t.true(frame.includes('start:0'), frame);

	instance.unmount();
});

test('Virtual scroll: a window shorter than the viewport can keep loading pages', async t => {
	const instance = render(
		<ScrollHarness allItems={makeItems(250)} pageSize={100} emptyRows />,
	);
	await delay(60);

	for (let index = 0; index < 6; index++) {
		instance.stdin.write('\u001B[5~');
		await delay(30);
	}

	await delay(80);
	const frame = frameOf(instance);
	t.true(frame.includes('start:0'), frame);

	instance.unmount();
});
