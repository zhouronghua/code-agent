/*---------------------------------------------------------------------------------------------
 *  Minimal ITerminalService shim
 *--------------------------------------------------------------------------------------------*/

import { createDecorator } from '../../../../platform/instantiation/common/instantiation';
import { IDisposable } from '../../../../base/common/lifecycle';
import { Event } from '../../../../base/common/event';

export const ITerminalService = createDecorator<ITerminalService>('terminalService');

export interface ITerminalInstance {
	onData: Event<string>;
	onExit: Event<{ code?: number } | undefined>;
	sendText(text: string, addNewLine?: boolean): void;
	dispose(): void;
}

export interface ICreateTerminalOptions {
	config?: {
		name?: string;
		cwd?: string;
		isFeatureTerminal?: boolean;
		/**
		 * Extra environment variables for the spawned command. Used by the
		 * multi-agent framework to run each agent's terminal in its own isolated
		 * environment (HOME, PYTHONPATH, LD_PRELOAD, ...).
		 */
		env?: Record<string, string>;
	};
}

export interface ITerminalService {
	readonly _serviceBrand: undefined;
	createTerminal(options?: ICreateTerminalOptions): ITerminalInstance;
}
