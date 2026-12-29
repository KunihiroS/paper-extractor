# paper_extractor

paper_extractor is an Obsidian plugin that helps you create a paper note from an arXiv URL and then:

- Renames the note based on the paper title (from `citation_title`).
- Downloads arXiv HTML/PDF and saves them next to the note.
- Generates a summary and appends/replaces it in the note.

The plugin is designed to be used from the **Command Palette**.

## How it works

1. Run the command **Create paper note from arXiv URL**.
2. Enter an arXiv URL (e.g. `https://arxiv.org/abs/2601.05175`).
3. The plugin creates a new note in the Vault root from a user-defined template.
4. The note is renamed to the extracted paper title.
5. HTML/PDF are downloaded into a sibling folder.
6. A summary is generated and written into the note.

## Settings

Open **Settings → Community plugins → paper_extractor**.

Obsidian 1.8.7 or later is required.

### Required

- **Log directory (Vault path)** (`logDir`)
  - Example: `paper_extractor/logs`
- **Template path (Vault path)** (`templatePath`)
  - Example: `templates/paper_extractor.md`
  - The template must contain `{{url}}`.
- **System prompt path (Vault path)** (`systemPromptPath`)
  - Required for `summary_generator`.
  - Example: `.obsidian/paper_extractor/system_prompt_summary.md`
- **.env path (absolute path)** (`envPath`)
  - Required for `summary_generator`.
  - Example: `/home/you/.config/paper_extractor/.env`
- **Summary enabled** (`summaryEnabled`)
  - Default: `true`
  - If disabled, `summary_generator` is skipped.

`.env` file example:

```dotenv
########################################
# Provider selection: "openai" (default) or "gemini"
########################################
LLM_PROVIDER="openai"

########################################
# OpenAI API key
########################################
OPENAI_API_KEY="YOUR_OPENAI_API_KEY"
OPENAI_MODEL="gpt-5.2"

########################################
# ChatGPT token (optional model override)
########################################
# Uses OPENAI_MODEL when omitted or empty
CODEX_MODEL=""

########################################
# Gemini API key
########################################
GEMINI_API_KEY="YOUR_GEMINI_API_KEY"
GEMINI_MODEL="gemini-3-flash-preview"
```

Summary generation behavior:

- `LLM_PROVIDER` selects which providers are attempted, and in which order:

  | `LLM_PROVIDER` | Providers |
  |---|---|
  | `openai`, empty, or missing | ChatGPT token → OpenAI API key → Gemini API key |
  | `gemini` | Gemini API key only |
  | anything else | None. The run stops with a message, and the value is not shown. |

- The ChatGPT token uses the model in `CODEX_MODEL`. When that is empty or missing, it uses `OPENAI_MODEL`. When both are missing, the ChatGPT token is skipped.
- When the ChatGPT token was attempted but the summary came from the OpenAI API key or Gemini, a notice names the provider and the model. If the cause was an expired token that could not be refreshed, the notice says so. It stays on the screen until you dismiss it.
- Missing configuration or a provider failure falls through to the next provider. The configured timeout applies separately to each provider attempt; its default is 180 seconds and it must be a positive, supported value.
- If every provider fails, the run fails and the existing summary block is not written or replaced.
- If `summaryEnabled` is disabled in Settings, summary generation is skipped without reading provider configuration or writing a summary.

### ChatGPT token (Codex OAuth)

