# Overleaf Community Edition MCP Server

A local stdio Model Context Protocol (MCP) server for **self-hosted Overleaf Community Edition** (for example via Podman/Docker Compose at `http://localhost:12980`). It connects directly over Overleaf's HTTP web routes and Socket.IO v0.9 real-time OT protocol—requiring **no Git Bridge** and **no changes** to your Overleaf containers.

## Features

- **Project & file discovery:** `list_projects`, `list_files`, `status_summary`
- **Project creation:** `create_project`, `import_project_zip`
- **Reading & LaTeX structure:** `read_file`, `get_sections`, `get_section_content` (brace-balanced heading parser, UTF-8/Thai safe)
- **Live OT editing & file management:** `write_file`, `write_section` (with stale-read conflict protection), `create_file`, `upload_file`
- **Remote compile and PDF download:** `compile_project` (status, concise LaTeX errors/warnings, and log excerpt), `download_pdf`
- **Compiler and main document:** `set_project_settings`, plus compiler in `status_summary`
- **Project management:** `rename_entity`, `delete_entity`, `rename_project`, `trash_project`, `delete_project`

## Available Tools

| Tool | Purpose |
|---|---|
| `list_projects` | List accessible projects |
| `create_project` | Create a blank project |
| `import_project_zip` | Import a local ZIP project |
| `list_files` | List project files |
| `status_summary` | Show main file, compiler, sections, and file count |
| `read_file` | Read a UTF-8 project document |
| `get_sections` | Parse LaTeX section headings |
| `get_section_content` | Read one LaTeX section |
| `write_file` | Replace a UTF-8 document |
| `write_section` | Replace one LaTeX section |
| `create_file` | Create a text document |
| `upload_file` | Upload an image, document, font, or other allowed asset |
| `compile_project` | Compile and report status, errors, warnings, and log excerpt |
| `download_pdf` | Compile and save the generated PDF |
| `set_project_settings` | Set compiler and main document |
| `rename_entity` | Rename a document, file, or folder |
| `delete_entity` | Delete a document, file, or folder with confirmation |
| `rename_project` | Rename a project by exact ID |
| `trash_project` | Move a project to trash with confirmation |
| `delete_project` | Permanently delete a project with confirmation |

## Build

```bash
npm install
npm run build
```

## Configuration

| Variable | Required | Default | Description |
|---|---|---|---|
| `OVERLEAF_URL` | No | `http://localhost:12980` | Base URL of your Overleaf CE instance |
| `OVERLEAF_EMAIL` | Yes | — | Login email for your Overleaf CE account |
| `OVERLEAF_PASSWORD` | Yes* | — | Login password (*or use `OVERLEAF_PASSWORD_FILE`) |
| `OVERLEAF_PASSWORD_FILE` | Yes* | — | Path to a file containing your password (recommended) |
| `OVERLEAF_DEFAULT_PROJECT` | No | — | Default project ID or exact name when `project` is omitted |
| `OVERLEAF_IMPORT_DIR` | No | — | Optional strict source directory for ZIP imports and file uploads; without it, absolute paths use built-in security guards |

## Client Setup

### Antigravity (`agy`)

Add to your Antigravity MCP config (`~/.gemini/antigravity/mcp_config.json` or workspace MCP settings):

```json
{
  "mcpServers": {
    "overleaf-ce": {
      "command": "node",
      "args": ["/home/cusniwtt/Documents/overleaf-mcp/dist/index.js"],
      "env": {
        "OVERLEAF_URL": "http://localhost:12980",
        "OVERLEAF_EMAIL": "you@example.com",
        "OVERLEAF_PASSWORD_FILE": "/home/cusniwtt/.config/overleaf-mcp/password.txt"
      }
    }
  }
}
```

### OpenCode

Add to your OpenCode config (`~/.config/opencode/opencode.json` or project `opencode.json`):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "overleaf-ce": {
      "type": "local",
      "command": ["node", "/home/cusniwtt/Documents/overleaf-mcp/dist/index.js"],
      "environment": {
        "OVERLEAF_URL": "http://localhost:12980",
        "OVERLEAF_EMAIL": "you@example.com",
        "OVERLEAF_PASSWORD_FILE": "/home/cusniwtt/.config/overleaf-mcp/password.txt"
      }
    }
  }
}
```

*(You can replace `OVERLEAF_PASSWORD_FILE` with `OVERLEAF_PASSWORD` if you prefer inline env vars, and optionally add `OVERLEAF_DEFAULT_PROJECT`.)*

## Creating or Importing a Project

- `create_project` with `{"name":"My Paper"}` creates a new project with Overleaf's starter `main.tex`.
- `import_project_zip` with `{"zipPath":"my-paper.zip"}` creates a new project from the archive. Pass `name` to override the default project name (`my-paper`).

Both return `{"projectId":"..."}`. Pass that ID explicitly as `project` to follow-up tools such as `create_file`, `write_file`, and `compile_project`. Neither tool modifies the default project or compiles automatically.

`OVERLEAF_IMPORT_DIR` is optional. When set, ZIP and file source paths must resolve inside that directory; relative paths are based there. When unset, use absolute paths. The MCP resolves symlinks before validation and only reads nonempty regular files up to 50 MiB. ZIP imports require `.zip`. In direct-path mode (no import directory), file uploads allow `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.pdf`, `.svg`, `.eps`, `.ttf`, `.otf`, `.bib`, `.tex`, `.sty`, `.cls`, `.bst`, `.csv`, `.tsv`, `.txt`, or `.md`.

Without `OVERLEAF_IMPORT_DIR`, direct paths under `/etc`, `/proc`, `/sys`, `/dev`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config/overleaf-mcp`, any `.git` directory, and `OVERLEAF_PASSWORD_FILE` are blocked. Hidden filenames are blocked; benign hidden parent directories (such as `.gemini`) remain allowed. These guards apply to resolved paths, so symlinks cannot bypass them.

Use `upload_file` to add an individual local file to an existing project. Set `localPath` to a permitted source file and `filePath` to its project-relative destination (for example, `images/figure.png`); missing project folders are created. Existing project paths are not overwritten.

Use `download_pdf` to compile a project and save the generated PDF. `localPath` must be absolute and end in `.pdf`; existing files are preserved unless `overwrite: true` is set. The destination follows the same import-directory jail or sensitive-path guards used for direct uploads.

Use `set_project_settings` to persist a project compiler (`pdflatex`, `xelatex`, `lualatex`, or `latex`) and/or main `.tex` document. `status_summary` also reports the compiler when Overleaf exposes it in the project payload.

Use `rename_entity`, `delete_entity`, `rename_project`, `trash_project`, and `delete_project` for project-management operations. Entity and project actions use exact IDs; delete tools require `confirm: true`. Prefer `trash_project` over permanent `delete_project`. These tools must only be used when the user explicitly requests deletion or renaming.

## Section Editing & Safety Notes

- `get_section_content` returns the full section including its `\section{...}` heading line; `write_section` expects `newContent` to include that heading line.
- When multiple headings share a title (e.g., `\subsection{Evaluation}`), pass `sectionIndex` from `get_sections`.
- Before writing, the server checks Overleaf's live document version `v` against your last read. If the document was edited in the browser in between, the write is rejected unless `force: true` is passed.

## Development

```bash
npm test
npm run build
```
