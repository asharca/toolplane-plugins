#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "canceled"]);
const DEFAULT_READ_MAX_LENGTH = 12_000;
const DEFAULT_TIMEOUT_SECONDS = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class CliError extends Error {
  constructor(code, message, status = 1, details = undefined) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function redactSecret(text, apiKey) {
  if (!apiKey || typeof text !== "string") return text;
  return text.split(apiKey).join("[REDACTED]");
}

function normalizeBaseUrl(rawUrl) {
  if (!rawUrl || !rawUrl.trim()) {
    throw new CliError(
      "MISSING_CONFIGURATION",
      "Missing MODALPLANE_BASE_URL environment variable.",
      2,
    );
  }
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CliError(
      "INVALID_CONFIGURATION",
      "MODALPLANE_BASE_URL must be a valid HTTP(S) URL.",
      2,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new CliError(
      "INVALID_CONFIGURATION",
      "MODALPLANE_BASE_URL must start with http:// or https://.",
      2,
    );
  }
  return trimmed;
}

function readConfig(env = process.env) {
  const baseUrl = normalizeBaseUrl(env.MODALPLANE_BASE_URL);
  const apiKey = env.MODALPLANE_API_KEY?.trim() ?? "";
  if (!apiKey) {
    throw new CliError(
      "MISSING_CONFIGURATION",
      "Missing MODALPLANE_API_KEY environment variable.",
      2,
    );
  }
  return { baseUrl, apiKey };
}

/**
 * Joins baseUrl (which may include a proxy path prefix like `/p/modalplane`)
 * with an API path without ever dropping the path prefix.
 */
export function joinBaseUrl(baseUrl, apiPath) {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;
  return `${normalizedBase}${normalizedPath}`;
}

function splitKeyValue(raw, flagName) {
  const idx = raw.indexOf("=");
  if (idx <= 0) {
    throw new CliError("INVALID_ARGUMENT", `${flagName} expects key=value, received "${raw}".`, 2);
  }
  return [raw.slice(0, idx), raw.slice(idx + 1)];
}

function parseParamValue(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
  }
  if ((raw.startsWith("{") && raw.endsWith("}")) || (raw.startsWith("[") && raw.endsWith("]"))) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

function parseNonNegativeInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw))) {
    throw new CliError("INVALID_ARGUMENT", `${flagName} must be a non-negative integer.`, 2);
  }
  return Number(raw);
}

function parsePositiveInt(raw, flagName) {
  const num = parseNonNegativeInt(raw, flagName);
  if (num <= 0) {
    throw new CliError("INVALID_ARGUMENT", `${flagName} must be a positive integer.`, 2);
  }
  return num;
}

function assertUuid(value, label) {
  if (!value || !UUID_RE.test(value)) {
    throw new CliError("INVALID_ARGUMENT", `${label} must be a valid UUID.`, 2);
  }
}

const VALUE_FLAGS = new Set([
  "operation",
  "deployment",
  "text",
  "prompt",
  "file",
  "asset",
  "param",
  "params-json",
  "idempotency-key",
  "timeout",
  "save-dir",
  "filename",
  "offset",
  "max-length",
  "out",
  "dir",
  "kind",
  "q",
  "limit",
  "status",
]);

const ARRAY_FLAGS = new Set(["text", "file", "asset", "param"]);

const BOOLEAN_FLAGS = new Set(["json", "dry-run", "no-wait", "wait", "events", "help"]);

function parseArgv(argv) {
  const positionals = [];
  const flags = {
    text: [],
    file: [],
    asset: [],
    param: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const body = token.slice(2);
    const eqIdx = body.indexOf("=");
    const name = eqIdx >= 0 ? body.slice(0, eqIdx) : body;
    const inlineValue = eqIdx >= 0 ? body.slice(eqIdx + 1) : undefined;

    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        if (inlineValue !== "true" && inlineValue !== "false") {
          throw new CliError("INVALID_ARGUMENT", `Flag --${name} expects true or false.`, 2);
        }
        flags[name] = inlineValue === "true";
      } else {
        flags[name] = true;
      }
      continue;
    }

    if (VALUE_FLAGS.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        i += 1;
        if (i >= argv.length) {
          throw new CliError("INVALID_ARGUMENT", `Flag --${name} requires a value.`, 2);
        }
        value = argv[i];
      }
      if (ARRAY_FLAGS.has(name)) {
        flags[name].push(value);
      } else {
        flags[name] = value;
      }
      continue;
    }

    throw new CliError("INVALID_ARGUMENT", `Unknown option --${name}.`, 2);
  }

  return { positionals, flags };
}

