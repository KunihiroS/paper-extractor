import {Notice, Setting, type App} from 'obsidian';
import {describeRefreshResult, refreshCodexToken, type RefreshOptions, type RefreshResult} from './llm/codex/token_refresh';
import {describeTokenStatus, readTokenStatus, type TokenStatus} from './llm/codex/token_status';

export type CodexSettingsDependencies = {
	readStatus?: () => Promise<TokenStatus>;
	refresh?: (options: RefreshOptions) => Promise<RefreshResult>;
	notice?: (message: string, duration?: number) => void;
	now?: () => number;
};

// The location of Codex CLI differs between devices, so it is kept in the local storage of
// this device. The plugin data file is part of the vault and may be synced to other devices.
const CLI_PATH_KEY = 'paper_extractor:codex-cli-path';
const NOTICE_DURATION_MS = 10_000;
const STATUS_LIMIT = 'This is the ChatGPT token that Codex CLI saved on this device, read without using the network.'
	+ ' A token within its expiry does not guarantee that a summary will succeed.';

export function loadCodexCliPath(app: App): string {
	const value: unknown = app.loadLocalStorage(CLI_PATH_KEY);
	return typeof value === 'string' ? value : '';
}

export function saveCodexCliPath(app: App, value: string): void {
	const trimmed = value.trim();
	app.saveLocalStorage(CLI_PATH_KEY, trimmed.length > 0 ? trimmed : null);
}

export function renderCodexSettings(
	containerEl: HTMLElement,
	app: App,
	dependencies: CodexSettingsDependencies = {}
): void {
	const readStatus = dependencies.readStatus ?? readTokenStatus;
	const refresh = dependencies.refresh ?? refreshCodexToken;
	const notice = dependencies.notice ?? ((message: string, duration?: number): void => {
		new Notice(message, duration);
	});
	const now = dependencies.now ?? Date.now;

	const tokenSetting = new Setting(containerEl).setName('Login token');
	const showStatus = async (prefix = ''): Promise<void> => {
		const status = await readStatus();
		tokenSetting.setDesc(`${prefix}${describeTokenStatus(status, now())} ${STATUS_LIMIT}`);
	};
	tokenSetting
		.setDesc('Reading the token expiry.')
		.addButton((button) => button
			.setButtonText('Refresh token')
			.onClick(async () => {
				button.setDisabled(true).setButtonText('Refreshing');
				try {
					const result = await refresh({configuredCliPath: loadCodexCliPath(app)});
					const message = describeRefreshResult(result);
					notice(message, NOTICE_DURATION_MS);
					await showStatus(`${message} `);
				} finally {
					button.setDisabled(false).setButtonText('Refresh token');
				}
			}));
	void showStatus();

	new Setting(containerEl)
		.setName('Codex CLI path')
		.setDesc('Used only to refresh the token. Saved on this device, not in the vault.'
			+ ' Leave empty to search PATH and common install locations. Example: /path/to/codex')
		.addText((text) => text
			.setPlaceholder('/path/to/codex')
			.setValue(loadCodexCliPath(app))
			.onChange((value) => saveCodexCliPath(app, value)));
}
