import anyTest, {type TestFn} from 'ava';
import {collapseBlankLines} from '../ui/components/tools/ToolResultPreview.js';

const test = anyTest as unknown as TestFn;

test('collapseBlankLines keeps one separator and trims edge blanks', t => {
	const lines = ['start:150', '', '', '   ', 'failure block', '', ''];
	t.deepEqual(collapseBlankLines(lines), ['start:150', '', 'failure block']);
});

test('collapseBlankLines treats ANSI-only lines as blank', t => {
	const lines = [
		'first',
		'\u001B[31m\u001B[0m',
		'\u001B[2m \u001B[0m',
		'second',
	];
	t.deepEqual(collapseBlankLines(lines), ['first', '', 'second']);
});

test('collapseBlankLines keeps normal consecutive lines intact', t => {
	const lines = ['a', 'b', 'c'];
	t.deepEqual(collapseBlankLines(lines), ['a', 'b', 'c']);
});