function parseContentDispositionFilename(header) {
  if (!header) return null;
  const starMatch = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = basename(decodeURIComponent(starMatch[1].trim()));
      if (decoded && decoded !== "." && decoded !== "..") return decoded;
    } catch {
      /* ignore malformed encoding */
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"]+)"/i.exec(header);
  if (quotedMatch?.[1]) {
    const clean = basename(quotedMatch[1].trim());
    if (clean && clean !== "." && clean !== "..") return clean;
  }
  const plainMatch = /filename\s*=\s*([^;]+)/i.exec(header);
  if (plainMatch?.[1]) {
    const clean = basename(plainMatch[1].trim());
    if (clean && clean !== "." && clean !== "..") return clean;
  }
  return null;
}

async function apiRequest(config, apiPath, options = {}) {
  const url = joinBaseUrl(config.baseUrl, apiPath);
  const headers = new Headers(options.headers);
  headers.set("Authorization", `Bearer ${config.apiKey}`);

  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers,
    });
  } catch (error) {
    const msg =
      error instanceof Error ? redactSecret(error.message, config.apiKey) : "Network error";
    throw new CliError("NETWORK_ERROR", `Failed to reach ModalPlane API: ${msg}`);
  }

  if (options.rawResponse) {
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw parseHttpError(res.status, text, config.apiKey);
    }
    return res;
  }

  if (res.status === 204) return null;
  const text = await res.text();
  if (!res.ok) {
    throw parseHttpError(res.status, text, config.apiKey);
  }
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: redactSecret(text, config.apiKey) };
  }
}

function parseHttpError(status, bodyText, apiKey) {
  let code = `HTTP_${status}`;
  let message = `Request failed with HTTP ${status}`;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed?.error?.code) code = String(parsed.error.code);
    if (parsed?.error?.message) {
      message = redactSecret(String(parsed.error.message), apiKey);
    } else if (code !== `HTTP_${status}`) {
      message = `${code} (HTTP ${status})`;
    }
  } catch {
    if (bodyText.trim()) {
      message = `${message}: ${redactSecret(bodyText.trim().slice(0, 240), apiKey)}`;
    }
  }
  return new CliError(code, message, 1);
}

async function uploadLocalFile(config, filePath, explicitFilename) {
  const resolved = resolve(filePath);
  let info;
  try {
    info = await stat(resolved);
  } catch {
    throw new CliError("FILE_NOT_FOUND", `File not found: ${filePath}`, 2);
  }
  if (!info.isFile()) {
    throw new CliError("INVALID_FILE", `Path is not a regular file: ${filePath}`, 2);
  }
  if (info.size <= 0) {
    throw new CliError("EMPTY_FILE", `File must not be empty: ${filePath}`, 2);
  }
  const filename = explicitFilename ? basename(explicitFilename) : basename(resolved);
  const reserved = await apiRequest(config, "/api/v1/uploads", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename, byteSize: info.size }),
  });
  const uploadPath = reserved?.uploadUrl;
  if (!uploadPath) {
    throw new CliError("INVALID_RESPONSE", "Upload endpoint did not return uploadUrl.");
  }
  const stream = createReadStream(resolved);
  const asset = await apiRequest(config, uploadPath, {
    method: "PUT",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(info.size),
    },
    body: Readable.toWeb(stream),
    duplex: "half",
  });
  return asset;
}

