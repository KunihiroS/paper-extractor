/* Safe auth-file access intentionally requires Node.js POSIX filesystem APIs. */
// The plugin only ever reads this file. Codex CLI is the single writer.
import {constants as fsConstants} from 'fs';
import {open as openFile} from 'fs/promises';
import {Buffer} from 'buffer';
import {homedir} from 'os';
import path from 'path';
import process from 'process';

const MAX_AUTH_FILE_SIZE = 1024 * 1024;
const MAX_AUTH_READ_CHUNK_SIZE = 64 * 1024;
const MAX_ACCESS_TOKEN_LENGTH = 16_384;
const ACCESS_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;
const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export type CodexAuth = {
	accessToken: string;
	accountId: string;
};

type SafeStat = {
	isFile(): boolean;
	uid: number;
	mode: number;
	size: number;
};

type SafeFileHandle = {
	stat(): Promise<SafeStat>;
	read(
		buffer: Buffer,
		offset: number,
		length: number,
		position: number
	): Promise<{bytesRead: number; buffer: Buffer}>;
	close(): Promise<void>;
};

export type SafeReaderDependencies = {
	getUid?: (() => number | undefined) | undefined;
	open?: ((authPath: string, flags: number) => Promise<SafeFileHandle>) | undefined;
	noFollowFlag?: number | undefined;
};

export class CodexProviderError extends Error {
	constructor(code: string) {
		super(code);
		this.name = 'CodexProviderError';
	}
}

export function fail(code: string): CodexProviderError {
	return new CodexProviderError(code);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function defaultCodexAuthPath(): string {
	return path.join(homedir(), '.codex', 'auth.json');
}

export function validateAuth(value: unknown): CodexAuth {
	if (!isRecord(value)) throw fail('CODEX_AUTH_INVALID');
	const accessToken = value.accessToken;
	const accountId = value.accountId;
	if (
		typeof accessToken !== 'string'
		|| accessToken.length === 0
		|| accessToken.length > MAX_ACCESS_TOKEN_LENGTH
		|| !ACCESS_TOKEN_PATTERN.test(accessToken)
	) {
		throw fail('CODEX_AUTH_ACCESS_TOKEN_INVALID');
	}
	if (
		typeof accountId !== 'string'
		|| accountId.length === 0
		|| accountId.length > 256
		|| !ACCOUNT_ID_PATTERN.test(accountId)
	) {
		throw fail('CODEX_AUTH_ACCOUNT_ID_INVALID');
	}
	return {accessToken, accountId};
}

function parseAuthJson(raw: string): CodexAuth {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw) as unknown;
	} catch {
		throw fail('CODEX_AUTH_JSON_INVALID');
	}
	if (!isRecord(parsed) || parsed.auth_mode !== 'chatgpt') {
		throw fail('CODEX_AUTH_MODE_INVALID');
	}
	if (!isRecord(parsed.tokens)) throw fail('CODEX_AUTH_TOKENS_INVALID');
	return validateAuth({
		accessToken: parsed.tokens.access_token,
		accountId: parsed.tokens.account_id,
	});
}

async function defaultOpen(authPath: string, flags: number): Promise<SafeFileHandle> {
	return await openFile(authPath, flags) as SafeFileHandle;
}

function defaultGetUid(): number | undefined {
	return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

export async function readAuthFile(
	authPath: string,
	dependencies: SafeReaderDependencies = {}
): Promise<CodexAuth> {
	const getUid = Object.prototype.hasOwnProperty.call(dependencies, 'getUid')
		? dependencies.getUid
		: defaultGetUid;
	const open = dependencies.open ?? defaultOpen;
	const noFollowFlag = dependencies.noFollowFlag ?? fsConstants.O_NOFOLLOW;
	if (typeof getUid !== 'function' || typeof noFollowFlag !== 'number') {
		throw fail('CODEX_AUTH_UNSUPPORTED');
	}
	let uid: number | undefined;
	try {
		uid = getUid();
	} catch {
		throw fail('CODEX_AUTH_UNSUPPORTED');
	}
	if (typeof uid !== 'number' || !Number.isInteger(uid) || uid < 0) {
		throw fail('CODEX_AUTH_UNSUPPORTED');
	}

	let handle: SafeFileHandle;
	try {
		handle = await open(authPath, fsConstants.O_RDONLY | noFollowFlag);
	} catch {
		throw fail('CODEX_AUTH_OPEN_FAILED');
	}

	let raw: string | undefined;
	let operationError: unknown;
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw fail('CODEX_AUTH_NOT_REGULAR');
		if (stat.uid !== uid) throw fail('CODEX_AUTH_OWNER_INVALID');
		if ((stat.mode & 0o077) !== 0) throw fail('CODEX_AUTH_PERMISSIONS_INVALID');
		if (!Number.isSafeInteger(stat.size) || stat.size < 0 || stat.size > MAX_AUTH_FILE_SIZE) {
			throw fail('CODEX_AUTH_TOO_LARGE');
		}
		const buffer = Buffer.alloc(MAX_AUTH_FILE_SIZE + 1);
		let totalBytesRead = 0;
		while (totalBytesRead < buffer.length) {
			const remaining = buffer.length - totalBytesRead;
			const length = Math.min(remaining, MAX_AUTH_READ_CHUNK_SIZE);
			const result = await handle.read(buffer, totalBytesRead, length, totalBytesRead);
			const bytesRead = result?.bytesRead;
			if (
				typeof bytesRead !== 'number'
				|| !Number.isInteger(bytesRead)
				|| bytesRead < 0
				|| bytesRead > length
			) {
				throw fail('CODEX_AUTH_READ_FAILED');
			}
			if (bytesRead === 0) break;
			totalBytesRead += bytesRead;
		}
		if (totalBytesRead > MAX_AUTH_FILE_SIZE) throw fail('CODEX_AUTH_TOO_LARGE');
		raw = buffer.toString('utf8', 0, totalBytesRead);
	} catch (error) {
		operationError = error;
	} finally {
		try {
			await handle.close();
		} catch (error) {
			if (operationError === undefined) operationError = error;
		}
	}
	if (operationError instanceof CodexProviderError) throw operationError;
	if (operationError !== undefined || raw === undefined) throw fail('CODEX_AUTH_READ_FAILED');
	return parseAuthJson(raw);
}
