---
name: modalplane-cli
description: Use the bundled ModalPlane CLI when the user wants to run multimodal tasks (text generation, PDF/Office/image document parsing via MinerU, image understanding/generation, audio transcription/synthesis, video frame analysis/generation), upload local media files cleanly via streaming HTTP, or manage ModalPlane assets and tasks.
author: ToolPlane
---

# ModalPlane CLI Skill

Use this skill for unified multimodal tasks through ModalPlane. The skill bundles
a zero-dependency Node.js 22+ CLI at `scripts/modalplane.mjs` relative to this
skill directory—no external package manager (`npm`, `uv`, `pip`) or internet
package install is required.

Let `<CLI>` be `node <skill-dir>/scripts/modalplane.mjs` (resolve `<skill-dir>`
to the directory containing this `SKILL.md`).

## Authentication

Never print, echo, ask for, or hard-code API keys or tokens in commands,
logs, files, or responses.

The runtime environment must provide:

```txt
MODALPLANE_BASE_URL
MODALPLANE_API_KEY
```

The CLI preserves path prefixes on `MODALPLANE_BASE_URL` (for example when
ToolPlane injects an HTTP proxy URL). If either variable is missing, explain
clearly that the ModalPlane plugin environment variables are not configured.

## Availability Check

Before running tasks, verify Node.js >= 22 and the bundled CLI exist:

```bash
node --version
<CLI> --help
```

## Discover Live Deployments First

Never guess deployment IDs or model names—ModalPlane deployments are
dynamically configured per server. Inspect enabled deployments before running a
task:

```bash
<CLI> models --json
```

Filter by capability when helpful (e.g., `document.parse`, `text.generate`,
`image.describe`, `image.generate`, `audio.transcribe`, `audio.synthesize`,
`video.describe`, `video.generate`):

```bash
<CLI> models --operation document.parse --json
```

Each deployment entry includes `inputs` (named `slot`, `type: "text" | "asset"`,
`mimeTypes`, `maxBytes`, `maxItems`) and `parameterSchema`.

## Recommended Workflow

1. **Resolve local paths and verify limits**: confirm local files exist and fit
   the selected deployment's slot `mimeTypes` and `maxBytes`.
2. **Dry-run first when slots, deployment choice, or parameters are uncertain**:

   ```bash
   <CLI> run document.parse \
     --file document=path/to/report.pdf \
     --param formulaEnable=true \
     --dry-run \
     --json
   ```

3. **Run synchronously and save outputs for small/medium tasks**:

   ```bash
   <CLI> run document.parse \
     --deployment <deploymentId> \
     --file document=path/to/report.pdf \
     --save-dir path/to/output \
     --json
   ```

   `run` automatically streams local files via `POST /api/v1/uploads` -> HTTP
   `PUT` (never base64), creates the task with a unique `Idempotency-Key`,
   polls until terminal state, downloads all outputs into `--save-dir`, and writes
   `summary.json`.

4. **Run asynchronously for large media, long videos, or slow jobs**:

   ```bash
   <CLI> run video.describe \
     --file video=path/to/clip.mp4 \
     --prompt "Summarize key scenes and spoken content" \
     --no-wait \
     --json
   ```

   Then poll until terminal status:

   ```bash
   <CLI> status <taskId> --events --json
   # or block with bounded wait:
   <CLI> status <taskId> --wait --timeout 180 --json
   ```

5. **Read text outputs in bounded chunks** (never dump huge documents in full):

   ```bash
   <CLI> read <assetId> --offset 0 --max-length 12000 --json
   ```

   Page further with `--offset 12000 --max-length 12000` while `truncated` is
   `true`.

6. **Download binary outputs** (`image`, `audio`, `video`, `pdf`, etc.):

   ```bash
   <CLI> download <assetId> --dir path/to/downloads --json
   ```

## Other Useful Commands

- Account & quota usage: `<CLI> me --json`
- Standalone streaming upload (returns reusable `asset.id`): `<CLI> upload path/to/file --json`
- Reuse an existing asset in `run`: `<CLI> run image.describe --asset image=<assetId> --prompt "..." --json`
- List assets / tasks: `<CLI> assets --kind document --limit 20 --json`, `<CLI> tasks --status succeeded --json`
- Cancel / delete: `<CLI> cancel <taskId> --json`, `<CLI> delete-task <taskId> --json`, `<CLI> delete-asset <assetId> --json`

## Multiple Deployments for One Operation

If more than one enabled deployment serves the same `operation`, `run` fails
with `AMBIGUOUS_DEPLOYMENT` and lists the candidate IDs. Pass
`--deployment <id>` explicitly after inspecting `models --json`.

## Parameter Tips

- `--prompt <text>` fills the deployment's `text` input slot automatically.
- `--text slot=value`, `--file slot=path`, `--asset slot=uuid`, and
  `--param key=value` may each be repeated.
- For nested/complex parameters, pass `--params-json '{"key":"value"}'`.
- Remember `--save-dir <dir>` whenever the user asks for saved Markdown, JSON,
  generated images, synthesized WAV/MP3 audio, or video outputs.

## Error Handling & Reporting

- Always parse JSON from stdout when `--json` is passed. Errors print a
  structured JSON object on stderr (`{ "error": { "code", "message" } }`) and
  exit non-zero.
- Report `DEPLOYMENT_NOT_FOUND`, `UPLOAD_TOO_LARGE`, `ASSET_QUOTA_EXCEEDED`,
  `ACTIVE_TASK_LIMIT`, `PROVIDER_TASK_FAILED`, or `TASK_WAIT_TIMEOUT` plainly and
  never retry an ambiguous failure automatically if a paid provider request may
  have already started (pass the same `--idempotency-key` if safely retrying
  task creation).
- Present the useful result or saved output file paths first, mentioning `task.id`
  or `asset.id` when helpful for follow-up actions.
