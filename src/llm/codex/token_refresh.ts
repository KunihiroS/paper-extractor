import path from 'path';
import {defaultCodexAuthPath} from './auth_file';
import {locateCodexCli, type CliLocatorOptions} from './cli_locator';
import {requestAccountRefresh} from './cli_runner';
import {readTokenStatus} from './token_status';

export type RefreshFailureReason =
	| 'LOGIN_UNREADABLE'
	| 'CLI_NOT_FOUND'
	| 'TIMEOUT'
	| 'CLI_ERROR'
	| 'NOT_EXTENDED';

export type RefreshResult =
	| Readonly<{ok: true; expiresAtMs: number}>
	| Readonly<{ok: false; reason: RefreshFailureReason}>;

export type RefreshOptions = {
	configuredCliPath: string;
	authPath?: string;
	locator?: CliLocatorOptions;
	timeoutMs?: number;
	killGraceMs?: number;
};

const REFRESH_TIMEOUT_MS = 30_000;
const KILL_GRACE_MS = 2_000;

let refreshInProgress: Promise<RefreshResult> | undefined;

async function readExpiry(authPath: string): Promise<number | undefined> {
	const status = await readTokenStatus({authPath});
	return 'expiresAtMs' in status ? status.expiresAtMs : undefined;
}

async function runRefresh(options: RefreshOptions): Promise<RefreshResult> {
	const authPath = options.authPath ?? defaultCodexAuthPath();
	const expiryBefore = await readExpiry(authPath);
	if (expiryBefore === undefined) return {ok: false, reason: 'LOGIN_UNREADABLE'};

	const cli = await locateCodexCli(options.configuredCliPath, options.locator);
	if (cli === undefined) return {ok: false, reason: 'CLI_NOT_FOUND'};

	const outcome = await requestAccountRefresh(cli, {
		codexHome: path.dirname(authPath),
		timeoutMs: options.timeoutMs ?? REFRESH_TIMEOUT_MS,
		killGraceMs: options.killGraceMs ?? KILL_GRACE_MS,
	});
	if (outcome === 'timeout') return {ok: false, reason: 'TIMEOUT'};
	if (outcome === 'failed') return {ok: false, reason: 'CLI_ERROR'};

	// Only a later expiry in the login file proves the refresh. A normal reply does not.
	const expiryAfter = await readExpiry(authPath);
	return expiryAfter !== undefined && expiryAfter > expiryBefore
		? {ok: true, expiresAtMs: expiryAfter}
		: {ok: false, reason: 'NOT_EXTENDED'};
}

/** Refreshes the ChatGPT token through Codex CLI. Calls made while one is running share its result. */
export function refreshCodexToken(options: RefreshOptions): Promise<RefreshResult> {
	refreshInProgress ??= runRefresh(options)
		.catch((): RefreshResult => ({ok: false, reason: 'CLI_ERROR'}))
		.finally(() => {
			refreshInProgress = undefined;
		});
	return refreshInProgress;
}

const FAILURE_DESCRIPTIONS: Record<RefreshFailureReason, string> = {
	LOGIN_UNREADABLE: 'the current login or its expiry could not be read.',
	CLI_NOT_FOUND: 'Codex CLI was not found. Check the Codex CLI path.',
	TIMEOUT: 'Codex CLI did not finish in time.',
	CLI_ERROR: 'Codex CLI reported an error or stopped.',
	NOT_EXTENDED: 'Codex CLI finished, but the expiry did not move forward.',
};

export function describeRefreshResult(result: RefreshResult): string {
	if (result.ok) return 'Token refreshed.';
	return `Token was not refreshed: ${FAILURE_DESCRIPTIONS[result.reason]}`
		+ ' If this continues, log in again with `codex login` in a terminal.';
}