async function downloadAssetToPath(config, assetId, target) {
  assertUuid(assetId, "assetId");
  const res = await apiRequest(config, `/api/v1/assets/${assetId}/download`, {
    method: "GET",
    rawResponse: true,
  });
  const headerName = parseContentDispositionFilename(res.headers.get("content-disposition"));
  const mimeType = res.headers.get("content-type") ?? "application/octet-stream";
  let destination;
  if (target.outPath) {
    destination = resolve(target.outPath);
    await mkdir(resolve(destination, ".."), { recursive: true });
  } else {
    const dir = resolve(target.dir ?? ".");
    await mkdir(dir, { recursive: true });
    const baseName = target.preferredFilename
      ? basename(target.preferredFilename)
      : (headerName ?? `${assetId}.bin`);
    destination = join(dir, baseName);
    if (target.usedNames) {
      let candidate = baseName;
      let suffix = 2;
      const ext = extname(baseName);
      const stem = ext ? baseName.slice(0, -ext.length) : baseName;
      while (target.usedNames.has(candidate)) {
        candidate = `${stem}-${suffix}${ext}`;
        suffix += 1;
      }
      target.usedNames.add(candidate);
      destination = join(dir, candidate);
    }
  }

  if (!res.body) {
    await writeFile(destination, Buffer.alloc(0));
    return { assetId, path: destination, mimeType, bytes: 0 };
  }
  const outStream = createWriteStream(destination);
  await pipeline(Readable.fromWeb(res.body), outStream);
  const info = await stat(destination);
  return { assetId, path: destination, mimeType, bytes: info.size };
}

async function waitForTask(config, taskId, timeoutSeconds, includeEvents) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  let intervalMs = 500;
  while (true) {
    const task = await apiRequest(config, `/api/v1/tasks/${taskId}`, { method: "GET" });
    if (TERMINAL_STATUSES.has(task.status)) {
      if (!includeEvents) return { task };
      const events = await apiRequest(config, `/api/v1/tasks/${taskId}/events`, { method: "GET" });
      return { task, events: events?.items ?? [] };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new CliError(
        "TASK_WAIT_TIMEOUT",
        `Timed out waiting for task ${taskId} (current status: ${task.status}). Inspect later with: modalplane status ${taskId} --json`,
        1,
        { taskId, status: task.status },
      );
    }
    await new Promise((r) => setTimeout(r, Math.min(intervalMs, remainingMs)));
    intervalMs = Math.min(1500, Math.round(intervalMs * 1.25));
  }
}

