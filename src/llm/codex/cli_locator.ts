import {constants as fsConstants} from 'fs';
import {access, readdir, stat} from 'fs/promises';
import {homedir} from 'os';
import path from 'path';
import process from 'process';

export type CodexCli = Readonly<{
	/** Absolute path of the executable. */
	command: string;
	/** PATH value for the child process, so that a Node.js launcher script can find `node`. */
	pathValue: string;
}>;

export type CliLocatorOptions = {
	home?: string;
	pathValue?: string;
	systemDirectories?: readonly string[];
};

// Default locations of common installers. A desktop app started from the GUI does not
// inherit the PATH of an interactive shell, so these are searched in addition to PATH.
const SYSTEM_DIRECTORIES = ['/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin', '/usr/local/bin', '/usr/bin'];
const HOME_DIRECTORIES = [
	['.local', 'bin'],
	['.npm-global', 'bin'],
	['.local', 'share', 'pnpm'],
	['Library', 'pnpm'],
	['.volta', 'bin'],
	['.bun', 'bin'],
	['.asdf', 'shims'],
	['.local', 'share', 'mise', 'shims'],
	['.local', 'share', 'fnm', 'aliases', 'default', 'bin'],
];
const NODE_VERSION_PATTERN = /^v(\d+)\.(\d+)\.(\d+)$/;

async function isExecutableFile(filePath: string): Promise<boolean> {
	try {
		if (!(await stat(filePath)).isFile()) return false;
		await access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function listNvmDirectories(home: string): Promise<string[]> {
	const versionsDirectory = path.join(home, '.nvm', 'versions', 'node');
	let names: string[];
	try {
		names = await readdir(versionsDirectory);
	} catch {
		return [];
	}
	return names
		.map((name) => ({name, parts: NODE_VERSION_PATTERN.exec(name)?.slice(1).map(Number)}))
		.filter((entry): entry is {name: string; parts: number[]} => entry.parts !== undefined)
		.sort((left, right) => {
			for (let index = 0; index < 3; index += 1) {
				const difference = (right.parts[index] ?? 0) - (left.parts[index] ?? 0);
				if (difference !== 0) return difference;
			}
			return 0;
		})
		.map(({name}) => path.join(versionsDirectory, name, 'bin'));
}

function expandHome(value: string, home: string): string {
	return value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
}

/**
 * Finds Codex CLI without a shell. A configured path is used as is: when it is unusable,
 * the result is "not found" instead of silently starting another installation.
 */
export async function locateCodexCli(
	configuredPath: string,
	options: CliLocatorOptions = {}
): Promise<CodexCli | undefined> {
	const home = options.home ?? homedir();
	const inheritedDirectories = (options.pathValue ?? process.env.PATH ?? '')
		.split(path.delimiter)
		.filter((directory) => path.isAbsolute(directory));
	const installDirectories = [
		...(options.systemDirectories ?? SYSTEM_DIRECTORIES),
		...HOME_DIRECTORIES.map((segments) => path.join(home, ...segments)),
	];
	const nvmDirectories = await listNvmDirectories(home);

	const configured = expandHome(configuredPath.trim(), home);
	const candidates = configured.length > 0
		? [configured].filter((candidate) => path.isAbsolute(candidate))
		: [...inheritedDirectories, ...installDirectories, ...nvmDirectories]
			.map((directory) => path.join(directory, 'codex'));

	for (const command of candidates) {
		if (!await isExecutableFile(command)) continue;
		const childDirectories = [
			path.dirname(command),
			...inheritedDirectories,
			...installDirectories,
			...nvmDirectories.slice(0, 1),
		];
		return {command, pathValue: [...new Set(childDirectories)].join(path.delimiter)};
	}
	return undefined;
}
