import {TokenExpiredError, type LlmProvider} from '../types';
import {refreshCodexToken, type RefreshOptions} from './token_refresh';
import {readTokenStatus} from './token_status';

export type TokenGuardOptions = RefreshOptions & {now?: () => number};

const REFRESH_WHEN_LEFT_MS = 5 * 60_000;

async function refreshIfNeeded(options: TokenGuardOptions): Promise<void> {
	const now = options.now ?? Date.now;
	const readStatus = () => readTokenStatus({authPath: options.authPath, now});

	const status = await readStatus();
	// Without a readable expiry there is nothing to decide here. The provider reports login problems itself.
	if (!('expiresAtMs' in status) || status.expiresAtMs - now() > REFRESH_WHEN_LEFT_MS) return;

	await refreshCodexToken(options);
	// The login file decides, not the refresh result: a token that is still within its expiry can be
	// sent after a failed refresh, and one that has expired in the meantime must not be.
	if ((await readStatus()).state === 'expired') throw new TokenExpiredError();
}

/** Refreshes a token that has expired or is about to expire, once, right before the provider is used. */
export function withFreshToken(provider: LlmProvider, options: TokenGuardOptions): LlmProvider {
	return {
		async summarize(params) {
			await refreshIfNeeded(options);
			return await provider.summarize(params);
		},
	};
}
