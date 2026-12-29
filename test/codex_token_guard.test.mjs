import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import process from 'node:process';
import jitiFactory from 'jiti';
import {authJson, fakeCli, LATER_EXP, REPLY_OK, withCli} from './codex_fixtures.mjs';

const jiti = jitiFactory(import.meta.url);
const {withFreshToken} = jiti('../src/llm/codex/token_guard.ts');
const {CodexOAuthProvider} = jiti('../src/llm/providers/codex_oauth_provider.ts');
const {summarizeWithFallback} = jiti('../src/llm/fallback.ts');

const MINUTE_SECONDS = 60;
const REFRESHES = fakeCli(`setTimeout(() => { extend(); ${REPLY_OK} }, 20);`);
const DOES_NOT_REFRESH = fakeCli(REPLY_OK);
const secondsFromNow = (seconds) => Math.floor(Date.now() / 1000) + seconds;
const accessTokenOf = (claims) => JSON.parse(authJson(claims)).tokens.access_token;

const completed = (text) => [
	`event: response.output_text.delta\ndata: ${JSON.stringify({type: 'response.output_text.delta', delta: text})}`,
	`event: response.completed\ndata: ${JSON.stringify({type: 'response.completed', response: {status: 'completed'}})}`,
	'',
].join('\n\n');

// Runs the real Codex provider and the fallback. Only the HTTP endpoint and the CLI are replaced.
async function summarizeWith({source, claims, status = 200, now}) {
	let observed;
	await withCli(source, async ({authPath, cliPath, calls}) => {
		// Tokens are compared by name so that a failing assertion never prints one.
		const names = new Map([
			[accessTokenOf({exp: LATER_EXP}), 'refreshed'],
			[accessTokenOf(claims), 'original'],
		]);
		const sentTokens = [];
		const codex = withFreshToken(new CodexOAuthProvider('codex-model', {
			authPath,
			httpClient: async (request) => {
				sentTokens.push(names.get(request.headers.Authorization.replace('Bearer ', '')) ?? 'other');
				return {status, text: completed('from codex')};
			},
		}), {authPath, configuredCliPath: cliPath, killGraceMs: 200, ...(now === undefined ? {} : {now})});
		const before = await readFile(authPath, 'utf8');
		const result = await summarizeWithFallback([
			{providerName: 'codex', model: 'codex-model', provider: codex},
			{providerName: 'openai', model: 'openai-model', provider: {summarize: async () => 'from api key'}},
		], {systemPrompt: 'system', userContent: 'paper'}, {timeoutMs: 20_000});
		observed = {
			sentTokens,
			result,
			cliStarts: (await calls()).filter((call) => call.pid !== undefined).length,
			loginFileChanged: before !== await readFile(authPath, 'utf8'),
		};
	}, {claims});
	return observed;
}

async function testExpiredTokenIsRefreshedOnceAndTheNewTokenIsSent() {
	const {sentTokens, result, cliStarts} = await summarizeWith({
		source: REFRESHES,
		claims: {exp: secondsFromNow(-MINUTE_SECONDS)},
	});
	assert.equal(cliStarts, 1);
	assert.deepEqual(sentTokens, ['refreshed']);
	assert.equal(result.providerName, 'codex');
}

async function testTokenCloseToExpiryIsRefreshedAndTheNewTokenIsSent() {
	const {sentTokens, cliStarts} = await summarizeWith({
		source: REFRESHES,
		claims: {exp: secondsFromNow(3 * MINUTE_SECONDS)},
	});
	assert.equal(cliStarts, 1);
	assert.deepEqual(sentTokens, ['refreshed']);
}

async function testExpiredTokenIsNeverSentWhenTheRefreshFails() {
	for (const source of [DOES_NOT_REFRESH, undefined]) {
		const {sentTokens, result, cliStarts, loginFileChanged} = await summarizeWith({
			source,
			claims: {exp: secondsFromNow(-MINUTE_SECONDS)},
		});
		assert.deepEqual(sentTokens, []);
		assert.equal(cliStarts, source === undefined ? 0 : 1);
		assert.equal(loginFileChanged, false);
		assert.equal(result.providerName, 'openai');
		assert.deepEqual(result.attempts[0], {
			attempt: 1,
			providerName: 'codex',
			model: 'codex-model',
			outcome: 'failure',
			reason: 'TOKEN_EXPIRED',
		});
	}
}