function buildQuery(entries) {
  const params = new URLSearchParams();
  for (const [key, value] of entries) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

async function handleRun(config, positionals, flags) {
  const operation = positionals[0];
  if (!operation) {
    throw new CliError("INVALID_ARGUMENT", "Usage: modalplane run <operation> [options]", 2);
  }
  const modelsRes = await apiRequest(config, "/api/v1/models", { method: "GET" });
  const models = modelsRes?.items ?? [];

  let deployment;
  if (flags.deployment) {
    deployment = models.find((m) => m.id === flags.deployment);
    if (!deployment) {
      throw new CliError(
        "DEPLOYMENT_NOT_FOUND",
        `Deployment "${flags.deployment}" was not found among enabled models.`,
        1,
      );
    }
    if (deployment.operation !== operation) {
      throw new CliError(
        "OPERATION_MISMATCH",
        `Deployment "${deployment.id}" serves "${deployment.operation}", not "${operation}".`,
        2,
      );
    }
  } else {
    const matches = models.filter((m) => m.operation === operation);
    if (matches.length === 0) {
      const ops = [...new Set(models.map((m) => m.operation))].sort().join(", ");
      throw new CliError(
        "DEPLOYMENT_NOT_FOUND",
        `No enabled deployment for operation "${operation}". Available: ${ops || "none"}.`,
        1,
      );
    }
    if (matches.length > 1) {
      const ids = matches.map((m) => `${m.id} (${m.name})`).join(", ");
      throw new CliError(
        "AMBIGUOUS_DEPLOYMENT",
        `Multiple deployments serve "${operation}": ${ids}. Specify --deployment <id>.`,
        2,
      );
    }
    deployment = matches[0];
  }

  let parameters = {};
  if (flags["params-json"]) {
    try {
      const parsed = JSON.parse(flags["params-json"]);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("not object");
      }
      parameters = parsed;
    } catch {
      throw new CliError("INVALID_ARGUMENT", "--params-json must be a JSON object.", 2);
    }
  }
  for (const rawParam of flags.param) {
    const [key, value] = splitKeyValue(rawParam, "--param");
    parameters[key] = parseParamValue(value);
  }

  const inputs = [];
  if (flags.prompt !== undefined) {
    const textSlot = deployment.inputs?.find((slot) => slot.type === "text")?.name ?? "text";
    inputs.push({ slot: textSlot, type: "text", text: flags.prompt });
  }
  for (const rawText of flags.text) {
    const [slot, text] = splitKeyValue(rawText, "--text");
    inputs.push({ slot, type: "text", text });
  }
  for (const rawAsset of flags.asset) {
    const [slot, assetId] = splitKeyValue(rawAsset, "--asset");
    assertUuid(assetId, `--asset ${slot}`);
    inputs.push({ slot, type: "asset", assetId });
  }

  const pendingUploads = [];
  for (const rawFile of flags.file) {
    const [slot, filePath] = splitKeyValue(rawFile, "--file");
    const resolved = resolve(filePath);
    let info;
    try {
      info = await stat(resolved);
    } catch {
      throw new CliError("FILE_NOT_FOUND", `File not found for --file ${slot}: ${filePath}`, 2);
    }
    if (!info.isFile() || info.size <= 0) {
      throw new CliError(
        "INVALID_FILE",
        `Invalid or empty file for --file ${slot}: ${filePath}`,
        2,
      );
    }
    pendingUploads.push({
      slot,
      filePath: resolved,
      filename: basename(resolved),
      byteSize: info.size,
    });
  }

  if (inputs.length === 0 && pendingUploads.length === 0) {
    throw new CliError(
      "INVALID_ARGUMENT",
      "Provide at least one input via --prompt, --text, --file, or --asset.",
      2,
    );
  }

  const idempotencyKey = flags["idempotency-key"] ?? `cli_${randomUUID().replace(/-/g, "")}`;

  if (flags["dry-run"]) {
    return {
      dryRun: true,
      operation,
      deploymentId: deployment.id,
      idempotencyKey,
      pendingUploads,
      request: {
        operation,
        deploymentId: deployment.id,
        inputs: [
          ...inputs,
          ...pendingUploads.map((item) => ({
            slot: item.slot,
            type: "asset",
            assetId: `<pending:${item.filename}>`,
          })),
        ],
        parameters,
      },
    };
  }

  const uploadedAssets = [];
  for (const item of pendingUploads) {
    const asset = await uploadLocalFile(config, item.filePath, item.filename);
    uploadedAssets.push(asset);
    inputs.push({ slot: item.slot, type: "asset", assetId: asset.id });
  }

  const submitRes = await apiRequest(config, "/api/v1/tasks", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      operation,
      deploymentId: deployment.id,
      inputs,
      parameters,
    }),
  });

  if (flags["no-wait"]) {
    return {
      task: submitRes.task,
      reused: Boolean(submitRes.reused),
      uploadedAssets,
    };
  }

  const timeoutSec = flags.timeout
    ? parsePositiveInt(flags.timeout, "--timeout")
    : DEFAULT_TIMEOUT_SECONDS;
  const { task } = await waitForTask(config, submitRes.task.id, timeoutSec, false);

  const savedFiles = [];
  let summaryPath;
  if (flags["save-dir"]) {
    const saveDir = resolve(flags["save-dir"]);
    await mkdir(saveDir, { recursive: true });
    const usedNames = new Set(["summary.json"]);
    for (const output of task.result?.outputs ?? []) {
      const saved = await downloadAssetToPath(config, output.assetId, {
        dir: saveDir,
        preferredFilename: output.filename,
        usedNames,
      });
      savedFiles.push({ ...saved, kind: output.kind });
    }
    summaryPath = join(saveDir, "summary.json");
    await writeFile(
      summaryPath,
      `${JSON.stringify({ task, uploadedAssets, savedFiles }, null, 2)}\n`,
      "utf8",
    );
  }

  return {
    task,
    reused: Boolean(submitRes.reused),
    uploadedAssets,
    ...(flags["save-dir"] ? { savedFiles, summaryPath } : {}),
  };
}

