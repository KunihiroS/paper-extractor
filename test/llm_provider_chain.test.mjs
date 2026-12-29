import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import jitiFactory from 'jiti';
import {fakeCli, REPLY_OK, withCli} from './codex_fixtures.mjs';

const jiti = jitiFactory(import.meta.url);
const providerModule = jiti('../src/llm/createProvider.ts');
const {createProviderChain} = providerModule;
const {summarizeWithFallback} = jiti('../src/llm/fallback.ts');
const {readEnvFileOrThrow} = jiti('../src/llm/env.ts');
const params = {systemPrompt: 'Summarize safely.', userContent: '<html>paper</html>'};

function provider(summary = 'summary') {
	return {summarize: async () => summary};
}

function settings(envPath = '/test/.env') {
	return {envPath};
}

function dependencies(env, overrides = {}) {
	return {
		readEnv: async () => env,
		createOpenAi: () => provider('openai summary'),
		createCodex: () => provider('codex summary'),
		createGemini: () => provider('gemini summary'),
		...overrides,
	};
}

async function rejectionCode(action) {
	try {
		await action();
		assert.fail('Expected provider to reject');
	} catch (error) {
		return error instanceof Error ? error.message : error;
	}
}

async function withEnvFile(content, test) {
	const directory = await mkdtemp(path.join(tmpdir(), 'llm-chain-test-'));
	const envPath = path.join(directory, '.env');
	try {
		await writeFile(envPath, content, 'utf8');
		await test(envPath);
	} finally {
		await rm(directory, {recursive: true, force: true});
	}
}

async function testExportExists() {
	assert.equal(typeof createProviderChain, 'function');
}

function fullEnv(overrides = {}) {
	return {
		LLM_PROVIDER: 'openai',
		OPENAI_API_KEY: 'openai-key',
		OPENAI_MODEL: 'openai-model',
		CODEX_MODEL: 'codex-model',
		GEMINI_API_KEY: 'gemini-key',
		GEMINI_MODEL: 'gemini-model',
		...overrides,
	};
}

function attemptNamed(chain, providerName) {
	const found = chain.find((attempt) => attempt.providerName === providerName);
	assert.ok(found, `missing ${providerName} attempt`);
	return found;
}

async function testEnvFileExposesProviderSelector() {
	await withEnvFile('LLM_PROVIDER="gemini"', async (envPath) => {
		const env = await readEnvFileOrThrow(envPath);
		assert.equal(env.LLM_PROVIDER, 'gemini');
	});
}

async function testOpenAiSelectorTriesCodexThenApiKeyThenGemini() {
	for (const selector of ['openai', ' openai ', undefined, '', '   ']) {
		const chain = await createProviderChain(settings(), dependencies(fullEnv({LLM_PROVIDER: selector})));

		assert.deepEqual(chain.map(({providerName, model}) => ({providerName, model})), [
			{providerName: 'codex', model: 'codex-model'},
			{providerName: 'openai', model: 'openai-model'},
			{providerName: 'gemini', model: 'gemini-model'},
		], `selector=${String(selector)}`);
	}
}

async function testOpenAiSelectorStopsAtTheFirstSuccess() {
	const cases = [
		{failing: [], expectedCalls: ['codex']},
		{failing: ['codex'], expectedCalls: ['codex', 'openai']},
		{failing: ['codex', 'openai'], expectedCalls: ['codex', 'openai', 'gemini']},
	];
	for (const {failing, expectedCalls} of cases) {
		const calls = [];
		const recording = (name) => () => ({summarize: async () => {
			calls.push(name);
			if (failing.includes(name)) throw new Error('failed');
			return `${name} summary`;
		}});
		const chain = await createProviderChain(settings(), dependencies(fullEnv(), {
			createCodex: recording('codex'),
			createOpenAi: recording('openai'),
			createGemini: recording('gemini'),
		}));

		const result = await summarizeWithFallback(chain, params, {timeoutMs: 100});

		assert.deepEqual(calls, expectedCalls);
		assert.equal(result.providerName, expectedCalls.at(-1));
	}
}

