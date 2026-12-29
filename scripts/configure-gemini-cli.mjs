#!/usr/bin/env node
/**
 * Lossless Gemini CLI (~/.gemini/settings.json) MCP configurator for mobile-cua-mcp.
 * - Zero npm dependencies (Node 24 ESM).
 * - Defaults to safe --dry-run preview; pass --apply to create a timestamped .bak backup and write.
 * - Enforces loopback-only broker URL and dual-role taint isolation (mobile_control / mobile_perception).
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PREFERRED_NODE_PATH = process.env.MOBILE_CUA_NODE || '';
export const DEFAULT_BROKER_URL = 'http://127.0.0.1:19860';
export const DEFAULT_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_SETTINGS_PATH = join(homedir(), '.gemini', 'settings.json');

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SENSITIVE_KEY_RE = /(api[-_]?key|access[-_]?token|refresh[-_]?token|bearer|secret|password|private[-_]?key|authorization)/i;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function deepClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function expandHomePath(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return DEFAULT_SETTINGS_PATH;
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return join(homedir(), raw.slice(2));
  }
  return resolve(raw);
}

export function assertLoopbackBrokerUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error(`Invalid broker URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`Broker URL must use http:// protocol, got: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Broker URL must not contain embedded credentials');
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`Broker URL must target loopback (127.0.0.1 / localhost / ::1), got: ${parsed.hostname}`);
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error(`Broker URL must not include path, query, or hash: ${rawUrl}`);
  }
  return parsed.origin;
}

export function resolvePreferredNodePath(preferredPath = DEFAULT_PREFERRED_NODE_PATH) {
  if (preferredPath && existsSync(preferredPath)) {
    return preferredPath;
  }
  return process.execPath;
}

export function buildGeminiMcpConfig({
  nodePath,
  rootDir = DEFAULT_ROOT_DIR,
  brokerUrl = DEFAULT_BROKER_URL
} = {}) {
  const normalizedBroker = assertLoopbackBrokerUrl(brokerUrl);
  const resolvedNode = nodePath ? String(nodePath) : resolvePreferredNodePath();
  const resolvedRoot = resolve(String(rootDir || DEFAULT_ROOT_DIR));
  const mcpStdioPath = join(resolvedRoot, 'bin', 'mcp-stdio.mjs');

  return {
    mobile_control: {
      command: resolvedNode,
      args: [
        mcpStdioPath,
        '--role=control',
        `--broker=${normalizedBroker}`,
        '--owner=gemini'
      ],
      timeout: 60_000
    },
    mobile_perception: {
      command: resolvedNode,
      args: [
        mcpStdioPath,
        '--role=perception',
        `--broker=${normalizedBroker}`,
        '--owner=gemini-perception'
      ],
      timeout: 30_000
    }
  };
}

export function mergeGeminiSettings(existingSettings, mcpConfig) {
  if (existingSettings !== undefined && existingSettings !== null && !isPlainObject(existingSettings)) {
    throw new TypeError('existingSettings must be a JSON object');
  }
  if (!isPlainObject(mcpConfig)) {
    throw new TypeError('mcpConfig must be a JSON object');
  }

  const base = existingSettings ? deepClone(existingSettings) : {};
  if (base.mcpServers !== undefined && !isPlainObject(base.mcpServers)) {
    throw new TypeError('existingSettings.mcpServers must be a JSON object when present');
  }

  const mergedServers = {
    ...(base.mcpServers || {})
  };
  for (const [serverName, serverDef] of Object.entries(mcpConfig)) {
    mergedServers[serverName] = deepClone(serverDef);
  }

  return {
    ...base,
    mcpServers: mergedServers
  };
}

export function formatBackupTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    'T',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
    'Z'
  ].join('');
}

export function sanitizeForPreview(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForPreview(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && SENSITIVE_KEY_RE.test(k)) {
      out[k] = '<REDACTED>';
    } else {
      out[k] = sanitizeForPreview(v);
    }
  }
  return out;
}

export function applyGeminiSettingsFile({
  settingsPath = DEFAULT_SETTINGS_PATH,
  mcpConfig,
  apply = false,
  now = new Date()
}) {
  const targetPath = expandHomePath(settingsPath);
  const existed = existsSync(targetPath);
  let existing = {};

  if (existed) {
    const raw = readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '');
    if (raw.trim().length > 0) {
      try {
        existing = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Failed to parse existing settings JSON at ${targetPath}: ${err.message}`);
      }
    }
  }

  const merged = mergeGeminiSettings(existing, mcpConfig);
  let backupPath = null;

  if (apply) {
    mkdirSync(dirname(targetPath), { recursive: true });
    if (existed) {
      const ts = formatBackupTimestamp(now);
      let candidate = `${targetPath}.${ts}.bak`;
      let seq = 1;
      while (existsSync(candidate)) {
        candidate = `${targetPath}.${ts}.${seq}.bak`;
        seq += 1;
      }
      copyFileSync(targetPath, candidate);
      backupPath = candidate;
    }
    writeFileSync(targetPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  }

  return {
    applied: Boolean(apply),
    settingsPath: targetPath,
    existed,
    backupPath,
    existing,
    merged
  };
}

export function detectGeminiCli() {
  const isWin = process.platform === 'win32';
  const lookupCmd = isWin ? 'where.exe' : 'which';
  try {
    const stdout = execFileSync(lookupCmd, ['gemini'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const binPath = candidates[0] || null;
    if (!binPath) {
      return { found: false, path: null, version: null };
    }

    let version = null;
    try {
      const verOut = isWin && /\.(cmd|bat)$/i.test(binPath)
        ? execFileSync('cmd.exe', ['/d', '/s', '/c', `"${binPath}" --version`], {
          encoding: 'utf8',
          timeout: 4000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore']
        })
        : execFileSync(binPath, ['--version'], {
          encoding: 'utf8',
          timeout: 4000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore']
        });
      version = verOut.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
    } catch {
      version = null;
    }
    return { found: true, path: binPath, version };
  } catch {
    return { found: false, path: null, version: null };
  }
}

export function parseCliArgs(argv) {
  let apply = false;
  let dryRunExplicit = false;
  let settingsPath = DEFAULT_SETTINGS_PATH;
  let brokerUrl = DEFAULT_BROKER_URL;
  let nodePath = null;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--dry-run') {
      dryRunExplicit = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg.startsWith('--settings=')) {
      settingsPath = arg.slice('--settings='.length);
    } else if (arg === '--settings' && argv[i + 1]) {
      settingsPath = argv[++i];
    } else if (arg.startsWith('--broker=')) {
      brokerUrl = arg.slice('--broker='.length);
    } else if (arg === '--broker' && argv[i + 1]) {
      brokerUrl = argv[++i];
    } else if (arg.startsWith('--node=')) {
      nodePath = arg.slice('--node='.length);
    } else if (arg === '--node' && argv[i + 1]) {
      nodePath = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (apply && dryRunExplicit) {
    throw new Error('--apply and --dry-run cannot be used together');
  }

  return { apply, settingsPath, brokerUrl, nodePath, help };
}

function printUsage() {
  console.log([
    'Usage: node scripts/configure-gemini-cli.mjs [options]',
    '',
    'Options:',
    '  --dry-run            Preview merged settings.json without modifying files (default)',
    '  --apply              Write merged settings.json (creates a timestamped .bak backup first)',
    '  --settings <path>    Target Gemini settings.json path (default: ~/.gemini/settings.json)',
    '  --broker <url>       Loopback Device Broker URL (default: http://127.0.0.1:19860)',
    '  --node <path>        Override Node executable path for MCP servers',
    '  -h, --help           Show this help message'
  ].join('\n'));
}

export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printUsage();
    return 0;
  }

  const mcpConfig = buildGeminiMcpConfig({
    nodePath: opts.nodePath,
    rootDir: DEFAULT_ROOT_DIR,
    brokerUrl: opts.brokerUrl
  });

  const result = applyGeminiSettingsFile({
    settingsPath: opts.settingsPath,
    mcpConfig,
    apply: opts.apply
  });

  const cliInfo = detectGeminiCli();
  const modeLabel = result.applied ? 'APPLY' : 'DRY-RUN';

  console.log(`=== mobile-cua-mcp Gemini CLI Configurator (${modeLabel}) ===`);
  console.log(`Settings path : ${result.settingsPath} (${result.existed ? 'existing' : 'new'})`);
  console.log(`Node runtime  : ${mcpConfig.mobile_control.command}`);
  console.log(`Broker URL    : ${assertLoopbackBrokerUrl(opts.brokerUrl)}`);
  if (result.backupPath) {
    console.log(`Backup file   : ${result.backupPath}`);
  }
  console.log(
    `Gemini CLI    : ${
      cliInfo.found
        ? `FOUND (${cliInfo.path}${cliInfo.version ? `, ${cliInfo.version}` : ''})`
        : 'NOT FOUND in PATH'
    }`
  );

  if (!cliInfo.found) {
    console.log('\n[Install & Sign-in Guide]');
    console.log('  1. Install Gemini CLI : npm install -g @google/gemini-cli');
    console.log('  2. Sign in            : gemini   (follow prompts to log in with your Google account)');
    console.log('  3. Apply MCP config   : node scripts/configure-gemini-cli.mjs --apply');
    console.log('  4. Verify inside CLI  : run /mcp and confirm mobile_control & mobile_perception are listed');
  } else if (!result.applied) {
    console.log('\n[Next Step]');
    console.log('  Run with --apply to create a timestamped .bak backup and write ~/.gemini/settings.json.');
  }

  console.log('\n[Merged settings.json preview]');
  console.log(JSON.stringify(sanitizeForPreview(result.merged), null, 2));

  if (!result.applied) {
    console.log('\n[Dry-Run] No files were modified.');
  } else {
    console.log('\n[Applied] Gemini CLI MCP configuration written losslessly.');
  }
  return 0;
}

const isDirectEntry = Boolean(process.argv[1]) &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase();

if (isDirectEntry) {
  try {
    const code = runCli(process.argv.slice(2));
    process.exit(code);
  } catch (err) {
    console.error(`[configure-gemini-cli] Error: ${err?.message || err}`);
    process.exit(1);
  }
}
