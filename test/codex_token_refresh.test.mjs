import assert from 'node:assert/strict';
import {Buffer} from 'node:buffer';
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url);
const {describeRefreshResult, refreshCodexToken} = jiti('../src/llm/codex/token_refresh.ts');

const SECRET_OUTPUT = 'cli-output-must-not-appear';
const HOUR_SECONDS = 3600;
const nowSeconds = Math.floor(Date.now() / 1000);
const CURRENT_EXP = nowSeconds + HOUR_SECONDS;
const LATER_EXP = nowSeconds + 240 * HOUR_SECONDS;

// Assembled at run time so that no token-shaped literal is stored in the repository.
function authJson(claims) {
	const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return JSON.stringify({
		auth_mode: 'chatgpt',
		tokens: {
			access_token: [encode({alg: 'none'}), encode(claims), 'signature'].join('.'),
			account_id: 'account-1',
		},
	});
}

// A real child process that speaks the same line-delimited protocol as `codex app-server`.
// `behavior` runs when the refresh request arrives.
function fakeCli(behavior, prelude = '') {
	return `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const home = process.env.CODEX_HOME;
const record = (value) => fs.appendFileSync(path.join(home, 'calls.log'), JSON.stringify(value) + '\\n');
const reply = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const extend = () => fs.writeFileSync(path.join(home, 'auth.json'), fs.readFileSync(path.join(home, 'next.json')));
record({pid: process.pid, args: process.argv.slice(2), cwd: process.cwd()});
${prelude}
process.stdout.write('${SECRET_OUTPUT} not json\\n');
process.stderr.write('${SECRET_OUTPUT}\\n');
let buffer = '';
process.stdin.on('data', (chunk) => {
	buffer += chunk;
	for (let end = buffer.indexOf('\\n'); end >= 0; end = buffer.indexOf('\\n')) {
		const message = JSON.parse(buffer.slice(0, end));
		buffer = buffer.slice(end + 1);
		record({method: message.method, params: message.params});
		if (message.method === 'initialize') reply({id: message.id, result: {userAgent: '${SECRET_OUTPUT}'}});
		if (message.method === 'account/read') { ${behavior} }
	}
});
`;
}

const REPLY_OK = "reply({method: 'account/updated', params: {}}); reply({id: message.id, result: {account: {email: 'person@example.invalid'}}});";