async function testGeminiSelectorTriesOnlyGemini() {
	const constructed = [];
	const chain = await createProviderChain(settings(), dependencies(fullEnv({LLM_PROVIDER: 'gemini'}), {
		createCodex: () => {
			constructed.push('codex');
			return provider();
		},
		createOpenAi: () => {
			constructed.push('openai');
			return provider();
		},
		createGemini: () => {
			constructed.push('gemini');
			return provider();
		},
	}));

	assert.deepEqual(chain.map(({providerName, model}) => ({providerName, model})), [
		{providerName: 'gemini', model: 'gemini-model'},
	]);
	assert.deepEqual(constructed, ['gemini']);
}

async function testUnsupportedSelectorIsRejectedWithoutEchoingTheValue() {
	for (const selector of ['codex', 'OpenAI', 'openai,gemini', 'misplaced-secret-value']) {
		const constructed = [];
		const recording = (name) => () => {
			constructed.push(name);
			return provider();
		};

		const code = await rejectionCode(() => createProviderChain(settings(), dependencies(fullEnv({LLM_PROVIDER: selector}), {
			createCodex: recording('codex'),
			createOpenAi: recording('openai'),
			createGemini: recording('gemini'),
		})));

		assert.equal(code, 'LLM_PROVIDER_INVALID', selector);
		assert.deepEqual(constructed, [], selector);
	}
}

async function testCodexModelPrefersCodexModelThenOpenAiModel() {
	const cases = [
		{lines: ['CODEX_MODEL=  configured-codex  ', 'OPENAI_MODEL=openai-model'], expected: 'configured-codex'},
		{lines: ['CODEX_MODEL=   ', 'OPENAI_MODEL=  openai-model  '], expected: 'openai-model'},
		{lines: ['OPENAI_MODEL=openai-model'], expected: 'openai-model'},
	];
	for (const {lines, expected} of cases) {
		await withEnvFile(lines.join('\n'), async (envPath) => {
			const received = [];
			const chain = await createProviderChain(settings(envPath), {
				createOpenAi: () => provider(),
				createCodex: (model) => {
					received.push(model);
					return provider();
				},
				createGemini: () => provider(),
			});
			assert.equal(attemptNamed(chain, 'codex').model, expected);
			assert.deepEqual(received, [expected]);
		});
	}
}

async function testMissingCodexAndOpenAiModelsFailOnlyTheirOwnAttempts() {
	let codexConstructed = 0;
	const chain = await createProviderChain(settings(), dependencies(fullEnv({CODEX_MODEL: ' ', OPENAI_MODEL: undefined}), {
		createCodex: () => {
			codexConstructed += 1;
			return provider();
		},
	}));

	assert.equal(attemptNamed(chain, 'codex').model, '');
	assert.equal(codexConstructed, 0);
	assert.equal(
		await rejectionCode(() => attemptNamed(chain, 'codex').provider.summarize(params)),
		'CODEX_MODEL_MISSING'
	);
	const result = await summarizeWithFallback(chain, params, {timeoutMs: 100});
	assert.equal(result.providerName, 'gemini');
}

async function testFactoryExceptionsAreIsolatedWithoutRawValues() {
	const secret = 'factory-secret-must-not-survive';
	const thrownValues = [new Error(`constructor failed: ${secret}`), {token: secret}, secret];
	const factoryCases = [
		{factory: 'createOpenAi', providerName: 'openai', code: 'OPENAI_PROVIDER_CREATE_FAILED'},
		{factory: 'createCodex', providerName: 'codex', code: 'CODEX_PROVIDER_CREATE_FAILED'},
		{factory: 'createGemini', providerName: 'gemini', code: 'GEMINI_PROVIDER_CREATE_FAILED'},
	];

	for (const factoryCase of factoryCases) {
		for (const thrownValue of thrownValues) {
			const chain = await createProviderChain(settings(), dependencies({
				OPENAI_API_KEY: 'openai-key',
				OPENAI_MODEL: 'openai-model',
				CODEX_MODEL: 'codex-model',
				GEMINI_API_KEY: 'gemini-key',
				GEMINI_MODEL: 'gemini-model',
			}, {
				[factoryCase.factory]: () => {
					throw thrownValue;
				},
			}));

			assert.equal(chain.length, 3, factoryCase.factory);
			const failedAttempt = attemptNamed(chain, factoryCase.providerName);
			assert.equal(
				await rejectionCode(() => failedAttempt.provider.summarize(params)),
				factoryCase.code,
				factoryCase.factory
			);
			await assert.rejects(failedAttempt.provider.summarize(params), (error) => {
				assert.equal(error instanceof Error, true);
				assert.equal('cause' in error, false);
				assert.equal(JSON.stringify(error).includes(secret), false);
				assert.equal(error.message.includes(secret), false);
				return true;
			});
		}
	}
}

