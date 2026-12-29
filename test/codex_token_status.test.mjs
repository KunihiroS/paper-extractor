import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {chmod, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url);
const {describeTokenStatus, readTokenStatus} = jiti('../src/llm/codex/token_status.ts');

const NOW = Date.UTC(2030, 0, 10, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ACCOUNT_ID = 'account-must-not-appear';
const EMAIL = 'person@example.invalid';

// Assembled at run time so that no token-shaped literal is stored in the repository.
function fakeToken(claims) {
	const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return [encode({alg: 'none'}), encode(claims), 'signature'].join('.');
}

function authJson(accessToken) {
	return JSON.stringify({
		auth_mode: 'chatgpt',
		tokens: {access_token: accessToken, account_id: ACCOUNT_ID, refresh_token: 'refresh-must-not-appear'},
	});
}

async function withAuthFile(content, test, mode = 0o600) {
	const directory = await mkdtemp(path.join(tmpdir(), 'codex-status-test-'));
	const authPath = path.join(directory, 'auth.json');
	try {
		if (content !== undefined) {
			await writeFile(authPath, content, 'utf8');
			await chmod(authPath, mode);
		}
		return await test(authPath, directory);
	} finally {
		await rm(directory, {recursive: true, force: true});
	}
}

const statusOf = (content, mode) => withAuthFile(
	content,
	(authPath) => readTokenStatus({authPath, now: () => NOW}),
	mode
);

async function testUnexpiredTokenIsValidWithItsExpiry() {
	const expiresAtMs = NOW + 3 * DAY;
	assert.deepEqual(
		await statusOf(authJson(fakeToken({exp: expiresAtMs / 1000, email: EMAIL}))),
		{state: 'valid', expiresAtMs}
	);
}

async function testTokenIsExpiredFromTheExpiryInstant() {
	for (const expiresAtMs of [NOW, NOW - 1000, NOW - 3 * DAY]) {
		assert.deepEqual(
			await statusOf(authJson(fakeToken({exp: expiresAtMs / 1000}))),
			{state: 'expired', expiresAtMs}
		);
	}
}

async function testTokenWithoutReadableExpiryIsUnknown() {
	const tokens = [
		'opaque-token',
		'only.two',
		'a.%%%.c'.replaceAll('%', '~'),
		fakeToken({}),
		fakeToken({exp: '1893456000'}),
		fakeToken({exp: -1}),
		fakeToken({exp: 1e300}),
		fakeToken(null),
		fakeToken([1]),
	];
	for (const token of tokens) {
		assert.deepEqual(await statusOf(authJson(token)), {state: 'unknown'}, `case ${tokens.indexOf(token)}`);
	}
}

async function testMissingOrUnsafeLoginIsUnavailable() {
	const usable = authJson(fakeToken({exp: (NOW + DAY) / 1000}));
	const cases = [
		['missing file', undefined, 0o600],
		['malformed JSON', '{', 0o600],
		['API key login', JSON.stringify({auth_mode: 'apikey', tokens: null}), 0o600],
		['readable by other users', usable, 0o644],
	];
	for (const [name, content, mode] of cases) {
		assert.deepEqual(await statusOf(content, mode), {state: 'unavailable'}, name);
	}
	await withAuthFile(usable, async (authPath, directory) => {
		const linkPath = path.join(directory, 'link.json');
		await symlink(authPath, linkPath);
		assert.deepEqual(await readTokenStatus({authPath: linkPath, now: () => NOW}), {state: 'unavailable'});
	});
}

async function testDescriptionsShowStateLocalExpiryAndRemainingTime() {
	const previousTimeZone = process.env.TZ;
	process.env.TZ = 'Asia/Tokyo';
	try {
		const cases = [
			[{state: 'valid', expiresAtMs: NOW + 9 * DAY + 23 * HOUR}, 'Within expiry. Expires 2030-01-20 20:00 (9 days 23 hours left).'],
			[{state: 'valid', expiresAtMs: NOW + HOUR + MINUTE}, 'Within expiry. Expires 2030-01-10 22:01 (1 hour 1 minute left).'],
			[{state: 'valid', expiresAtMs: NOW + 30_000}, 'Within expiry. Expires 2030-01-10 21:00 (less than a minute left).'],
			[{state: 'expired', expiresAtMs: NOW - 2 * DAY}, 'Expired. Expired 2030-01-08 21:00 (2 days ago).'],
			[{state: 'unavailable'}, 'Not logged in, or the login file could not be read safely.'],
			[{state: 'unknown'}, 'Logged in, but the expiry could not be determined.'],
		];
		for (const [status, expected] of cases) {
			assert.equal(describeTokenStatus(status, NOW), expected);
		}
	} finally {
		if (previousTimeZone === undefined) delete process.env.TZ;
		else process.env.TZ = previousTimeZone;
	}
}

async function testStatusCarriesNoCredentialOrIdentity() {
	const token = fakeToken({exp: (NOW + DAY) / 1000, email: EMAIL});
	const status = await statusOf(authJson(token));
	const visible = JSON.stringify(status) + describeTokenStatus(status, NOW);
	for (const secret of [token, ACCOUNT_ID, EMAIL, 'refresh-must-not-appear']) {
		assert.equal(visible.includes(secret), false);
	}
	assert.deepEqual(Object.keys(status).sort(), ['expiresAtMs', 'state']);
}

const tests = [
	['an unexpired token is valid with its expiry', testUnexpiredTokenIsValidWithItsExpiry],
	['a token is expired from the expiry instant', testTokenIsExpiredFromTheExpiryInstant],
	['a token without a readable expiry is unknown', testTokenWithoutReadableExpiryIsUnknown],
	['a missing or unsafe login is unavailable', testMissingOrUnsafeLoginIsUnavailable],
	['descriptions show state, local expiry and remaining time', testDescriptionsShowStateLocalExpiryAndRemainingTime],
	['status carries no credential or identity', testStatusCarriesNoCredentialOrIdentity],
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
else console.log('codex_token_status tests passed');