The plugin can use the ChatGPT login of [Codex CLI](https://github.com/openai/codex). Install Codex CLI and run `codex login` once in a terminal.

This is desktop-only and uses the Linux/POSIX Codex authentication path `~/.codex/auth.json`. The plugin reads this file in read-only mode on every Codex request. Authentication requires `auth_mode` to be `chatgpt`, plus an access token and account ID.

#### Expiry and refresh

- **Login token** in Settings shows whether the token is within its expiry, when it expires (in local time), and how much time is left. It only reads the local file and does not use the network. A token within its expiry does not guarantee that a summary will succeed.
- **Refresh token** asks Codex CLI to refresh the login. The result counts as a success only when the expiry in the login file has moved forward. If it fails, the reason is shown; if it keeps failing, run `codex login` again.
- Right before a summary, a token that has expired or has five minutes or less left is refreshed once in the same way. If that fails, a token that is still within its expiry is sent anyway, and an expired one is not sent: the next provider is attempted instead.
- A refresh is limited to 30 seconds. After that, the Codex CLI process is stopped.

The plugin never writes the auth file and never uses the refresh token itself. Only Codex CLI does. After an HTTP 401 response, the plugin reloads the file and retries once only when the account ID is unchanged. An account switch or another authentication failure ends this attempt and falls through to the next provider.

#### Codex CLI path

Codex CLI is needed only for refreshing. Obsidian started from a desktop launcher often has a shorter `PATH` than a terminal, so the plugin also searches common install locations (Homebrew, npm, pnpm, nvm, Volta, Bun, asdf, mise, and fnm).

If Codex CLI is not found, set **Codex CLI path** to its absolute path, for example `/path/to/codex`. The path is saved on the device, not in the vault, so a synced vault can use a different path on each device. A path that does not work is reported and not replaced by another installation.

Before reading credentials, the plugin verifies POSIX ownership and permissions, rejects symbolic links, and enforces an auth-file size limit. Codex OAuth is therefore unavailable on mobile and unsupported non-POSIX environments.

Codex responses are bounded before SSE parsing to 4 Mi characters. The parser also limits one event's data to 256 Ki characters, one response to 10,000 events, and cumulative summary output to 512 Ki characters. These limits bound parser work and accepted output; they are not a streaming transport bound because Obsidian's request API buffers the response first.

## Template format

Your template file is a regular Markdown file stored inside the Vault. The plugin replaces these placeholders:

- `{{url}}` (required)
- `{{date}}` (optional, replaced as `YYYY-MM-DD`)
- `{{time}}` (optional, replaced as `HH:mm`)

Template example:

```text
###### Created:
{{date}} {{time}}
###### Tags:
#paper
###### url_01:
{{url}}
###### memo:

---
```

The summary is written as a dedicated block delimited by markers and is **replaced on re-runs** (idempotent behavior). It is appended to the end of the note if no previous block exists.

### Note

- A new note is created in the **Vault root**.
- Temporary name: `untitled_<timestamp>.md` (collision-safe)
- Then renamed based on `citation_title`.

### Attachments (HTML/PDF)

If the note path is:

- `path/to/<noteBaseName>.md`

Then downloaded files are saved to:

- Folder: `path/to/<noteBaseName>/`
- Files:
  - `<arxivId>.html`
  - `<arxivId>.pdf`

Behavior when the folder already exists:

- If the folder exists: the plugin continues and overwrites only the fetched files (`<arxivId>.html` / `<arxivId>.pdf`).
- If the path exists but is not a folder: the run aborts.

### Logs

- Logs are appended daily into `logDir`.
- File name: `paper_extractor_YYYYMMDD.log`
- Logs include provider-attempt transitions and the final selected provider/model.
- Sensitive values, API keys, access tokens, account IDs, and auth-file contents are not logged; additional redaction is applied before writing logs.

## Troubleshooting

- **"logDir is required"**
  - Set **Log directory (Vault path)**.
- **"templatePath is required" / "Template missing {{url}} placeholder"**
  - Set **Template path (Vault path)** and ensure your template contains `{{url}}`.
- **"Failed to read template"**
  - Verify the template path exists and is Vault-relative (not absolute).
- **Summary generation fails**
  - Verify `systemPromptPath` (Vault path) exists.
  - Verify `envPath` (absolute path) exists.
  - Verify `summaryEnabled` and the OpenAI/Gemini key and model pairs in `.env`.
  - Verify that `LLM_PROVIDER` is `openai`, `gemini`, or empty.
  - For the ChatGPT token, check **Login token** in Settings, and verify that `~/.codex/auth.json` has the current user as owner, restrictive POSIX permissions, a supported size, and is not a symbolic link.
  - Inspect the safe provider-attempt transitions in the log to see which attempts failed.
  - See "Summary generation behavior" above.
- **"Token was not refreshed"**
  - If Codex CLI was not found, set **Codex CLI path**.
  - Otherwise, run `codex login` in a terminal.
- **"Already running"**
  - The plugin prevents concurrent runs. Wait for the current run to finish.

## Security & privacy

- API keys must not be stored inside the Vault.
- The plugin reads LLM credentials from an external `.env` file.
- Codex credentials remain in the external read-only `~/.codex/auth.json`; the plugin never writes them. It starts Codex CLI, without a shell, only to refresh the login, and does not log or display its output.
- Keep `.env` and `~/.codex/auth.json` owned by the current user with restrictive filesystem permissions. Do not use a symbolic link for the Codex auth file.
- Logs enforce redaction and contain provider/model metadata and fixed failure reasons, not credentials or raw provider errors.

## Development

### Install

```bash
pnpm install
```

### Watch build

```bash
pnpm run dev
```

### Production build

```bash
pnpm run build
```

### Lint

```bash
pnpm run lint
```

`eslint-suppressions.json` is a temporary, count-based baseline for pre-existing lint errors discovered during the LLM fallback work. It fails when a file/rule count rises above the baseline, but it cannot detect a same-count replacement within that file/rule. Removing the baseline is separate work; feature work must not regenerate or expand it and should lint changed files directly.

### Manual install (local)

Copy these files into your Vault:

- `main.js`
- `manifest.json`
- `styles.css` (if present)

Target folder:

`<Vault>/.obsidian/plugins/paper_extractor/`

Reload Obsidian and enable the plugin.

## Releasing

- Update `manifest.json` version.
- Update `versions.json` (plugin version → minimum Obsidian version).
- Create a GitHub release and attach `main.js`, `manifest.json`, and `styles.css`.

## Future development

- **External API / programmatic invocation**
  - Expose a stable API surface so other plugins (and optionally the Console/Templater) can run the same workflow programmatically.
  - Example direction:
    - `app.plugins.getPlugin("paper_extractor")` and a public method like `createPaperNoteFromUrl(url)`.
    - Optional `window` exposure behind an opt-in setting.
