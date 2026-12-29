import {spawn} from 'child_process';
import {homedir} from 'os';
import process from 'process';
import {isRecord} from './auth_file';
import type {CodexCli} from './cli_locator';

export type CliRefreshOutcome = 'replied' | 'timeout' | 'failed';

export type CliRunOptions = {
	codexHome: string;
	timeoutMs: number;
	killGraceMs: number;
};

const INITIALIZE_ID = 1;
const ACCOUNT_READ_ID = 2;
const MAX_LINE_CHARS = 1024 * 1024;

function parseMessage(line: string): Record<string, unknown> | undefined {
	try {
		const message = JSON.parse(line) as unknown;
		return isRecord(message) ? message : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Asks Codex CLI (`codex app-server`) to refresh its own login.
 *
 * - The command is started directly, never through a shell.
 * - It leads its own process group, so stopping it also stops the native binary behind a launcher script.
 * - Its output is only used to follow the protocol. No part of it is returned.
 *
 * "replied" does not mean "refreshed": the CLI also replies normally when its refresh failed.
 */
export function requestAccountRefresh(cli: CodexCli, options: CliRunOptions): Promise<CliRefreshOutcome> {
	return new Promise((resolve) => {
		const child = spawn(cli.command, ['app-server'], {
			cwd: homedir(),
			detached: true,
			env: {...process.env, PATH: cli.pathValue, CODEX_HOME: options.codexHome},
			stdio: ['pipe', 'pipe', 'ignore'],
		});
		let outcome: CliRefreshOutcome | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let pending = '';

		const signalGroup = (signal: 'SIGTERM' | 'SIGKILL'): void => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, signal);
			} catch {
				// The group has already ended.
			}
		};
		const settle = (value: CliRefreshOutcome): void => {
			if (outcome !== undefined) return;
			outcome = value;
			clearTimeout(timeLimit);
			// Closing stdin lets the CLI finish by itself. SIGTERM first gives a refresh that is
			// already being saved a chance to complete before the group is killed.
			child.stdin.end();
			if (value === 'timeout') signalGroup('SIGTERM');
			killTimer = setTimeout(() => {
				signalGroup('SIGKILL');
				// A helper outside the group could keep the pipe open and delay "close" forever.
				child.stdout.destroy();
			}, options.killGraceMs);
		};
		const timeLimit = setTimeout(() => settle('timeout'), options.timeoutMs);
		const send = (message: Record<string, unknown>): void => {
			child.stdin.write(`${JSON.stringify(message)}\n`);
		};
		const handleLine = (line: string): void => {
			const message = parseMessage(line);
			if (message === undefined || (message.id !== INITIALIZE_ID && message.id !== ACCOUNT_READ_ID)) return;
			if (message.error !== undefined) {
				settle('failed');
			} else if (message.id === INITIALIZE_ID) {
				send({method: 'initialized'});
				send({id: ACCOUNT_READ_ID, method: 'account/read', params: {refreshToken: true}});
			} else {
				settle('replied');
			}
		};

		child.on('error', () => {
			settle('failed');
			clearTimeout(killTimer);
			resolve('failed');
		});
		child.on('close', () => {
			settle('failed');
			clearTimeout(killTimer);
			signalGroup('SIGKILL');
			resolve(outcome ?? 'failed');
		});
		child.stdin.on('error', () => {
			// The CLI ended early. "close" reports the outcome.
		});
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', (chunk: string) => {
			if (outcome !== undefined) return;
			const lines = (pending + chunk).split('\n');
			pending = lines.pop() ?? '';
			for (const line of lines) handleLine(line);
			if (pending.length > MAX_LINE_CHARS) settle('failed');
		});

		send({
			id: INITIALIZE_ID,
			method: 'initialize',
			params: {
				clientInfo: {name: 'paper_extractor', title: 'paper_extractor', version: '1.0.0'},
				capabilities: null,
			},
		});
	});
}
