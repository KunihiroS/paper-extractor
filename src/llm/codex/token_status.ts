import {Buffer} from 'buffer';
import {defaultCodexAuthPath, isRecord, readAuthFile, type SafeReaderDependencies} from './auth_file';

export type TokenStatus =
	| Readonly<{state: 'valid' | 'expired'; expiresAtMs: number}>
	| Readonly<{state: 'unknown' | 'unavailable'}>;

export type TokenStatusOptions = {
	authPath?: string | undefined;
	now?: () => number;
	safeReaderDependencies?: SafeReaderDependencies;
};

const MAX_DATE_MS = 8.64e15;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// The payload is decoded only to read `exp`. Other claims (such as the email address) are dropped here.
function readExpiryMs(accessToken: string): number | undefined {
	const payload = accessToken.split('.')[1];
	if (payload === undefined) return undefined;
	let claims: unknown;
	try {
		claims = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as unknown;
	} catch {
		return undefined;
	}
	if (!isRecord(claims) || typeof claims.exp !== 'number') return undefined;
	const expiresAtMs = claims.exp * 1000;
	return expiresAtMs > 0 && expiresAtMs <= MAX_DATE_MS ? expiresAtMs : undefined;
}

/** Reads the local login file only. It never uses the network and never starts Codex CLI. */
export async function readTokenStatus(options: TokenStatusOptions = {}): Promise<TokenStatus> {
	let accessToken: string;
	try {
		const auth = await readAuthFile(options.authPath ?? defaultCodexAuthPath(), options.safeReaderDependencies);
		accessToken = auth.accessToken;
	} catch {
		return {state: 'unavailable'};
	}
	const expiresAtMs = readExpiryMs(accessToken);
	if (expiresAtMs === undefined) return {state: 'unknown'};
	const nowMs = (options.now ?? Date.now)();
	return {state: expiresAtMs > nowMs ? 'valid' : 'expired', expiresAtMs};
}

function formatLocalDateTime(ms: number): string {
	const date = new Date(ms);
	const pad = (value: number): string => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
		+ ` ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatDuration(ms: number): string {
	if (ms < MINUTE_MS) return 'less than a minute';
	const days = Math.floor(ms / DAY_MS);
	const hours = Math.floor((ms % DAY_MS) / HOUR_MS);
	const minutes = Math.floor((ms % HOUR_MS) / MINUTE_MS);
	const unit = (value: number, name: string): string => value === 0 ? '' : `${value} ${name}${value === 1 ? '' : 's'}`;
	const parts = days > 0
		? [unit(days, 'day'), unit(hours, 'hour')]
		: [unit(hours, 'hour'), unit(minutes, 'minute')];
	return parts.filter((part) => part.length > 0).join(' ');
}

export function describeTokenStatus(status: TokenStatus, nowMs: number): string {
	switch (status.state) {
		case 'valid':
			return `Within expiry. Expires ${formatLocalDateTime(status.expiresAtMs)}`
				+ ` (${formatDuration(status.expiresAtMs - nowMs)} left).`;
		case 'expired':
			return `Expired. Expired ${formatLocalDateTime(status.expiresAtMs)}`
				+ ` (${formatDuration(nowMs - status.expiresAtMs)} ago).`;
		case 'unavailable':
			return 'Not logged in, or the login file could not be read safely.';
		case 'unknown':
			return 'Logged in, but the expiry could not be determined.';
	}
}