async function testUnexpiredTokenIsStillSentWhenTheRefreshFails() {
	const claims = {exp: secondsFromNow(3 * MINUTE_SECONDS)};
	const {sentTokens, result, cliStarts} = await summarizeWith({source: DOES_NOT_REFRESH, claims});
	assert.equal(cliStarts, 1);
	assert.deepEqual(sentTokens, ['original']);
	assert.equal(result.providerName, 'codex');
}

async function testTokenWithTimeLeftDoesNotStartTheCli() {
	const claims = {exp: secondsFromNow(60 * MINUTE_SECONDS)};
	const {sentTokens, cliStarts} = await summarizeWith({source: REFRESHES, claims});
	assert.equal(cliStarts, 0);
	assert.deepEqual(sentTokens, ['original']);
}

async function testRefreshStartsAtExactlyFiveMinutesLeft() {
	const exp = secondsFromNow(60 * MINUTE_SECONDS);
	const startsWhenLeft = async (leftMs) => (await summarizeWith({
		source: REFRESHES,
		claims: {exp},
		now: () => exp * 1000 - leftMs,
	})).cliStarts;
	assert.deepEqual(await Promise.all([300_001, 300_000].map(startsWhenLeft)), [0, 1]);
}

async function testTokenThatExpiresDuringAFailedRefreshIsNotSent() {
	const exp = secondsFromNow(60 * MINUTE_SECONDS);
	const times = [exp * 1000 - 1000, exp * 1000 + 1000];
	const {sentTokens, result} = await summarizeWith({
		source: DOES_NOT_REFRESH,
		claims: {exp},
		now: () => times.length > 1 ? times.shift() : times[0],
	});
	assert.deepEqual(sentTokens, []);
	assert.equal(result.attempts[0].reason, 'TOKEN_EXPIRED');
}

async function testUnknownExpiryIsSentWithoutStartingTheCli() {
	const {sentTokens, cliStarts} = await summarizeWith({source: REFRESHES, claims: {}});
	assert.equal(cliStarts, 0);
	assert.deepEqual(sentTokens, ['original']);
}

async function testUnauthorizedAfterARefreshDoesNotRefreshAgain() {
	const {sentTokens, result, cliStarts} = await summarizeWith({
		source: REFRESHES,
		claims: {exp: secondsFromNow(-MINUTE_SECONDS)},
		status: 401,
	});
	assert.equal(cliStarts, 1);
	assert.deepEqual(sentTokens, ['refreshed', 'refreshed'], 'the existing single retry after 401 must remain');
	assert.equal(result.attempts[0].reason, 'PROVIDER_ERROR');
}

const tests = [
	['an expired token is refreshed once and the new token is sent', testExpiredTokenIsRefreshedOnceAndTheNewTokenIsSent],
	['a token close to expiry is refreshed and the new token is sent', testTokenCloseToExpiryIsRefreshedAndTheNewTokenIsSent],
	['an expired token is never sent when the refresh fails', testExpiredTokenIsNeverSentWhenTheRefreshFails],
	['an unexpired token is still sent when the refresh fails', testUnexpiredTokenIsStillSentWhenTheRefreshFails],
	['a token with time left does not start the CLI', testTokenWithTimeLeftDoesNotStartTheCli],
	['the refresh starts at exactly five minutes left', testRefreshStartsAtExactlyFiveMinutesLeft],
	['a token that expires during a failed refresh is not sent', testTokenThatExpiresDuringAFailedRefreshIsNotSent],
	['an unknown expiry is sent without starting the CLI', testUnknownExpiryIsSentWithoutStartingTheCli],
	['a 401 after a refresh does not refresh again', testUnauthorizedAfterARefreshDoesNotRefreshAgain],
];

let failures = 0;
for (const [name, test] of tests) {
	try {
		await test();
		console.log(`ok - ${name}`);
	} catch (error) {
		failures += 1;
		console.error(`not ok - ${name}\n${error instanceof Error ? error.message : String(error)}`);
	}
}
if (failures > 0) process.exitCode = 1;
else console.log('codex_token_guard tests passed');