// `claims: null` means that there is no login file.
async function withCli(source, test, {claims = {exp: CURRENT_EXP}, cliName = 'codex'} = {}) {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'codex-refresh-test-')));
	const codexHome = path.join(root, 'codex-home');
	const authPath = path.join(codexHome, 'auth.json');
	const cliPath = path.join(root, 'bin', cliName);
	await mkdir(codexHome, {recursive: true});
	await mkdir(path.dirname(cliPath), {recursive: true});
	if (claims !== null) await writeFile(authPath, authJson(claims), {encoding: 'utf8', mode: 0o600});
	await writeFile(path.join(codexHome, 'next.json'), authJson({exp: LATER_EXP}), {encoding: 'utf8', mode: 0o600});
	if (source !== undefined) {
		await writeFile(cliPath, source, 'utf8');
		await chmod(cliPath, 0o755);
	}
	const calls = async () => {
		try {
			return (await readFile(path.join(codexHome, 'calls.log'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
		} catch {
			return [];
		}
	};
	const refresh = (overrides = {}) => refreshCodexToken({
		configuredCliPath: cliPath,
		authPath,
		timeoutMs: 10_000,
		killGraceMs: 200,
		...overrides,
	});
	try {
		await test({root, authPath, calls, refresh});
	} finally {
		await rm(root, {recursive: true, force: true});
	}
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function assertGone(pids, label) {
	assert.ok(pids.length > 0, `${label}: no process was recorded`);
	const deadline = Date.now() + 3000;
	while (pids.some(isAlive) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(pids.filter(isAlive), [], `${label}: processes were left running`);
}

const startedPids = async (calls) => (await calls()).filter((call) => call.pid !== undefined).map((call) => call.pid);

async function testExtendedExpiryIsReportedAsRefreshed() {
	await withCli(fakeCli(`extend(); ${REPLY_OK}`), async ({refresh, calls}) => {
		const result = await refresh();

		assert.deepEqual(result, {ok: true, expiresAtMs: LATER_EXP * 1000});
		const recorded = await calls();
		assert.deepEqual(recorded[0].args, ['app-server']);
		assert.deepEqual(recorded.slice(1).map(({method}) => method), ['initialize', 'initialized', 'account/read']);
		assert.deepEqual(recorded.at(-1).params, {refreshToken: true});
		await assertGone(await startedPids(calls), 'success');
	});
}

async function testSuccessfulReplyWithoutLaterExpiryIsNotRefreshed() {
	await withCli(fakeCli(REPLY_OK), async ({refresh, authPath}) => {
		const before = await readFile(authPath, 'utf8');
		assert.deepEqual(await refresh(), {ok: false, reason: 'NOT_EXTENDED'});
		assert.equal(await readFile(authPath, 'utf8'), before, 'the plugin must not write the login file');
	});
}

async function testMissingCliIsReported() {
	await withCli(undefined, async ({refresh}) => {
		assert.deepEqual(await refresh(), {ok: false, reason: 'CLI_NOT_FOUND'});
	});
}

async function testCliFailuresAreReported() {
	const cases = [
		['error reply', fakeCli("reply({id: message.id, error: {code: -32000, message: 'x'}});")],
		['early exit', fakeCli('process.exit(3);')],
		['exit before the handshake', `#!${process.execPath}\nprocess.exit(1);\n`],
		['missing interpreter', '#!/nonexistent/interpreter\n'],
		['endless line', fakeCli("process.stdout.write('x'.repeat(3 * 1024 * 1024));")],
	];
	for (const [name, source] of cases) {
		await withCli(source, async ({refresh}) => {
			assert.deepEqual(await refresh(), {ok: false, reason: 'CLI_ERROR'}, name);
		});
	}
}

async function testTimeoutStopsTheWholeProcessGroup() {
	const prelude = `
process.on('SIGTERM', () => {});
const helper = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {stdio: 'inherit'});
record({pid: helper.pid});
setInterval(() => {}, 1000);`;
	await withCli(fakeCli('/* never replies */', prelude), async ({refresh, calls}) => {
		const startedAt = Date.now();
		assert.deepEqual(await refresh({timeoutMs: 700}), {ok: false, reason: 'TIMEOUT'});
		assert.ok(Date.now() - startedAt < 5000, 'the time limit was not applied');
		const pids = await startedPids(calls);
		assert.equal(pids.length, 2);
		await assertGone(pids, 'timeout');
	});
}

async function testCliThatStaysAfterReplyingIsStopped() {
	await withCli(fakeCli(`extend(); ${REPLY_OK}`, 'setInterval(() => {}, 1000);'), async ({refresh, calls}) => {
		assert.equal((await refresh()).ok, true);
		await assertGone(await startedPids(calls), 'lingering CLI');
	});
}

async function testRefreshEndsEvenIfADetachedHelperKeepsTheOutputOpen() {
	const prelude = `
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], {stdio: 'inherit', detached: true});
record({pid: helper.pid});`;
	await withCli(fakeCli(`extend(); ${REPLY_OK} process.exit(0);`, prelude), async ({refresh, calls}) => {
		const waited = new Promise((resolve) => setTimeout(resolve, 2000, 'still running'));
		const result = await Promise.race([refresh(), waited]);
		const helperPid = (await startedPids(calls))[1];
		process.kill(helperPid, 'SIGKILL');
		assert.deepEqual(result, {ok: true, expiresAtMs: LATER_EXP * 1000});
	});
}

async function testConcurrentCallsShareOneRefresh() {
	await withCli(fakeCli(`setTimeout(() => { extend(); ${REPLY_OK} }, 150);`), async ({refresh, calls}) => {
		const [first, second] = await Promise.all([refresh(), refresh()]);

		assert.deepEqual(first, {ok: true, expiresAtMs: LATER_EXP * 1000});
		assert.deepEqual(second, first);
		assert.equal((await startedPids(calls)).length, 1);
		assert.deepEqual(await refresh(), {ok: false, reason: 'NOT_EXTENDED'}, 'a later refresh starts again');
		assert.equal((await startedPids(calls)).length, 2);
	});
}

async function testCliIsNotStartedWhenTheResultCouldNotBeVerified() {
	for (const claims of [null, {}]) {
		await withCli(fakeCli(`extend(); ${REPLY_OK}`), async ({refresh, calls}) => {
			assert.deepEqual(await refresh(), {ok: false, reason: 'LOGIN_UNREADABLE'});
			assert.deepEqual(await calls(), []);
		}, {claims});
	}
}

async function testCliPathIsNotInterpretedByAShell() {
	const cliName = 'codex $(touch injected) ; touch injected';
	await withCli(fakeCli(`extend(); ${REPLY_OK}`), async ({refresh, root, calls}) => {
		assert.equal((await refresh()).ok, true);
		const {cwd} = (await calls())[0];
		for (const directory of [root, path.join(root, 'bin'), cwd, process.cwd()]) {
			await assert.rejects(stat(path.join(directory, 'injected')));
		}
	}, {cliName});
}

function testDescriptionsDistinguishEveryOutcomeAndSuggestLogin() {
	const reasons = ['LOGIN_UNREADABLE', 'CLI_NOT_FOUND', 'TIMEOUT', 'CLI_ERROR', 'NOT_EXTENDED'];
	const failures = reasons.map((reason) => describeRefreshResult({ok: false, reason}));
	assert.equal(new Set(failures).size, reasons.length);
	for (const text of failures) {
		assert.match(text, /^Token was not refreshed: /);
		assert.match(text, /`codex login`/);
	}
	assert.equal(describeRefreshResult({ok: true, expiresAtMs: LATER_EXP * 1000}), 'Token refreshed.');
}

async function testResultsNeverContainCliOutput() {
	for (const behavior of [`extend(); ${REPLY_OK}`, REPLY_OK, `reply({id: message.id, error: {message: '${SECRET_OUTPUT}'}});`]) {
		await withCli(fakeCli(behavior), async ({refresh}) => {
			const result = await refresh();
			const visible = JSON.stringify(result) + describeRefreshResult(result);
			assert.equal(visible.includes(SECRET_OUTPUT), false);
			assert.equal(visible.includes('person@example.invalid'), false);
		});
	}
}

const tests = [
	['an extended expiry is reported as refreshed', testExtendedExpiryIsReportedAsRefreshed],
	['a successful reply without a later expiry is not refreshed', testSuccessfulReplyWithoutLaterExpiryIsNotRefreshed],
	['a missing CLI is reported', testMissingCliIsReported],
	['CLI failures are reported', testCliFailuresAreReported],
	['a timeout stops the whole process group', testTimeoutStopsTheWholeProcessGroup],
	['a CLI that stays after replying is stopped', testCliThatStaysAfterReplyingIsStopped],
	['a refresh ends even if a detached helper keeps the output open', testRefreshEndsEvenIfADetachedHelperKeepsTheOutputOpen],
	['concurrent calls share one refresh', testConcurrentCallsShareOneRefresh],
	['the CLI is not started when the result could not be verified', testCliIsNotStartedWhenTheResultCouldNotBeVerified],
	['the CLI path is not interpreted by a shell', testCliPathIsNotInterpretedByAShell],
	['descriptions distinguish every outcome and suggest login', testDescriptionsDistinguishEveryOutcomeAndSuggestLogin],
	['results never contain CLI output', testResultsNeverContainCliOutput],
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
else console.log('codex_token_refresh tests passed');