async function testFactoryFailureFallsBackToTheNextProvider() {
	const calls = [];
	const chain = await createProviderChain(settings(), dependencies(fullEnv(), {
		createCodex: () => {
			calls.push('construct-codex');
			throw new Error('Authorization: Bearer factory-secret');
		},
		createOpenAi: () => ({summarize: async () => {
			calls.push('summarize-openai');
			return 'openai recovered summary';
		}}),
		createGemini: () => {
			calls.push('construct-gemini');
			return provider('unused');
		},
	}));

	const result = await summarizeWithFallback(chain, params, {timeoutMs: 100});
	assert.deepEqual(
		{summary: result.summary, providerName: result.providerName, attempts: result.attempts, calls},
		{
			summary: 'openai recovered summary',
			providerName: 'openai',
			attempts: [
				{attempt: 1, providerName: 'codex', model: 'codex-model', outcome: 'failure', reason: 'PROVIDER_ERROR'},
				{attempt: 2, providerName: 'openai', model: 'openai-model', outcome: 'success'},
			],
			calls: ['construct-codex', 'construct-gemini', 'summarize-openai'],
		}
	);
}

async function testInvalidConfiguredModelsAreSafeDeferredFailures() {
	const invalidValues = [
		{name: 'space', value: 'model with space'},
		{name: 'newline', value: 'model\ninjected'},
		{name: 'non-ASCII', value: 'モデル'},
		{name: '257 characters', value: 'm'.repeat(257)},
	];
	const providerCases = [
		{envKey: 'OPENAI_MODEL', factory: 'createOpenAi', providerName: 'openai', code: 'OPENAI_MODEL_INVALID'},
		{envKey: 'CODEX_MODEL', factory: 'createCodex', providerName: 'codex', code: 'CODEX_MODEL_INVALID'},
		{envKey: 'GEMINI_MODEL', factory: 'createGemini', providerName: 'gemini', code: 'GEMINI_MODEL_INVALID'},
	];

	for (const providerCase of providerCases) {
		for (const invalidValue of invalidValues) {
			let invalidFactoryCalls = 0;
			const env = {
				OPENAI_API_KEY: 'openai-key',
				OPENAI_MODEL: 'openai-model',
				CODEX_MODEL: 'codex-model',
				GEMINI_API_KEY: 'gemini-key',
				GEMINI_MODEL: 'gemini-model',
				[providerCase.envKey]: invalidValue.value,
			};
			const chain = await createProviderChain(settings(), dependencies(env, {
				[providerCase.factory]: () => {
					invalidFactoryCalls += 1;
					return provider();
				},
			}));

			assert.equal(chain.length, 3, `${providerCase.envKey}/${invalidValue.name}`);
			const failedAttempt = attemptNamed(chain, providerCase.providerName);
			assert.equal(failedAttempt.model, '<invalid>', `${providerCase.envKey}/${invalidValue.name}`);
			assert.equal(invalidFactoryCalls, 0, `${providerCase.envKey}/${invalidValue.name}`);
			assert.equal(
				await rejectionCode(() => failedAttempt.provider.summarize(params)),
				providerCase.code,
				`${providerCase.envKey}/${invalidValue.name}`
			);
			assert.equal(
				[...failedAttempt.model].every((character) => {
					const codePoint = character.codePointAt(0);
					return codePoint !== undefined && codePoint >= 0x21 && codePoint <= 0x7e;
				}),
				true
			);
			assert.equal(failedAttempt.model.includes(invalidValue.value), false);
		}
	}
}

async function testEnvFileTabAndControlModelsAreSanitized() {
	await withEnvFile([
		'OPENAI_API_KEY=openai-key',
		'OPENAI_MODEL="openai\tmodel"',
		'CODEX_MODEL="codex\u0001model"',
		'GEMINI_API_KEY=gemini-key',
		'GEMINI_MODEL=gemini-model',
	].join('\n'), async (envPath) => {
		const calls = [];
		const chain = await createProviderChain(settings(envPath), {
			createOpenAi: () => {
				calls.push('openai');
				return provider();
			},
			createCodex: () => {
				calls.push('codex');
				return provider();
			},
			createGemini: () => provider(),
		});

		assert.equal(chain.length, 3);
		assert.deepEqual(chain.slice(0, 2).map(({model}) => model), ['<invalid>', '<invalid>']);
		assert.deepEqual(calls, []);
		assert.equal(await rejectionCode(() => attemptNamed(chain, 'openai').provider.summarize(params)), 'OPENAI_MODEL_INVALID');
		assert.equal(await rejectionCode(() => attemptNamed(chain, 'codex').provider.summarize(params)), 'CODEX_MODEL_INVALID');
	});
}