function helpText() {
  return [
    "ModalPlane CLI (Node.js 22+ zero-dependency client)",
    "",
    "Environment:",
    "  MODALPLANE_BASE_URL   Server origin or proxy prefix URL",
    "  MODALPLANE_API_KEY    Bearer API key (or proxy token)",
    "",
    "Commands:",
    "  me [--json]",
    "  models [--operation <op>] [--json]",
    "  upload <file> [--filename <name>] [--dry-run] [--json]",
    "  run <operation> [--deployment <id>] [--prompt <text>] [--text <slot=val>]",
    "      [--file <slot=path>] [--asset <slot=id>] [--param <k=v>] [--params-json <json>]",
    "      [--idempotency-key <key>] [--no-wait] [--timeout <sec>] [--save-dir <dir>]",
    "      [--dry-run] [--json]",
    "  status <taskId> [--wait] [--timeout <sec>] [--events] [--json]",
    "  read <assetId> [--offset <chars>] [--max-length <chars>] [--json]",
    "  download <assetId> [--out <path>] [--dir <dir>] [--json]",
    "  assets [--kind <kind>] [--q <q>] [--limit <n>] [--offset <n>] [--json]",
    "  tasks [--status <status>] [--operation <op>] [--q <q>] [--limit <n>] [--offset <n>] [--json]",
    "  cancel <taskId> [--json]",
    "  delete-task <taskId> [--json]",
    "  delete-asset <assetId> [--json]",
  ].join("\n");
}

