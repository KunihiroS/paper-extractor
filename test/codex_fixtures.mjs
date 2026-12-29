// Shared by the tests that run a fake Codex CLI against a temporary login file.
import {Buffer} from 'node:buffer';
import {chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const SECRET_OUTPUT = 'cli-output-must-not-appear';
const HOUR_SECONDS = 3600;
const nowSeconds = Math.floor(Date.now() / 1000);
export const CURRENT_EXP = nowSeconds + HOUR_SECONDS;
export const LATER_EXP = nowSeconds + 240 * HOUR_SECONDS;

// Assembled at run time so that no token-shaped literal is stored in the repository.
export function authJson(claims) {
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
export function fakeCli(behavior, prelude = '') {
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

export const REPLY_OK = "reply({method: 'account/updated', params: {}}); reply({id: message.id, result: {account: {email: 'person@example.invalid'}}});";

// `claims: null` means that there is no login file.
export async function withCli(source, test, {claims = {exp: CURRENT_EXP}, cliName = 'codex'} = {}) {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'codex-refresh-test-')));
	const codexHome = path.join(root, '.codex');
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
	try {
		await test({root, authPath, cliPath, calls});
	} finally {
		await rm(root, {recursive: true, force: true});
	}
}