async function testValidModelIdBoundaryAndCommonCharacters() {
	const modelIds = ['vendor/model:v1.2_test-name+fast', 'm'.repeat(256)];
	for (const modelId of modelIds) {
		const received = [];
		const chain = await createProviderChain(settings(), dependencies({
			OPENAI_API_KEY: 'openai-key',
			OPENAI_MODEL: modelId,
			CODEX_MODEL: modelId,
			GEMINI_API_KEY: 'gemini-key',
			GEMINI_MODEL: modelId,
		}, {
			createOpenAi: (_apiKey, model) => {
				received.push(['openai', model]);
				return provider();
			},
			createCodex: (model) => {
				received.push(['codex', model]);
				return provider();
			},
			createGemini: (_apiKey, model) => {
				received.push(['gemini', model]);
				return provider();
			},
		}));

		assert.equal(chain.length, 3);
		assert.deepEqual(received, [
			['codex', modelId],
			['openai', modelId],
			['gemini', modelId],
		]);
	}
}

async function testMissingConfigurationIsDeferredPerAttempt() {
	const cases = [
		{
			name: 'OpenAI model takes precedence over key',
			env: {CODEX_MODEL: 'codex-model', OPENAI_API_KEY: '', OPENAI_MODEL: '   ', GEMINI_API_KEY: 'gemini-key', GEMINI_MODEL: 'gemini-model'},
			providerName: 'openai',
			expectedModel: '',
			expectedCode: 'OPENAI_MODEL_MISSING',
		},
		{
			name: 'OpenAI key is checked after model',
			env: {OPENAI_API_KEY: '   ', OPENAI_MODEL: 'openai-model', GEMINI_API_KEY: 'gemini-key', GEMINI_MODEL: 'gemini-model'},
			providerName: 'openai',
			expectedModel: 'openai-model',
			expectedCode: 'OPENAI_API_KEY_MISSING',
		},
		{
			name: 'Gemini key takes precedence over model',
			env: {OPENAI_API_KEY: 'openai-key', OPENAI_MODEL: 'openai-model', GEMINI_API_KEY: '', GEMINI_MODEL: '   '},
			providerName: 'gemini',
			expectedModel: '',
			expectedCode: 'GEMINI_API_KEY_MISSING',
		},
		{
			name: 'Gemini model is checked after key',
			env: {OPENAI_API_KEY: 'openai-key', OPENAI_MODEL: 'openai-model', GEMINI_API_KEY: 'gemini-key', GEMINI_MODEL: undefined},
			providerName: 'gemini',
			expectedModel: '',
			expectedCode: 'GEMINI_MODEL_MISSING',
		},
	];

	for (const testCase of cases) {
		const calls = [];
		const chain = await createProviderChain(settings(), dependencies(testCase.env, {
			createOpenAi: () => provider('later openai usable'),
			createCodex: () => ({summarize: async () => {
				calls.push('codex');
				return 'codex usable';
			}}),
			createGemini: () => provider('later gemini usable'),
		}));

		assert.equal(chain.length, 3, testCase.name);
		assert.equal(attemptNamed(chain, testCase.providerName).model, testCase.expectedModel, testCase.name);
		assert.equal(
			await rejectionCode(() => attemptNamed(chain, testCase.providerName).provider.summarize(params)),
			testCase.expectedCode,
			testCase.name
		);
		assert.equal(await attemptNamed(chain, 'codex').provider.summarize(params), 'codex usable', testCase.name);
		assert.deepEqual(calls, ['codex'], testCase.name);
	}
}

