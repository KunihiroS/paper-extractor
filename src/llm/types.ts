export type SummarizeParams = {
	systemPrompt: string;
	userContent: string;
	readonly signal?: AbortSignal;
};

export interface LlmProvider {
	summarize(params: SummarizeParams): Promise<string>;
}

/** Thrown by a provider that sent nothing because its login token had expired and could not be refreshed. */
export class TokenExpiredError extends Error {
	constructor() {
		super('TOKEN_EXPIRED');
		this.name = 'TokenExpiredError';
	}
}
