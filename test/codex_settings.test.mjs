import assert from 'node:assert/strict';
import process from 'node:process';
import jitiFactory from 'jiti';

const jiti = jitiFactory(import.meta.url);

// The npm "obsidian" package has no runtime. Record what the settings tab renders.
let rendered = [];
class FakeControl {
	disabled = false;
	text = '';
	value = '';
	placeholder = '';
	setButtonText(text) { this.text = text; return this; }
	setDisabled(disabled) { this.disabled = disabled; return this; }
	setPlaceholder(placeholder) { this.placeholder = placeholder; return this; }
	setValue(value) { this.value = value; return this; }
	onClick(callback) { this.click = callback; return this; }
	onChange(callback) { this.change = callback; return this; }
}
class FakeSetting {
	name = '';
	desc = '';
	constructor() { rendered.push(this); }
	setName(name) { this.name = name; return this; }
	setDesc(desc) { this.desc = desc; return this; }
	addText(build) { this.input = new FakeControl(); build(this.input); return this; }
	addToggle(build) { this.toggle = new FakeControl(); build(this.toggle); return this; }
	addButton(build) { this.button = new FakeControl(); build(this.button); return this; }
}
const obsidianRuntime = jiti('obsidian');
obsidianRuntime.Setting = FakeSetting;
obsidianRuntime.PluginSettingTab = class {
	constructor(app) {
		this.app = app;
		this.containerEl = {empty: () => { rendered = []; }};
	}
};
obsidianRuntime.Notice = class {};
const {loadCodexCliPath, renderCodexSettings} = jiti('../src/codex_settings.ts');
const {DEFAULT_SETTINGS, SampleSettingTab} = jiti('../src/settings.ts');

const NOW = Date.UTC(2030, 0, 10, 12, 0, 0);
const HOUR = 3_600_000;

function fakeApp(initial = {}) {
	const deviceStorage = new Map(Object.entries(initial));
	return {
		deviceStorage,
		loadLocalStorage: (key) => deviceStorage.get(key) ?? null,
		saveLocalStorage: (key, value) => {
			if (value === null) deviceStorage.delete(key);
			else deviceStorage.set(key, value);
		},
	};
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const settingNamed = (name) => {
	const found = rendered.find((setting) => setting.name === name);
	assert.ok(found, `missing setting: ${name}`);
	return found;
};

function render(app, dependencies = {}) {
	rendered = [];
	const notices = [];
	renderCodexSettings({}, app, {
		readStatus: async () => ({state: 'valid', expiresAtMs: NOW + 5 * HOUR}),
		refresh: async () => assert.fail('refresh must not run'),
		notice: (message) => notices.push(message),
		now: () => NOW,
		...dependencies,
	});
	return notices;
}

async function testCliPathStaysOnTheDeviceAndOutOfPluginData() {
	const app = fakeApp();
	const saved = [];
	const plugin = {settings: {...DEFAULT_SETTINGS}, saveSettings: async () => saved.push(JSON.stringify(plugin.settings))};
	new SampleSettingTab(app, plugin).display();

	await settingNamed('Codex CLI path').input.change('  /path/to/codex  ');

	assert.equal(loadCodexCliPath(app), '/path/to/codex');
	assert.deepEqual([...app.deviceStorage.values()], ['/path/to/codex']);
	assert.deepEqual(saved, [], 'the vault data file must not be written');
	assert.deepEqual(plugin.settings, DEFAULT_SETTINGS);
}

async function testClearedCliPathIsRemovedAndSavedPathIsShownAgain() {
	const app = fakeApp();
	render(app);
	await settingNamed('Codex CLI path').input.change('/path/to/codex');
	render(app);
	assert.equal(settingNamed('Codex CLI path').input.value, '/path/to/codex');

	await settingNamed('Codex CLI path').input.change('   ');

	assert.equal(app.deviceStorage.size, 0);
	assert.equal(loadCodexCliPath(app), '');
}

async function testStatusIsShownWithItsLimitWithoutStartingARefresh() {
	render(fakeApp());
	await settle();

	const {desc} = settingNamed('Login token');
	assert.match(desc, /^Within expiry\. Expires 2030-01-1\d \d\d:\d\d \(5 hours left\)\./);
	assert.match(desc, /ChatGPT token/);
	assert.match(desc, /does not guarantee that a summary will succeed/);
}

async function testRefreshButtonUsesTheSavedPathAndShowsTheNewExpiry() {
	let finish;
	const received = [];
	let status = {state: 'expired', expiresAtMs: NOW - 2 * HOUR};
	const app = fakeApp();
	const notices = render(app, {
		readStatus: async () => status,
		refresh: (options) => {
			received.push(options);
			return new Promise((resolve) => { finish = resolve; });
		},
	});
	await settle();
	const setting = settingNamed('Login token');
	assert.match(setting.desc, /^Expired\./);
	await settingNamed('Codex CLI path').input.change('/path/to/codex');

	const click = setting.button.click();
	assert.equal(setting.button.disabled, true, 'the button must be disabled while refreshing');
	status = {state: 'valid', expiresAtMs: NOW + 240 * HOUR};
	finish({ok: true, expiresAtMs: status.expiresAtMs});
	await click;

	assert.deepEqual(received, [{configuredCliPath: '/path/to/codex'}]);
	assert.equal(setting.button.disabled, false);
	assert.deepEqual(notices, ['Token refreshed.']);
	assert.match(setting.desc, /^Token refreshed\. Within expiry\. .*\(10 days left\)/);
}

async function testFailedRefreshIsShownNextToTheUnchangedExpiry() {
	const notices = render(fakeApp(), {refresh: async () => ({ok: false, reason: 'TIMEOUT'})});
	await settle();
	const setting = settingNamed('Login token');

	await setting.button.click();

	assert.equal(notices.length, 1);
	assert.match(notices[0], /^Token was not refreshed: .*`codex login`/);
	assert.match(setting.desc, /^Token was not refreshed: .* Within expiry\./);
	assert.equal(setting.button.disabled, false);
}

const tests = [
	['the CLI path stays on the device and out of plugin data', testCliPathStaysOnTheDeviceAndOutOfPluginData],
	['a cleared CLI path is removed and a saved one is shown again', testClearedCliPathIsRemovedAndSavedPathIsShownAgain],
	['status is shown with its limit without starting a refresh', testStatusIsShownWithItsLimitWithoutStartingARefresh],
	['the refresh button uses the saved path and shows the new expiry', testRefreshButtonUsesTheSavedPathAndShowsTheNewExpiry],
	['a failed refresh is shown next to the unchanged expiry', testFailedRefreshIsShownNextToTheUnchangedExpiry],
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
else console.log('codex_settings tests passed');
