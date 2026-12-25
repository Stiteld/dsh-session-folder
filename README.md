# dsh-session-folder

One output folder per [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) session, named after the session title, so files from different sessions never mix.

English | [中文](README.zh.md)

## What it does

- Directs every newly created file of a session (documents, spreadsheets, slides, images, code, archives, and other artifacts) into one folder named after the session title, e.g. `鹈鹕骑车HTML页面/pelican-bicycle.html`.
- **Lazy creation**: nothing is created on disk until the session actually writes its first file — the file tools create the directory automatically. Sessions that never produce files leave no empty folder behind.
- **Title-following names**: DSH derives the session title from the first user message (a deterministic fallback first, then an optional LLM title). The planned folder name follows the latest title at safe boundaries (while the agent is idle, or before the next model step). An existing folder is renamed together with its files; a folder that does not exist yet simply takes the new name. Until a title exists, the planned name is `session-<id>`.
- Subagents share the root session's folder by default; side conversations and rewind branches create nothing.
- On resume, clear, compaction, or plugin reload, the plugin adopts the session's existing folder and aligns its name with the current title.
- Folder names are sanitized for Windows/macOS/Linux (illegal characters replaced, length capped at 80 characters); collisions with another session's folder get a session-id suffix.

## Install

```sh
dsh plugin add dsh-session-folder
```

Or install from source: clone this repository and add its directory through **Plugins → Add plugin** in the DSH GUI.

Requires DSH `^0.3.0-rc.4`. Host-only bundle: no client UI, no build step, no install scripts.

## Configuration

Edit the `session-folder` row in the profile patch (Plugins page or `cordis.patch.yml`):

| Key | Default | Meaning |
|---|---|---|
| `parentDir` | `''` | Optional subdirectory of the workspace that holds all session folders, e.g. `sessions`. Empty means the workspace root. |
| `applyToSubagents` | `false` | Give subagent sessions their own folders instead of sharing the root session's folder. |

## How it works

The plugin listens to `agent/created`, `session/title` events, `agent/pre-step`, and `agent/status`, keeps a per-session derived state (workspace root, planned folder name, pending title), and contributes one system-prompt section that tells the model where new files belong. Renames happen only at safe boundaries, never inside a running step. File placement is model guidance, not a filesystem redirect: an explicit user request for another location still wins.

## Limitations

- Sessions whose tools run on a remote execution host are skipped (local filesystem only).
- References to an old folder name in earlier messages become stale after a rename; the model follows the current name from the prompt section.
- A background process still writing to an old path during a rename may recreate the old folder.

## License

MIT