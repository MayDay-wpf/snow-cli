import React from 'react';
import {Box, Text} from 'ink';
import {useTheme} from '../../contexts/ThemeContext.js';
import type {Theme} from '../../themes/index.js';

interface ToolResultPreviewProps {
	toolName: string;
	result: string;
	maxLines?: number;
	isSubAgentInternal?: boolean; // Whether this is a sub-agent internal tool
}

/**
 * Remove ANSI escape codes from text to prevent style leakage
 */
function removeAnsiCodes(text: string): string {
	return text.replace(/\x1b\[[0-9;]*m/g, '');
}

/**
 * Collapse leading / trailing / consecutive blank lines for display only.
 * Terminal output can legitimately contain large blank runs (for example an
 * assertion value printed with an empty frame), but rendering all of them
 * wastes most of the viewport. The underlying result data is not modified.
 */
export function collapseBlankLines(lines: string[]): string[] {
	const result: string[] = [];
	let previousWasBlank = true;

	for (const line of lines) {
		const isBlank = removeAnsiCodes(line).trim() === '';
		if (isBlank && previousWasBlank) {
			continue;
		}

		result.push(isBlank ? '' : line);
		previousWasBlank = isBlank;
	}

	while (
		result.length > 0 &&
		removeAnsiCodes(result[result.length - 1]!).trim() === ''
	) {
		result.pop();
	}

	return result;
}

/**
 * Extract a brief summary string from a tool result for compact display mode.
 * Returns null if no meaningful summary can be extracted.
 * This is a pure function (no React/Ink dependency) so it can be used outside render.
 */
export function getToolResultSummary(
	toolName: string,
	result: string,
): string | null {
	try {
		const data = JSON.parse(result);

		if (toolName.startsWith('subagent-')) {
			if (!data.result) return null;
			const lines = data.result.split('\n').filter((l: string) => l.trim());
			return `${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`;
		}

		if (toolName === 'terminal-execute') {
			const hasError = data.exitCode !== 0;
			if (hasError) return `exit ${data.exitCode}`;
			const stdoutLines = data.stdout
				? data.stdout.split('\n').filter((l: string) => l.trim()).length
				: 0;
			return stdoutLines > 0
				? `${stdoutLines} ${stdoutLines === 1 ? 'line' : 'lines'} output`
				: 'done';
		}

		if (toolName === 'filesystem-read') {
			if (!data.content) return null;
			const lines = data.content.split('\n');
			return `${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`;
		}

		if (toolName === 'filesystem-create') {
			return data.message || 'created';
		}

		if (
			toolName === 'filesystem-edit' ||
			toolName === 'filesystem-replaceedit'
		) {
			if (data.totalLines) return `${data.totalLines} lines`;
			if (data.message) return data.message;
			return 'edited';
		}

		if (toolName === 'websearch-search') {
			const count = data.totalResults || data.results?.length || 0;
			return `${count} ${count === 1 ? 'result' : 'results'}`;
		}

		if (toolName === 'websearch-fetch') {
			const len = data.textLength || data.content?.length || 0;
			return `${len} chars`;
		}

		if (toolName.startsWith('ace-')) {
			// text_search / find_references results
			if (Array.isArray(data)) {
				if (data.length === 0) return 'no matches';
				if (data[0] && 'referenceType' in data[0])
					return `${data.length} ${data.length === 1 ? 'ref' : 'refs'}`;
				if (data[0] && 'content' in data[0] && 'line' in data[0])
					return `${data.length} ${data.length === 1 ? 'match' : 'matches'}`;
				if (data[0] && 'name' in data[0] && 'type' in data[0])
					return `${data.length} ${data.length === 1 ? 'symbol' : 'symbols'}`;
			}
			// semantic_search
			if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
				if ('totalResults' in data) {
					const total =
						(data.symbols?.length || 0) + (data.references?.length || 0);
					if (total === 0) return 'no results';
					return `${total} ${total === 1 ? 'result' : 'results'}`;
				}
				// find_definition
				if ('name' in data && 'filePath' in data && 'line' in data) {
					return `${data.name}`;
				}
			}
			return null;
		}

		if (toolName.startsWith('todo-')) {
			// todo tools return various shapes; try common ones
			if (Array.isArray(data))
				return `${data.length} ${data.length === 1 ? 'item' : 'items'}`;
			if (data.todos && Array.isArray(data.todos))
				return `${data.todos.length} ${
					data.todos.length === 1 ? 'todo' : 'todos'
				}`;
			if (data.phases && Array.isArray(data.phases))
				return `${data.phases.length} ${
					data.phases.length === 1 ? 'phase' : 'phases'
				}`;
			if (data.message) return data.message;
			return null;
		}

		if (toolName === 'ide-get_diagnostics') {
			if (Array.isArray(data)) {
				const errors = data.filter((d: any) => d.severity === 'error').length;
				const warnings = data.filter(
					(d: any) => d.severity === 'warning',
				).length;
				if (errors === 0 && warnings === 0) return 'no issues';
				const parts: string[] = [];
				if (errors > 0)
					parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`);
				if (warnings > 0)
					parts.push(`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`);
				return parts.join(', ');
			}
			return null;
		}

		// Generic fallback: try to count array items or object keys
		if (Array.isArray(data)) {
			if (data.length === 0) return 'empty';
			return `${data.length} ${data.length === 1 ? 'item' : 'items'}`;
		}
		if (typeof data === 'object' && data !== null) {
			if (data.message) return data.message;
			const keys = Object.keys(data);
			if (keys.length > 0)
				return `${keys.length} ${keys.length === 1 ? 'field' : 'fields'}`;
		}

		return null;
	} catch {
		return null;
	}
}

/**
 * Display a compact preview of tool execution results
 * Shows a tree-like structure with limited content
 */
export default function ToolResultPreview({
	toolName,
	result,
	maxLines = 5,
	isSubAgentInternal = false,
}: ToolResultPreviewProps) {
	const {theme} = useTheme();

	try {
		// Try to parse JSON result
		const data = JSON.parse(result);

		// Handle different tool types
		if (toolName.startsWith('subagent-')) {
			return renderSubAgentPreview(data, maxLines, theme);
		} else if (toolName === 'terminal-execute') {
			return renderTerminalExecutePreview(
				data,
				maxLines,
				isSubAgentInternal,
				theme,
			);
		} else if (toolName === 'filesystem-read') {
			return renderReadPreview(data, isSubAgentInternal, theme);
		} else if (toolName === 'filesystem-create') {
			return renderCreatePreview(data, theme);
		} else if (
			toolName === 'filesystem-edit' ||
			toolName === 'filesystem-replaceedit'
		) {
			return renderEditSearchPreview(data, theme);
		} else if (toolName === 'websearch-search') {
			return renderWebSearchPreview(data, maxLines, theme);
		} else if (toolName === 'websearch-fetch') {
			return renderWebFetchPreview(data, theme);
		} else if (toolName.startsWith('ace-')) {
			return renderACEPreview(toolName, data, maxLines, theme);
		} else if (toolName.startsWith('todo-')) {
			return renderTodoPreview(toolName, data, maxLines, theme);
		} else if (toolName === 'ide-get_diagnostics') {
			return renderIdeDiagnosticsPreview(data, theme);
		} else if (toolName === 'skill-execute') {
			// skill-execute returns a string message, no preview needed
			// (the skill content is displayed elsewhere)
			return null;
		} else {
			// Generic preview for unknown tools
			return renderGenericPreview(data, maxLines, theme);
		}
	} catch {
		// If not JSON or parsing fails, return null (no preview)
		return null;
	}
}

function renderSubAgentPreview(data: any, _maxLines: number, theme: Theme) {
	// Sub-agent results have format: { success: boolean, result: string }
	if (!data.result) return null;

	// 简洁显示子代理执行结果
	const lines = data.result.split('\n').filter((line: string) => line.trim());

	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ Sub-agent completed ({lines.length}{' '}
				{lines.length === 1 ? 'line' : 'lines'} output)
			</Text>
		</Box>
	);
}

/**
 * Render the AI-provided command explanation (terminal-execute `explanation` param).
 * Returns null when no explanation is available.
 */
function renderCommandExplanation(explanation: string | null, theme: Theme) {
	if (!explanation) {
		return null;
	}

	return (
		<Box flexDirection="column">
			<Text color={theme.colors.menuSecondary} dimColor>
				├─ explanation:
			</Text>
			<Box marginLeft={2}>
				<Text color={theme.colors.text}>{explanation}</Text>
			</Box>
		</Box>
	);
}

function renderTerminalExecutePreview(
	data: any,
	maxLines: number,
	isSubAgentInternal: boolean,
	theme: Theme,
) {
	const hasError = data.exitCode !== 0;
	const stdoutLines = data.stdout
		? collapseBlankLines(data.stdout.split('\n'))
		: [];
	const stderrLines = data.stderr
		? collapseBlankLines(data.stderr.split('\n'))
		: [];
	const hasStdout = stdoutLines.length > 0;
	const hasStderr = stderrLines.length > 0;

	const sliceLines = (lines: string[], limit: number) => {
		if (lines.length <= limit) return {lines, truncated: false};
		return {lines: lines.slice(0, limit), truncated: true};
	};

	// AI 通过 explanation 参数说明这条命令要做什么
	const explanation =
		typeof data.explanation === 'string' && data.explanation.trim()
			? data.explanation.trim()
			: null;

	// 对于子代理内部的 terminal-execute：需要展示可读的执行结果（stdout/stderr/exitCode）
	// 但要限制行数，避免刷屏
	if (isSubAgentInternal) {
		const stdoutPreview = sliceLines(stdoutLines, maxLines);
		const stderrPreview = sliceLines(stderrLines, maxLines);

		return (
			<Box flexDirection="column" marginLeft={2}>
				{renderCommandExplanation(explanation, theme)}
				{data.command && (
					<Box flexDirection="column">
						<Text color={theme.colors.menuSecondary} dimColor>
							├─ command:
						</Text>
						<Box marginLeft={2}>
							<Text color={theme.colors.menuSecondary}>{data.command}</Text>
						</Box>
					</Box>
				)}
				<Text
					color={hasError ? theme.colors.error : theme.colors.menuSecondary}
					dimColor
				>
					├─ exitCode: {data.exitCode}
				</Text>

				{hasStdout && (
					<Box flexDirection="column">
						<Text color={theme.colors.menuSecondary} dimColor>
							├─ stdout:
						</Text>
						<Box marginLeft={2} flexDirection="column">
							{stdoutPreview.lines.map((line: string, idx: number) => (
								<Text key={idx} color={theme.colors.text}>
									{removeAnsiCodes(line)}
								</Text>
							))}
							{stdoutPreview.truncated && (
								<Text color={theme.colors.menuSecondary} dimColor>
									…
								</Text>
							)}
						</Box>
					</Box>
				)}

				{hasStderr && (
					<Box flexDirection="column">
						<Text
							color={hasError ? theme.colors.error : theme.colors.menuSecondary}
							dimColor
						>
							└─ stderr:
						</Text>
						<Box marginLeft={2} flexDirection="column">
							{stderrPreview.lines.map((line: string, idx: number) => (
								<Text
									key={idx}
									color={
										hasError ? theme.colors.error : theme.colors.menuSecondary
									}
								>
									{removeAnsiCodes(line)}
								</Text>
							))}
							{stderrPreview.truncated && (
								<Text color={theme.colors.menuSecondary} dimColor>
									…
								</Text>
							)}
						</Box>
					</Box>
				)}
			</Box>
		);
	}

	// Simplified display: only show full output when exitCode !== 0
	const showFullOutput = hasError;

	if (!showFullOutput) {
		// Success case - show stdout directly
		if (!hasStdout) {
			return (
				<Box flexDirection="column" marginLeft={2}>
					{renderCommandExplanation(explanation, theme)}
					<Text color={theme.colors.success} dimColor>
						└─ ✓ Exit code: {data.exitCode}
					</Text>
				</Box>
			);
		}

		return (
			<Box flexDirection="column" marginLeft={2}>
				{renderCommandExplanation(explanation, theme)}
				<Box flexDirection="column">
					<Text color={theme.colors.success} dimColor>
						├─ command:
					</Text>
					<Box marginLeft={2}>
						<Text color={theme.colors.success}>{data.command}</Text>
					</Box>
				</Box>
				<Text color={theme.colors.success} dimColor>
					├─ exitCode: {data.exitCode} ✓
				</Text>
				<Box flexDirection="column">
					<Text color={theme.colors.menuSecondary} dimColor>
						├─ stdout:
					</Text>
					<Box marginLeft={2} flexDirection="column">
						{stdoutLines.map((line: string, idx: number) => (
							<Text key={idx} color={theme.colors.text}>
								{removeAnsiCodes(line)}
							</Text>
						))}
					</Box>
				</Box>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ executedAt: {data.executedAt}
				</Text>
			</Box>
		);
	}

	// Error case - show full details including stderr
	return (
		<Box flexDirection="column" marginLeft={2}>
			{renderCommandExplanation(explanation, theme)}

			{/* Command */}
			<Box flexDirection="column">
				<Text color={theme.colors.menuSecondary} dimColor>
					├─ command:
				</Text>
				<Box marginLeft={2}>
					<Text color={theme.colors.menuSecondary}>{data.command}</Text>
				</Box>
			</Box>

			{/* Exit code with color indication */}
			<Text color={theme.colors.error} bold>
				├─ exitCode: {data.exitCode} FAILED
			</Text>

			{/* Stdout - show completely if present */}
			{hasStdout && (
				<Box flexDirection="column">
					<Text color={theme.colors.menuSecondary} dimColor>
						├─ stdout:
					</Text>
					<Box marginLeft={2} flexDirection="column">
						{stdoutLines.map((line: string, idx: number) => (
							<Text key={idx} color={theme.colors.warning}>
								{removeAnsiCodes(line)}
							</Text>
						))}
					</Box>
				</Box>
			)}

			{/* Stderr - show completely with red color if present */}
			{hasStderr && (
				<Box flexDirection="column">
					<Text color={theme.colors.error} dimColor>
						├─ stderr:
					</Text>
					<Box marginLeft={2} flexDirection="column">
						{stderrLines.map((line: string, idx: number) => (
							<Text key={idx} color={theme.colors.error}>
								{removeAnsiCodes(line)}
							</Text>
						))}
					</Box>
				</Box>
			)}

			{/* Execution time if available */}
			{data.executedAt && (
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ executedAt: {data.executedAt}
				</Text>
			)}
		</Box>
	);
}

function renderReadPreview(
	data: any,
	isSubAgentInternal: boolean,
	theme: Theme,
) {
	if (!data.content) return null;

	// 简洁显示：只显示读取的行数信息
	const lines = data.content.split('\n');
	const readLineCount = lines.length;
	const totalLines = data.totalLines || readLineCount;

	// For sub-agent internal tools, show even more minimal info
	if (isSubAgentInternal) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ Read {readLineCount} lines
					{totalLines > readLineCount ? ` of ${totalLines} total` : ''}
				</Text>
			</Box>
		);
	}

	// 如果是读取部分行，显示范围
	const rangeInfo =
		data.startLine && data.endLine
			? ` (lines ${data.startLine}-${data.endLine})`
			: '';

	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ Read {readLineCount} lines{rangeInfo}
				{totalLines > readLineCount ? ` of ${totalLines} total` : ''}
			</Text>
		</Box>
	);
}

function renderACEPreview(
	_toolName: string,
	data: any,
	maxLines: number,
	theme: Theme,
) {
	// 聚合后的统一工具 ace-search 通过 result shape 推断子动作
	const isObject = data && typeof data === 'object' && !Array.isArray(data);

	// text_search: 数组，元素含 content + line
	if (
		Array.isArray(data) &&
		data.length > 0 &&
		data[0] &&
		'content' in data[0] &&
		'line' in data[0]
	) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ Found {data.length} {data.length === 1 ? 'match' : 'matches'}
				</Text>
			</Box>
		);
	}

	// find_references: 数组，元素含 referenceType
	if (
		Array.isArray(data) &&
		data.length > 0 &&
		data[0] &&
		'referenceType' in data[0]
	) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ Found {data.length}{' '}
					{data.length === 1 ? 'reference' : 'references'}
				</Text>
			</Box>
		);
	}

	// file_outline: 数组（可空），元素含 name + type，但不含 referenceType / content
	if (
		Array.isArray(data) &&
		(data.length === 0 ||
			(data[0] &&
				'name' in data[0] &&
				'type' in data[0] &&
				!('referenceType' in data[0]) &&
				!('content' in data[0])))
	) {
		if (data.length === 0) {
			return (
				<Box marginLeft={2}>
					<Text color={theme.colors.menuSecondary} dimColor>
						└─ No symbols in file
					</Text>
				</Box>
			);
		}
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ Found {data.length} {data.length === 1 ? 'symbol' : 'symbols'} in
					file
				</Text>
			</Box>
		);
	}

	// semantic_search: 对象，含 symbols / references + totalResults
	if (
		isObject &&
		('symbols' in data || 'references' in data) &&
		'totalResults' in data
	) {
		const totalResults =
			(data.symbols?.length || 0) + (data.references?.length || 0);
		if (totalResults === 0) {
			return (
				<Box marginLeft={2}>
					<Text color={theme.colors.menuSecondary} dimColor>
						└─ No results found
					</Text>
				</Box>
			);
		}
		return (
			<Box flexDirection="column" marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					├─ {data.symbols?.length || 0}{' '}
					{(data.symbols?.length || 0) === 1 ? 'symbol' : 'symbols'}
				</Text>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ {data.references?.length || 0}{' '}
					{(data.references?.length || 0) === 1 ? 'reference' : 'references'}
				</Text>
			</Box>
		);
	}

	// find_definition: 对象，含 name + filePath + line（且不是 semantic_search）
	if (
		isObject &&
		'name' in data &&
		'filePath' in data &&
		'line' in data &&
		!('totalResults' in data)
	) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ Found {data.type} {data.name} at {data.filePath}:{data.line}
				</Text>
			</Box>
		);
	}

	// 空数组（text_search / find_references 无结果）
	if (Array.isArray(data) && data.length === 0) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ No matches found
				</Text>
			</Box>
		);
	}

	// Generic ACE tool preview
	return renderGenericPreview(data, maxLines, theme);
}

function renderCreatePreview(data: any, theme: Theme) {
	// Simple success message for create/write operations
	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ {data.message || data}
			</Text>
		</Box>
	);
}

function renderEditSearchPreview(data: any, theme: Theme) {
	return (
		<Box flexDirection="column" marginLeft={2}>
			{data.message && (
				<Text color={theme.colors.menuSecondary} dimColor>
					├─ {data.message}
				</Text>
			)}
			{data.matchLocation && (
				<Text color={theme.colors.menuSecondary} dimColor>
					├─ Match: lines {data.matchLocation.startLine}-
					{data.matchLocation.endLine}
				</Text>
			)}
			{data.totalLines && (
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ Total lines: {data.totalLines}
				</Text>
			)}
		</Box>
	);
}

function renderWebSearchPreview(data: any, _maxLines: number, theme: Theme) {
	if (!data.results || data.results.length === 0) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ No results for "{data.query}"
				</Text>
			</Box>
		);
	}

	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ Found {data.totalResults || data.results.length} results for "
				{data.query}"
			</Text>
		</Box>
	);
}

function renderWebFetchPreview(data: any, theme: Theme) {
	const contentLength = data.textLength || data.content?.length || 0;
	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ Fetched {contentLength} characters from {data.title || 'page'}
			</Text>
		</Box>
	);
}

function renderGenericPreview(data: any, maxLines: number, theme: Theme) {
	// Guard: if data is not an object (e.g., it's a string), skip preview
	// This prevents Object.entries from treating strings as character arrays
	if (typeof data !== 'object' || data === null) {
		return null;
	}

	// For unknown tool types, show first few properties
	const entries = Object.entries(data).slice(0, maxLines);
	if (entries.length === 0) return null;

	return (
		<Box flexDirection="column" marginLeft={2}>
			{entries.map(([key, value], idx) => {
				const valueStr =
					typeof value === 'string'
						? value.slice(0, 20) + (value.length > 20 ? '...' : '')
						: JSON.stringify(value).slice(0, 60);

				return (
					<Text key={idx} color={theme.colors.menuSecondary} dimColor>
						{idx === entries.length - 1 ? '└─ ' : '├─ '}
						{key}: {valueStr}
					</Text>
				);
			})}
		</Box>
	);
}

function renderTodoPreview(
	_toolName: string,
	data: any,
	_maxLines: number,
	theme: Theme,
) {
	// Handle todo-manage (all actions return the same list JSON shape when applicable)

	// Debug: Check if data is actually the stringified result that needs parsing again
	// Some tools might return the result wrapped in content[0].text
	let todoData = data;

	// If data has content array (MCP format), extract the text
	if (data.content && Array.isArray(data.content) && data.content[0]?.text) {
		const textContent = data.content[0].text;

		// Skip parsing if it's a plain message string
		if (
			textContent === 'No TODO list found' ||
			textContent === 'TODO item not found'
		) {
			return (
				<Box marginLeft={2}>
					<Text color={theme.colors.menuSecondary} dimColor>
						└─ {textContent}
					</Text>
				</Box>
			);
		}

		// Try to parse JSON
		try {
			todoData = JSON.parse(textContent);
		} catch (e) {
			// If parsing fails, show the raw text
			return (
				<Box marginLeft={2}>
					<Text color={theme.colors.menuSecondary} dimColor>
						└─ {textContent}
					</Text>
				</Box>
			);
		}
	}

	// Check if we have valid todo data
	if (!todoData.todos || !Array.isArray(todoData.todos)) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ {todoData.message || 'No TODO list'}
				</Text>
			</Box>
		);
	}

	// 只显示简洁的 TODO 状态提示，不显示完整的 TodoTree
	const totalTodos = todoData.todos.length;
	const completedTodos = todoData.todos.filter(
		(todo: any) => todo.status === 'completed',
	).length;
	const pendingTodos = totalTodos - completedTodos;

	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ TODO: {pendingTodos} pending, {completedTodos} completed (total:{' '}
				{totalTodos})
			</Text>
		</Box>
	);
}

function renderIdeDiagnosticsPreview(data: any, theme: Theme) {
	// Handle ide-get_diagnostics result
	// Data format: { diagnostics: Diagnostic[], formatted: string, summary: string }
	if (!data.diagnostics || !Array.isArray(data.diagnostics)) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ No diagnostics data
				</Text>
			</Box>
		);
	}

	const diagnosticsCount = data.diagnostics.length;
	if (diagnosticsCount === 0) {
		return (
			<Box marginLeft={2}>
				<Text color={theme.colors.menuSecondary} dimColor>
					└─ No diagnostics found
				</Text>
			</Box>
		);
	}

	// Count by severity
	const errorCount = data.diagnostics.filter(
		(d: any) => d.severity === 'error',
	).length;
	const warningCount = data.diagnostics.filter(
		(d: any) => d.severity === 'warning',
	).length;
	const infoCount = data.diagnostics.filter(
		(d: any) => d.severity === 'info',
	).length;
	const hintCount = data.diagnostics.filter(
		(d: any) => d.severity === 'hint',
	).length;

	return (
		<Box marginLeft={2}>
			<Text color={theme.colors.menuSecondary} dimColor>
				└─ Found {diagnosticsCount} diagnostic(s)
				{errorCount > 0 && ` (${errorCount} error${errorCount > 1 ? 's' : ''})`}
				{warningCount > 0 &&
					` (${warningCount} warning${warningCount > 1 ? 's' : ''})`}
				{infoCount > 0 && ` (${infoCount} info)`}
				{hintCount > 0 && ` (${hintCount} hint${hintCount > 1 ? 's' : ''})`}
			</Text>
		</Box>
	);
}