async function testValidFactoriesReceiveTrimmedConfiguration() {
	const received = [];
	await createProviderChain(settings(), dependencies({
		OPENAI_API_KEY: ' openai-key ',
		OPENAI_MODEL: ' openai-model ',
		CODEX_MODEL: ' codex-model ',
		GEMINI_API_KEY: ' gemini-key ',
		GEMINI_MODEL: ' gemini-model ',
	}, {
		createOpenAi: (apiKey, model) => {
			received.push(['openai', apiKey, model]);
			return provider();
		},
		createCodex: (model) => {
			received.push(['codex', model]);
			return provider();
		},
		createGemini: (apiKey, model) => {
			received.push(['gemini', apiKey, model]);
			return provider();
		},
	}));

	assert.deepEqual(received, [
		['codex', 'codex-model'],
		['openai', 'openai-key', 'openai-model'],
		['gemini', 'gemini-key', 'gemini-model'],
	]);
}

async function testCodexAuthIsLazyAtConstruction() {
	let authReads = 0;
	const chain = await createProviderChain(settings(), dependencies({
		OPENAI_API_KEY: 'openai-key',
		OPENAI_MODEL: 'openai-model',
		CODEX_MODEL: 'codex-model',
		GEMINI_API_KEY: 'gemini-key',
		GEMINI_MODEL: 'gemini-model',
	}, {
		createCodex: () => ({summarize: async () => {
			authReads += 1;
			return 'codex summary';
		}}),
	}));

	assert.equal(chain.length, 3);
	assert.equal(authReads, 0);
	assert.equal(await attemptNamed(chain, 'codex').provider.summarize(params), 'codex summary');
	assert.equal(authReads, 1);
}

async function testEnvPathAndReadFailuresRemainFactoryFailures() {
	let readCalls = 0;
	await assert.rejects(
		() => createProviderChain(settings('   '), dependencies({})),
		(error) => error instanceof Error && error.message === 'ENV_PATH_MISSING'
	);
	await assert.rejects(
		() => createProviderChain(settings(), {
			...dependencies({}),
			readEnv: async () => {
				readCalls += 1;
				throw new Error('ENV_READ_FAILED SafeError unavailable');
			},
		}),
		(error) => error instanceof Error && error.message === 'ENV_READ_FAILED SafeError unavailable'
	);
	assert.equal(readCalls, 1);
}

async function testDefaultCodexProviderRefreshesThroughTheConfiguredCli() {
	const claims = {exp: Math.floor(Date.now() / 1000) - 60};
	await withCli(fakeCli(REPLY_OK), async ({root, cliPath, calls}) => {
		const previousHome = process.env.HOME;
		process.env.HOME = root;
		try {
			const chain = await createProviderChain(settings(), {
				readEnv: async () => fullEnv(),
				codexCliPath: cliPath,
			});
			const code = await rejectionCode(() => attemptNamed(chain, 'codex').provider.summarize({
				systemPrompt: 'system',
				userContent: 'paper',
			}));
			assert.equal(code, 'TOKEN_EXPIRED');
		} finally {
			process.env.HOME = previousHome;
		}
		assert.equal((await calls()).at(-1).method, 'account/read');
	}, {claims});
}

async function testManifestDeclaresDesktopOnly() {
	const manifest = jiti('../manifest.json');
	assert.equal(manifest.isDesktopOnly, true);
}

await testExportExists();
await testEnvFileExposesProviderSelector();
await testOpenAiSelectorTriesCodexThenApiKeyThenGemini();
await testOpenAiSelectorStopsAtTheFirstSuccess();
await testGeminiSelectorTriesOnlyGemini();
await testUnsupportedSelectorIsRejectedWithoutEchoingTheValue();
await testCodexModelPrefersCodexModelThenOpenAiModel();
await testMissingCodexAndOpenAiModelsFailOnlyTheirOwnAttempts();
await testFactoryExceptionsAreIsolatedWithoutRawValues();
await testFactoryFailureFallsBackToTheNextProvider();
await testInvalidConfiguredModelsAreSafeDeferredFailures();
await testEnvFileTabAndControlModelsAreSanitized();
await testValidModelIdBoundaryAndCommonCharacters();
await testMissingConfigurationIsDeferredPerAttempt();
await testValidFactoriesReceiveTrimmedConfiguration();
await testCodexAuthIsLazyAtConstruction();
await testEnvPathAndReadFailuresRemainFactoryFailures();
await testDefaultCodexProviderRefreshesThroughTheConfiguredCli();
await testManifestDeclaresDesktopOnly();

console.log('llm_provider_chain tests passed');
