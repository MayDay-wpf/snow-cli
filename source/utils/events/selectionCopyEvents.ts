import {EventEmitter} from 'events';

export type SelectionCopyResult = {
	success: boolean;
	/**
	 * Number of characters copied (success) .
	 */
	length: number;
	/**
	 * Error message (failure).
	 */
	error?: string;
};

/**
 * 全屏 TUI 鼠标选中文本复制结果事件。
 * 由会话视图在复制完成后触发，ChatFooter 监听后在状态栏显示提示。
 */
class SelectionCopyEventEmitter extends EventEmitter {
	emitCopyResult(result: SelectionCopyResult) {
		this.emit('selection-copy', result);
	}

	onCopyResult(callback: (result: SelectionCopyResult) => void) {
		this.on('selection-copy', callback);
	}

	offCopyResult(callback: (result: SelectionCopyResult) => void) {
		this.off('selection-copy', callback);
	}
}

export const selectionCopyEvents = new SelectionCopyEventEmitter();