function printOutput(data, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    return;
  }
  if (typeof data === "string") {
    process.stdout.write(`${data}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export async function runCli(argv, env = process.env) {
  const { positionals, flags } = parseArgv(argv);
  const cmd = positionals[0];

  if (!cmd || flags.help) {
    const out = helpText();
    printOutput(flags.json ? { help: out } : out, Boolean(flags.json));
    return 0;
  }

  const config = readConfig(env);
  const args = positionals.slice(1);
  let result;

  switch (cmd) {
    case "me":
      result = await apiRequest(config, "/api/v1/me", { method: "GET" });
      break;
    case "models": {
      const data = await apiRequest(config, "/api/v1/models", { method: "GET" });
      const items = (data?.items ?? []).filter(
        (item) => !flags.operation || item.operation === flags.operation,
      );
      result = { items };
      break;
    }
    case "upload": {
      const filePath = args[0];
      if (!filePath) throw new CliError("INVALID_ARGUMENT", "Usage: modalplane upload <file>", 2);
      const resolved = resolve(filePath);
      const info = await stat(resolved).catch(() => {
        throw new CliError("FILE_NOT_FOUND", `File not found: ${filePath}`, 2);
      });
      if (!info.isFile() || info.size <= 0) {
        throw new CliError("INVALID_FILE", `Invalid or empty file: ${filePath}`, 2);
      }
      const filename = flags.filename ? basename(flags.filename) : basename(resolved);
      if (flags["dry-run"]) {
        result = { dryRun: true, filename, byteSize: info.size, path: resolved };
      } else {
        result = { asset: await uploadLocalFile(config, resolved, filename) };
      }
      break;
    }
    case "run":
      result = await handleRun(config, args, flags);
      break;
    case "status": {
      const taskId = args[0];
      assertUuid(taskId, "taskId");
      if (flags.wait) {
        const timeoutSec = flags.timeout
          ? parsePositiveInt(flags.timeout, "--timeout")
          : DEFAULT_TIMEOUT_SECONDS;
        result = await waitForTask(config, taskId, timeoutSec, Boolean(flags.events));
      } else {
        const task = await apiRequest(config, `/api/v1/tasks/${taskId}`, { method: "GET" });
        if (flags.events) {
          const events = await apiRequest(config, `/api/v1/tasks/${taskId}/events`, {
            method: "GET",
          });
          result = { task, events: events?.items ?? [] };
        } else {
          result = { task };
        }
      }
      break;
    }
    case "read": {
      const assetId = args[0];
      assertUuid(assetId, "assetId");
      const offset = flags.offset ? parseNonNegativeInt(flags.offset, "--offset") : 0;
      const maxLength = flags["max-length"]
        ? parsePositiveInt(flags["max-length"], "--max-length")
        : DEFAULT_READ_MAX_LENGTH;
      const res = await apiRequest(config, `/api/v1/assets/${assetId}/download`, {
        method: "GET",
        rawResponse: true,
      });
      const rawMime = res.headers.get("content-type") ?? "application/octet-stream";
      const mimeType = rawMime.split(";")[0].trim().toLowerCase();
      if (!mimeType.startsWith("text/") && mimeType !== "application/json") {
        throw new CliError(
          "BINARY_ASSET_USE_DOWNLOAD",
          `Asset ${assetId} has binary type "${mimeType}". Use "modalplane download ${assetId}" instead.`,
          1,
        );
      }
      const filename = parseContentDispositionFilename(res.headers.get("content-disposition"));
      const fullText = await res.text();
      const slice = fullText.slice(offset, offset + maxLength);
      result = {
        assetId,
        filename,
        mimeType,
        offset,
        length: slice.length,
        totalLength: fullText.length,
        truncated: offset + slice.length < fullText.length,
        content: slice,
      };
      if (!flags.json) {
        printOutput(slice, false);
        return 0;
      }
      break;
    }
    case "download": {
      const assetId = args[0];
      assertUuid(assetId, "assetId");
      result = await downloadAssetToPath(config, assetId, {
        outPath: flags.out,
        dir: flags.dir,
      });
      break;
    }
    case "assets": {
      const qs = buildQuery([
        ["kind", flags.kind],
        ["q", flags.q],
        ["limit", flags.limit ? parsePositiveInt(flags.limit, "--limit") : undefined],
        ["offset", flags.offset ? parseNonNegativeInt(flags.offset, "--offset") : undefined],
      ]);
      result = await apiRequest(config, `/api/v1/assets${qs}`, { method: "GET" });
      break;
    }
    case "tasks": {
      const qs = buildQuery([
        ["status", flags.status],
        ["operation", flags.operation],
        ["q", flags.q],
        ["limit", flags.limit ? parsePositiveInt(flags.limit, "--limit") : undefined],
        ["offset", flags.offset ? parseNonNegativeInt(flags.offset, "--offset") : undefined],
      ]);
      result = await apiRequest(config, `/api/v1/tasks${qs}`, { method: "GET" });
      break;
    }
    case "cancel": {
      const taskId = args[0];
      assertUuid(taskId, "taskId");
      result = {
        task: await apiRequest(config, `/api/v1/tasks/${taskId}/cancel`, { method: "POST" }),
      };
      break;
    }
    case "delete-task": {
      const taskId = args[0];
      assertUuid(taskId, "taskId");
      await apiRequest(config, `/api/v1/tasks/${taskId}`, { method: "DELETE" });
      result = { deleted: true, taskId };
      break;
    }
    case "delete-asset": {
      const assetId = args[0];
      assertUuid(assetId, "assetId");
      await apiRequest(config, `/api/v1/assets/${assetId}`, { method: "DELETE" });
      result = { deleted: true, assetId };
      break;
    }
    default:
      throw new CliError("UNKNOWN_COMMAND", `Unknown command "${cmd}". Run --help for usage.`, 2);
  }

  printOutput(result, Boolean(flags.json));
  return 0;
}

async function main() {
  try {
    const code = await runCli(process.argv.slice(2), process.env);
    process.exitCode = code;
  } catch (error) {
    const asJson = process.argv.includes("--json");
    const secret = process.env.MODALPLANE_API_KEY?.trim() ?? "";
    const payload =
      error instanceof CliError
        ? { error: { code: error.code, message: redactSecret(error.message, secret) } }
        : {
            error: {
              code: "INTERNAL_ERROR",
              message: redactSecret(error instanceof Error ? error.message : String(error), secret),
            },
          };
    if (asJson) {
      process.stderr.write(`${JSON.stringify(payload)}\n`);
    } else {
      process.stderr.write(`Error [${payload.error.code}]: ${payload.error.message}\n`);
    }
    process.exitCode = error instanceof CliError && error.status ? error.status : 1;
  }
}

const isEntrypoint = async () => {
  if (!process.argv[1]) return false;
  try {
    const invoked = await realpath(process.argv[1]);
    const self = await realpath(fileURLToPath(import.meta.url));
    return invoked === self;
  } catch {
    return false;
  }
};

if (await isEntrypoint()) {
  await main();
}
