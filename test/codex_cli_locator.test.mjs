import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url);
const {locateCodexCli} = jiti('../src/llm/codex/cli_locator.ts');

async function withHome(test) {
	const home = await mkdtemp(path.join(tmpdir(), 'codex-cli-home-'));
	try {
		await test(home);
	} finally {
		await rm(home, {recursive: true, force: true});
	}
}

async function addFile(filePath, mode = 0o755) {
	await mkdir(path.dirname(filePath), {recursive: true});
	await writeFile(filePath, '#!/bin/sh\n', 'utf8');
	await chmod(filePath, mode);
	return filePath;
}

const isolated = (home, overrides = {}) => ({home, pathValue: '/nonexistent/bin', systemDirectories: [], ...overrides});

async function testConfiguredPathWinsOverDiscovery() {
	await withHome(async (home) => {
		await addFile(path.join(home, '.local/bin/codex'));
		const configured = await addFile(path.join(home, 'custom/codex'));
		assert.equal((await locateCodexCli(` ${configured} `, isolated(home)))?.command, configured);
		assert.equal((await locateCodexCli('~/custom/codex', isolated(home)))?.command, configured);
	});
}

async function testUnusableConfiguredPathIsNotReplacedByDiscovery() {
	await withHome(async (home) => {
		await addFile(path.join(home, '.local/bin/codex'));
		const notExecutable = await addFile(path.join(home, 'custom/codex'), 0o644);
		const directory = path.join(home, 'custom');
		for (const configured of [path.join(home, 'missing'), notExecutable, directory, 'codex', './codex']) {
			assert.equal(await locateCodexCli(configured, isolated(home)), undefined, path.basename(configured));
		}
	});
}

async function testDiscoverySearchesPathThenCommonInstallDirectories() {
	const relativeLocations = [
		'.local/bin',
		'.npm-global/bin',
		'.local/share/pnpm',
		'Library/pnpm',
		'.volta/bin',
		'.bun/bin',
		'.nvm/versions/node/v22.3.0/bin',
	];
	for (const relative of relativeLocations) {
		await withHome(async (home) => {
			const expected = await addFile(path.join(home, relative, 'codex'));
			assert.equal((await locateCodexCli('', isolated(home)))?.command, expected, relative);
		});
	}
	await withHome(async (home) => {
		await addFile(path.join(home, '.local/bin/codex'));
		const inSystem = await addFile(path.join(home, 'system/codex'));
		const inPath = await addFile(path.join(home, 'path/codex'));
		const options = isolated(home, {systemDirectories: [path.dirname(inSystem)]});
		assert.equal((await locateCodexCli('', options))?.command, inSystem);
		assert.equal((await locateCodexCli('', {...options, pathValue: path.dirname(inPath)}))?.command, inPath);
	});
}

async function testRelativePathEntriesAreIgnored() {
	await withHome(async (home) => {
		const previous = process.cwd();
		await addFile(path.join(home, 'codex'));
		process.chdir(home);
		try {
			assert.equal(await locateCodexCli('', isolated(home, {pathValue: `.:${path.delimiter}:`})), undefined);
		} finally {
			process.chdir(previous);
		}
	});
}

async function testNothingInstalledIsReportedAsNotFound() {
	await withHome(async (home) => {
		assert.equal(await locateCodexCli('', isolated(home)), undefined);
	});
}

async function testChildPathAddsNodeDirectoriesWithoutDroppingTheOriginalPath() {
	await withHome(async (home) => {
		const command = await addFile(path.join(home, '.npm-global/bin/codex'));
		await addFile(path.join(home, '.nvm/versions/node/v9.11.2/bin/node'));
		await addFile(path.join(home, '.nvm/versions/node/v22.3.0/bin/node'));
		await addFile(path.join(home, '.nvm/versions/node/v20.19.0/bin/node'));

		const cli = await locateCodexCli(command, isolated(home, {pathValue: '/first/bin:/second/bin'}));

		const entries = cli.pathValue.split(path.delimiter);
		assert.equal(entries[0], path.dirname(command), 'a node next to codex must win');
		assert.deepEqual(entries.slice(1, 3), ['/first/bin', '/second/bin']);
		const nvmEntries = entries.filter((entry) => entry.includes('.nvm'));
		assert.deepEqual(nvmEntries, [path.join(home, '.nvm/versions/node/v22.3.0/bin')], 'only the newest nvm version');
		assert.equal(new Set(entries).size, entries.length, 'no duplicate entries');
		assert.ok(entries.every((entry) => path.isAbsolute(entry)));
	});
}

const tests = [
	['a configured path wins over discovery', testConfiguredPathWinsOverDiscovery],
	['an unusable configured path is not replaced by discovery', testUnusableConfiguredPathIsNotReplacedByDiscovery],
	['discovery searches PATH, then common install directories', testDiscoverySearchesPathThenCommonInstallDirectories],
	['relative PATH entries are ignored', testRelativePathEntriesAreIgnored],
	['nothing installed is reported as not found', testNothingInstalledIsReportedAsNotFound],
	['the child PATH adds node directories and keeps the original PATH', testChildPathAddsNodeDirectoriesWithoutDroppingTheOriginalPath],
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
else console.log('codex_cli_locator tests passed');
