const { app, shell, nativeImage, safeStorage } = require('electron');
const { execFile, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { IPC, DEFAULTS } = require('../shared/constants');
const { createPlatformAdapter } = require('./platformAdapter');
const { replaceFirstLiteral, snapshotPath, restoreChange, readTextPreview } = require('./aiFileTools');
const { runCommand, shellLabel, clampTimeout } = require('./aiCommand');
const { initAILog, logAIEvent, describeError, isRetryableAIError } = require('./aiLog');

let appCache = null;
const iconCache = new Map();
let ai = null; // GoogleGenAI client
let iconCacheDirty = false;
let iconCacheSaveTimer = null;
let usageData = {}; // { "app name lowercase": count }
const fileSearchCache = new Map(); // path -> metadata for cacheable file types only
let fileSearchCacheDirty = false;
let fileSearchCacheSaveTimer = null;
let folderSearchRequestSeq = 0;
const activeFolderRequests = new Map(); // webContentsId -> requestId
let platformAdapter = null;
const isDevMode = !app.isPackaged;
function dbg(...args) { if (isDevMode) console.log(...args); }

let safeStorageUnavailableLogged = false;
let localKeyFallbackLogged = false;

/** Log once when OS keyring works but we had to use local crypto fallback before (informational). */
function warnSafeStorageUnavailableOnce() {
  if (safeStorageUnavailableLogged) return;
  safeStorageUnavailableLogged = true;
  const linux =
    process.platform === 'linux'
      ? '\n  Linux: install a Secret Service provider (typically `sudo pacman -S gnome-keyring`), then ensure the session runs `gnome-keyring-daemon` (many DEs do this automatically; on minimal WM+i3/Sway add it to your session autostart). Also ensure `dbus` is running.'
      : '';
  console.warn(
    '[TRIM] Encrypted settings unavailable (Electron safeStorage). '
    + 'Your Gemini API key cannot be stored on disk and will only last until you quit the app.'
    + linux,
  );
}

function logLocalKeyFallbackOnce() {
  if (localKeyFallbackLogged) return;
  localKeyFallbackLogged = true;
  console.warn(
    '[TRIM] OS keyring unavailable for Electron (e.g. Chromium cannot reach org.freedesktop.secrets '
    + 'even if `secret-tool` works in a terminal, different environment). '
    + 'Storing your API key with AES-256-GCM keyed to this machine and profile (persists across restarts; '
    + 'weaker than system keychain, better than nothing).',
  );
}

/** Deterministic key for local-only encryption when safeStorage is unusable. */
function getLocalKeyMaterial() {
  let machineId = '';
  try {
    machineId = fs.readFileSync('/etc/machine-id', 'utf-8').trim();
  } catch {
    try {
      machineId = fs.readFileSync('/var/lib/dbus/machine-id', 'utf-8').trim();
    } catch {
      machineId = 'fallback-id';
    }
  }
  const salt = Buffer.from('trim-api-local-v1', 'utf8');
  const pwd = `${machineId}:${app.getPath('userData')}`;
  return crypto.scryptSync(pwd, salt, 32);
}

function encryptApiKeyLocal(plaintext) {
  const key = getLocalKeyMaterial();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptApiKeyLocal(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 12 + 16) throw new Error('Invalid local cipher blob');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const key = getLocalKeyMaterial();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// macOS directories that are huge, contain no user files, and choke the
// synchronous shallow scan (and slow the deep scan) when enumerated.
const MACOS_SKIP_DIRS = new Set([
  'Library', 'System', '.Trash', 'cores', 'private',
]);

// Common cacheable file types. Users can extend this from settings.
const DEFAULT_CACHEABLE_FILE_TYPES = new Set([
  '.txt', '.md', '.rtf', '.log', '.csv', '.tsv', '.json', '.jsonl', '.yaml', '.yml', '.toml', '.ini', '.xml',
  '.html', '.htm', '.css', '.scss', '.less', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue', '.svelte',
  '.py', '.ipynb', '.java', '.kt', '.kts', '.c', '.h', '.cpp', '.hpp', '.cc', '.cs', '.go', '.rs', '.php',
  '.rb', '.swift', '.m', '.mm', '.r', '.jl', '.sql', '.ps1', '.psm1', '.sh', '.bat', '.cmd', '.zsh', '.fish',
  '.gitignore', '.gitattributes', '.editorconfig', '.dockerfile', '.makefile', '.gradle', '.properties',
  '.pdf', '.doc', '.docx', '.odt', '.ppt', '.pptx', '.odp', '.xls', '.xlsx', '.ods', '.pages', '.numbers', '.key',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tif', '.tiff', '.svg', '.ico', '.heic', '.avif', '.raw', '.psd',
  '.mp3', '.wav', '.flac', '.aac', '.m4a', '.ogg', '.wma', '.mp4', '.mkv', '.mov', '.avi', '.wmv', '.webm', '.m4v',
  '.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.iso',
  '.blend', '.fbx', '.obj', '.stl', '.step', '.stp', '.dwg', '.dxf', '.skp',
  '.sqlite', '.db', '.parquet', '.feather', '.h5', '.hdf5', '.pkl', '.joblib', '.onnx', '.pt', '.ckpt',
]);

function getCachePath(name) {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), name);
}

function getIconCachePath() { return getCachePath('icon-cache.json'); }
function getAppCachePath() { return getCachePath('app-cache.json'); }
function getUsageCachePath() { return getCachePath('usage-cache.json'); }
function getFileSearchCachePath() { return getCachePath('file-search-cache.json'); }

function safeFileSize(filePath) {
  try { return fs.statSync(filePath).size || 0; }
  catch { return 0; }
}

function loadIconCache() {
  try {
    const raw = fs.readFileSync(getIconCachePath(), 'utf-8');
    const data = JSON.parse(raw);
    for (const [k, v] of Object.entries(data)) {
      iconCache.set(k, v);
    }
  } catch {}
}

function saveIconCache() {
  if (!iconCacheDirty) return;
  iconCacheDirty = false;
  const obj = {};
  for (const [k, v] of iconCache) {
    if (v) obj[k] = v;
  }
  try { fs.writeFileSync(getIconCachePath(), JSON.stringify(obj)); } catch {}
}

function scheduleIconCacheSave() {
  iconCacheDirty = true;
  if (iconCacheSaveTimer) clearTimeout(iconCacheSaveTimer);
  iconCacheSaveTimer = setTimeout(saveIconCache, 2000);
}

function loadAppCache() {
  try {
    const raw = fs.readFileSync(getAppCachePath(), 'utf-8');
    const data = JSON.parse(raw);
    if (Array.isArray(data) && data.length > 0) {
      appCache = data;
    }
  } catch {}
}

function saveAppCache() {
  if (!appCache || appCache.length === 0) return;
  try { fs.writeFileSync(getAppCachePath(), JSON.stringify(appCache)); } catch {}
}

function loadUsageData() {
  try {
    const raw = fs.readFileSync(getUsageCachePath(), 'utf-8');
    usageData = JSON.parse(raw) || {};
  } catch { usageData = {}; }
}

function saveUsageData() {
  try { fs.writeFileSync(getUsageCachePath(), JSON.stringify(usageData)); } catch {}
}

function normalizeFileExt(name) {
  const ext = path.extname(name || '').toLowerCase();
  return ext || '';
}

function getCacheableExtensions(settings) {
  const merged = new Set(DEFAULT_CACHEABLE_FILE_TYPES);
  const extra = Array.isArray(settings?.cachedFileTypes) ? settings.cachedFileTypes : [];
  for (const item of extra) {
    if (!item || typeof item !== 'string') continue;
    const ext = item.trim().toLowerCase();
    if (!ext) continue;
    merged.add(ext.startsWith('.') ? ext : `.${ext}`);
  }
  return merged;
}

function shouldCacheFileEntry(entry, settings) {
  if (!entry || entry.isDirectory) return false;
  const allowed = getCacheableExtensions(settings);
  const ext = normalizeFileExt(entry.name);
  return ext && allowed.has(ext);
}

function loadFileSearchCache() {
  try {
    const raw = fs.readFileSync(getFileSearchCachePath(), 'utf-8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return;
    for (const item of arr) {
      if (!item || !item.path || !item.name || !item.ext) continue;
      fileSearchCache.set(item.path, {
        path: item.path,
        name: item.name,
        ext: item.ext,
        parent: item.parent || '',
        isDirectory: false,
        cachedAt: item.cachedAt || Date.now(),
        lastSeenAt: item.lastSeenAt || Date.now(),
        minDepth: Number.isInteger(item.minDepth) ? item.minDepth : 99,
      });
    }
  } catch {}
}

function scheduleFileSearchCacheSave() {
  fileSearchCacheDirty = true;
  if (fileSearchCacheSaveTimer) clearTimeout(fileSearchCacheSaveTimer);
  fileSearchCacheSaveTimer = setTimeout(() => {
    if (!fileSearchCacheDirty) return;
    fileSearchCacheDirty = false;
    try {
      const serializable = [...fileSearchCache.values()].map(v => ({
        path: v.path,
        name: v.name,
        ext: v.ext,
        parent: v.parent,
        cachedAt: v.cachedAt,
        lastSeenAt: v.lastSeenAt,
        minDepth: v.minDepth,
      }));
      fs.writeFileSync(getFileSearchCachePath(), JSON.stringify(serializable));
    } catch {}
  }, 2000);
}

function upsertFileSearchCache(entry, depth, settings) {
  if (!shouldCacheFileEntry(entry, settings)) return;
  const now = Date.now();
  const existing = fileSearchCache.get(entry.path);
  if (existing) {
    existing.name = entry.name;
    existing.parent = path.dirname(entry.path);
    existing.lastSeenAt = now;
    existing.minDepth = Math.min(existing.minDepth, depth);
  } else {
    fileSearchCache.set(entry.path, {
      path: entry.path,
      name: entry.name,
      ext: normalizeFileExt(entry.name),
      parent: path.dirname(entry.path),
      isDirectory: false,
      cachedAt: now,
      lastSeenAt: now,
      minDepth: depth,
    });
  }
  scheduleFileSearchCacheSave();
}

function recordAppLaunch(appName) {
  const key = appName.toLowerCase();
  usageData[key] = (usageData[key] || 0) + 1;
  saveUsageData();
}

function getUsageCount(appName) {
  return usageData[appName.toLowerCase()] || 0;
}

function getScriptsPath() {
  // Prefer extraResources path (real filesystem) - PowerShell can't read from asar archives.
  const resourcesPath = path.join(process.resourcesPath, 'scripts');
  if (fs.existsSync(resourcesPath)) return resourcesPath;
  // Dev fallback
  return path.join(__dirname, '..', '..', 'scripts');
}

function runPowerShell(script, args = []) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-Command',
      `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; & '${script.replace(/'/g, "''")}' ${args.map(a => `'${a.replace(/'/g, "''")}'`).join(' ')}`,
    ], { maxBuffer: 10 * 1024 * 1024, encoding: 'utf-8' }, (err, stdout, stderr) => {
      if (err) {
        console.error(`[PowerShell] script=${script} error:`, err.message);
        if (stderr) console.error(`[PowerShell] stderr:`, stderr);
        return reject(err);
      }
      if (stderr) console.warn(`[PowerShell] stderr:`, stderr);
      resolve(stdout.trim());
    });
  });
}

function getBundledPythonExecutable() {
  let resourceDir, exeRelPath;

  if (process.platform === 'win32') {
    const dirs = { x64: 'windows-x64', arm64: 'windows-arm64', ia32: 'windows-ia32' };
    resourceDir = dirs[process.arch] || dirs.x64;
    exeRelPath = path.join('tools', 'python.exe');
  } else if (process.platform === 'darwin') {
    const dirs = { arm64: 'macos-arm64', x64: 'macos-x64' };
    resourceDir = dirs[process.arch] || dirs.arm64;
    exeRelPath = path.join('bin', 'python3');
  } else if (process.platform === 'linux') {
    const dirs = { x64: 'linux-x64', arm64: 'linux-arm64' };
    resourceDir = dirs[process.arch] || dirs.x64;
    exeRelPath = path.join('bin', 'python3');
  } else {
    return null;
  }

  const candidates = [
    path.join(process.resourcesPath, 'python', resourceDir, exeRelPath),
    path.join(__dirname, '..', '..', 'vendor', 'python', resourceDir, exeRelPath),
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {}
  }

  return null;
}

function getSettingsPath() {
  const { app } = require('electron');
  return path.join(app.getPath('userData'), 'settings.json');
}

// Earlier releases saved their default model names into settings.json; move those to
// the current defaults (a model the user typed in themselves is left alone).
const OLD_DEFAULT_MODELS = {
  model: ['gemini-2.5-flash', 'gemini-3-flash-preview'],
  modelPro: ['gemini-3.1-pro-preview'],
};

function loadSettingsSync() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf-8');
    const settings = { ...DEFAULTS, ...JSON.parse(raw) };
    for (const [key, oldNames] of Object.entries(OLD_DEFAULT_MODELS)) {
      if (oldNames.includes(settings[key])) settings[key] = DEFAULTS[key];
    }
    // Decrypt API key: prefer OS keyring, then machine-local AES-GCM fallback
    if (!settings.apiKey && settings.apiKeyEncrypted) {
      try {
        if (safeStorage.isEncryptionAvailable()) {
          const buf = Buffer.from(settings.apiKeyEncrypted, 'base64');
          settings.apiKey = safeStorage.decryptString(buf);
        }
      } catch { /* try fallback below */ }
    }
    if (!settings.apiKey && settings.apiKeyLocalEnc) {
      try {
        settings.apiKey = decryptApiKeyLocal(settings.apiKeyLocalEnc);
      } catch (e) {
        console.warn('[TRIM] Could not decrypt machine-local API key:', e.message);
      }
    }
    if (
      settings.apiKeyEncrypted
      && !settings.apiKey
      && !safeStorage.isEncryptionAvailable()
    ) {
      warnSafeStorageUnavailableOnce();
    }
    delete settings.apiKeyEncrypted;
    delete settings.apiKeyLocalEnc;

    // Migrate: if plaintext apiKey was on disk, re-save encrypted
    const parsed = JSON.parse(raw);
    if (parsed.apiKey) {
      saveSettingsWithEncryption(settings);
    }

    return settings;
  } catch {
    return { ...DEFAULTS };
  }
}

function applyAutoStart(enabled) {
  if (!app.isPackaged) return;
  if (process.platform === 'linux') {
    applyLinuxAutoStart(enabled);
    return;
  }
  app.setLoginItemSettings({
    openAtLogin: enabled,
    args: ['--hidden'],
  });
}

/** Electron's login items don't exist on Linux: use an XDG autostart entry. */
function applyLinuxAutoStart(enabled) {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const dir = path.join(configHome, 'autostart');
  const file = path.join(dir, 'trim.desktop');
  try {
    if (!enabled) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return;
    }
    // The AppImage path is stable; the exe inside it lives in a temp mount
    const exe = process.env.APPIMAGE || app.getPath('exe');
    const quoted = `"${exe.replace(/(["`$\\])/g, '\\$1')}"`;
    const entry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=TRIM',
      'Comment=Launcher',
      `Exec=${quoted} --hidden`,
      'Terminal=false',
      'X-GNOME-Autostart-enabled=true',
      '',
    ].join('\n');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, entry, 'utf-8');
  } catch (err) {
    console.error('[TRIM] Failed to update autostart entry:', err.message);
  }
}

function saveSettingsWithEncryption(settings) {
  const toWrite = { ...settings };
  // Never write plaintext apiKey to disk - OS keyring first, else AES-GCM (machine-bound)
  if (toWrite.apiKey) {
    try {
      if (safeStorage.isEncryptionAvailable()) {
        toWrite.apiKeyEncrypted = safeStorage.encryptString(toWrite.apiKey).toString('base64');
        delete toWrite.apiKeyLocalEnc;
      } else {
        toWrite.apiKeyLocalEnc = encryptApiKeyLocal(toWrite.apiKey);
        delete toWrite.apiKeyEncrypted;
        logLocalKeyFallbackOnce();
      }
    } catch (err) {
      console.warn('Failed to encrypt API key:', err.message);
      try {
        toWrite.apiKeyLocalEnc = encryptApiKeyLocal(toWrite.apiKey);
        delete toWrite.apiKeyEncrypted;
        logLocalKeyFallbackOnce();
      } catch (e2) {
        console.warn('Local API key encryption also failed:', e2.message);
      }
    }
    delete toWrite.apiKey;
  } else if (toWrite.apiKey === '') {
    delete toWrite.apiKeyEncrypted;
    delete toWrite.apiKeyLocalEnc;
    delete toWrite.apiKey;
  }
  fs.writeFileSync(getSettingsPath(), JSON.stringify(toWrite, null, 2));
}

// --- Python execution ---

const PYTHON_TOOL = {
  name: 'run_python',
  description: 'Execute a Python code snippet. Use for calculations, data processing and plotting charts. Never use it to run OS commands or change files and settings; use run_command for that so the user can approve it. You can install pip packages first. For plots, use matplotlib and ALWAYS save to the path in the PLOT_PATH variable with plt.savefig(PLOT_PATH) - it will be displayed to the user automatically. NEVER save plots to any other filename or reference images in your response text - only use PLOT_PATH. Set show_output to true if the user should see the code and its output, false if you just need the result internally. IMPORTANT: Every package listed in "packages" MUST have a corresponding import in "code", and every third-party module imported in "code" MUST be listed in "packages". Do not request a package install without actually using the import.',
  parameters: {
    type: 'OBJECT',
    properties: {
      code: { type: 'STRING', description: 'Python code to execute' },
      packages: {
        type: 'ARRAY',
        items: { type: 'STRING' },
        description: 'Pip packages to install before running (e.g. ["numpy", "matplotlib"])',
      },
      show_output: { type: 'BOOLEAN', description: 'Whether to show code + output to the user' },
      working_directory: { type: 'STRING', description: 'Absolute path to use as the working directory. Defaults to a temp folder. Set this when the user wants to work with files in a specific location.' },
    },
    required: ['code'],
  },
};

const READ_FILE_TOOL = {
  name: 'read_file',
  description: 'Read the contents of a file at an absolute path. Returns the text content. Use for inspecting files the user asks about.',
  parameters: {
    type: 'OBJECT',
    properties: {
      path: { type: 'STRING', description: 'Absolute file path to read' },
    },
    required: ['path'],
  },
};

const WRITE_FILE_TOOL = {
  name: 'write_file',
  description: 'Create or overwrite a file with the given content. Requires user confirmation before execution. Always use absolute paths.',
  parameters: {
    type: 'OBJECT',
    properties: {
      path: { type: 'STRING', description: 'Absolute file path to write' },
      content: { type: 'STRING', description: 'File content to write' },
    },
    required: ['path', 'content'],
  },
};

const EDIT_FILE_TOOL = {
  name: 'edit_file',
  description: 'Find and replace text in an existing file. Replaces the first occurrence of old_text with new_text. Requires user confirmation.',
  parameters: {
    type: 'OBJECT',
    properties: {
      path: { type: 'STRING', description: 'Absolute file path to edit' },
      old_text: { type: 'STRING', description: 'Exact text to find in the file' },
      new_text: { type: 'STRING', description: 'Text to replace it with' },
    },
    required: ['path', 'old_text', 'new_text'],
  },
};

const DELETE_FILE_TOOL = {
  name: 'delete_file',
  description: 'Delete a file or folder by moving it to the Recycle Bin / Trash. Requires user confirmation.',
  parameters: {
    type: 'OBJECT',
    properties: {
      path: { type: 'STRING', description: 'Absolute path to file or folder to delete' },
    },
    required: ['path'],
  },
};

const GENERATE_IMAGE_TOOL = {
  name: 'generate_image',
  description: 'Generate an image from a text prompt using an image generation model. Use when the user asks you to create, draw, generate, design, or make an image, picture, illustration, icon, logo, etc. Provide a detailed prompt describing exactly what to generate.',
  parameters: {
    type: 'OBJECT',
    properties: {
      prompt: { type: 'STRING', description: 'Detailed text prompt describing the image to generate' },
    },
    required: ['prompt'],
  },
};

const RUN_COMMAND_TOOL = {
  name: 'run_command',
  description: 'Run a shell command on the user\'s computer: PowerShell on Windows, sh on macOS/Linux. Use this for every system task: installing or updating software (winget), moving/renaming/searching many files, processes, services, system settings, networking, git, npm, and anything else you would type into a terminal. The user sees the exact command and approves it before it runs. Commands run non-interactively (no prompts, no GUI input), so pass flags like -Force / --yes / --accept-package-agreements where a tool would otherwise ask.',
  parameters: {
    type: 'OBJECT',
    properties: {
      command: { type: 'STRING', description: 'The command or short script to run. Multiple lines are allowed.' },
      working_directory: { type: 'STRING', description: 'Absolute folder to run in. Defaults to the user\'s home folder.' },
      timeout_seconds: { type: 'NUMBER', description: 'Kill the command after this many seconds (default 60, max 600). Raise it for installs or long builds.' },
    },
    required: ['command'],
  },
};

const LIST_DIRECTORY_TOOL = {
  name: 'list_directory',
  description: 'List the contents of a directory. Returns names, sizes, and types (file/directory) for each entry. Use to explore the filesystem.',
  parameters: {
    type: 'OBJECT',
    properties: {
      path: { type: 'STRING', description: 'Absolute directory path to list' },
    },
    required: ['path'],
  },
};

/** Env for child processes: on Linux, drop AppImage runtime paths (APPDIR libs, etc.). */
function childProcessEnv() {
  if (process.platform !== 'linux') return process.env;
  return require('./platformAdapterLinux').cleanChildEnv(process.env);
}

function findPython() {
  const bundled = getBundledPythonExecutable();
  if (bundled) return bundled;

  const candidates = process.platform === 'win32' ? ['python', 'python3', 'py'] : ['python3', 'python'];
  for (const cmd of candidates) {
    try {
      const result = execFileSync(cmd, ['--version'], { stdio: 'pipe', timeout: 5000, env: childProcessEnv() }).toString().trim();
      if (result.startsWith('Python 3')) return cmd;
    } catch {}
  }
  return null;
}

let pythonCmd = null;

/** Packages preinstalled into the persistent Trim Python environment */
const CORE_PYTHON_PACKAGES = [
  'numpy', 'matplotlib', 'pandas', 'scipy', 'sympy', 'Pillow', 'requests',
];

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env: childProcessEnv(), ...opts }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function getPersistentVenvDir() {
  return path.join(app.getPath('userData'), 'python-venv');
}

function getPersistentVenvPython() {
  const dir = getPersistentVenvDir();
  return process.platform === 'win32'
    ? path.join(dir, 'Scripts', 'python.exe')
    : path.join(dir, 'bin', 'python');
}

function getInstalledPackagesPath() {
  return path.join(getPersistentVenvDir(), '.trim-installed.json');
}

function loadInstalledPackages() {
  try {
    const raw = fs.readFileSync(getInstalledPackagesPath(), 'utf-8');
    const list = JSON.parse(raw);
    return new Set(Array.isArray(list) ? list : []);
  } catch {
    return new Set();
  }
}

function saveInstalledPackages(set) {
  try {
    fs.mkdirSync(getPersistentVenvDir(), { recursive: true });
    fs.writeFileSync(getInstalledPackagesPath(), JSON.stringify([...set]), 'utf-8');
  } catch {}
}

let installedPackages = null;
let venvEnsurePromise = null;

function getInstalledPackages() {
  if (!installedPackages) installedPackages = loadInstalledPackages();
  return installedPackages;
}

function packageKey(name) {
  return String(name).split('[')[0].trim().toLowerCase();
}

function resetAISessionState() {
  chatHistory = null;
  turnCounter = 0;
  fileChangeLog = [];
  turnContentOffsets.clear();
}

async function ensurePersistentVenv(event) {
  const venvPy = getPersistentVenvPython();
  if (fs.existsSync(venvPy)) {
    return { dir: getPersistentVenvDir(), python: venvPy };
  }

  if (venvEnsurePromise) return venvEnsurePromise;

  venvEnsurePromise = (async () => {
    if (!pythonCmd) pythonCmd = findPython();
    if (!pythonCmd) return null;

    const venvDir = getPersistentVenvDir();
    if (event) sendStatus(event, 'Setting up Python environment...');
    await execFileAsync(pythonCmd, ['-m', 'venv', venvDir], { timeout: 120000 });

    const py = getPersistentVenvPython();
    if (event) sendStatus(event, 'Installing core Python packages...');
    await execFileAsync(py, ['-m', 'pip', 'install', '--upgrade', 'pip', '--quiet'], { timeout: 120000 });
    await execFileAsync(py, ['-m', 'pip', 'install', ...CORE_PYTHON_PACKAGES, '--quiet'], { timeout: 300000 });

    const pkgs = getInstalledPackages();
    for (const pkg of CORE_PYTHON_PACKAGES) pkgs.add(packageKey(pkg));
    saveInstalledPackages(pkgs);

    return { dir: venvDir, python: py };
  })().finally(() => {
    venvEnsurePromise = null;
  });

  return venvEnsurePromise;
}

async function installPackagesAsync(py, packages, event) {
  if (!packages || packages.length === 0) return;

  const safePackageRe = /^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\[.*\])?$/;
  const pkgs = getInstalledPackages();
  const toInstall = [];

  for (const pkg of packages) {
    if (!safePackageRe.test(pkg)) throw new Error(`Invalid package name: ${pkg}`);
    if (!pkgs.has(packageKey(pkg))) toInstall.push(pkg);
  }

  if (toInstall.length === 0) return;

  if (event) sendStatus(event, `Installing ${toInstall.join(', ')}...`);
  await execFileAsync(py, ['-m', 'pip', 'install', ...toInstall, '--quiet'], { timeout: 180000 });

  for (const pkg of toInstall) pkgs.add(packageKey(pkg));
  saveInstalledPackages(pkgs);
}

async function resetPythonEnvironment() {
  venvEnsurePromise = null;
  installedPackages = new Set();
  try { fs.rmSync(getPersistentVenvDir(), { recursive: true, force: true }); } catch {}
  cleanupOrphanedTempDirs();
  return true;
}

// Python runs in a persistent app venv when third-party packages are requested
function needsVenv(packages) {
  return packages && packages.length > 0;
}

function cleanupOrphanedTempDirs() {
  try {
    const tmpDir = os.tmpdir();
    const entries = fs.readdirSync(tmpDir);
    for (const e of entries) {
      if (e.startsWith('trim-py-')) {
        try { fs.rmSync(path.join(tmpDir, e), { recursive: true, force: true }); } catch {}
      }
    }
  } catch {}
}

async function runPythonCode(py, code, packages, plotPath, workingDir, event, signal) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-py-'));
  const scriptPath = path.join(tmpDir, 'script.py');
  let cwd = tmpDir;
  if (workingDir) {
    try { if (fs.statSync(workingDir).isDirectory()) cwd = workingDir; } catch {}
  }

  try {
    await installPackagesAsync(py, packages, event);

    const preamble = `import os as _os, warnings as _w
PLOT_PATH = ${JSON.stringify(plotPath)}
_os.environ['PLOT_PATH'] = PLOT_PATH
_w.filterwarnings('ignore', '.*non-interactive.*')
try:
    import matplotlib
    matplotlib.use('Agg')
    import matplotlib.pyplot as _plt
    _plt.show = lambda *a, **k: _plt.savefig(PLOT_PATH, dpi=150, bbox_inches='tight')
except ImportError:
    pass
`;

    fs.writeFileSync(scriptPath, preamble + code, 'utf-8');

    if (signal && signal.aborted) return { error: 'Stopped by user.' };
    const { stdout, stderr } = await execFileAsync(py, [scriptPath], {
      cwd,
      timeout: 30000,
      maxBuffer: 5 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });

    let plot = null;
    if (fs.existsSync(plotPath)) {
      const buf = fs.readFileSync(plotPath);
      plot = `data:image/png;base64,${buf.toString('base64')}`;
    }

    return {
      stdout: stdout || '',
      stderr: stderr || '',
      plot,
      error: null,
    };
  } catch (err) {
    const stdout = err.stdout || '';
    const stderr = err.stderr || err.message || '';
    let plot = null;
    if (fs.existsSync(plotPath)) {
      const buf = fs.readFileSync(plotPath);
      plot = `data:image/png;base64,${buf.toString('base64')}`;
    }
    if (plot || stdout || stderr) {
      return { stdout, stderr, plot, error: plot || stdout ? null : stderr };
    }
    return { error: stderr || 'Python execution failed.' };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { if (fs.existsSync(plotPath)) fs.unlinkSync(plotPath); } catch {}
  }
}

// --- File operation helpers ---

// Deny access to sensitive system paths from AI tool calls.
const SENSITIVE_PATTERNS_WIN = [
  /[\\/]windows[\\/]system32[\\/]config/i,
  /[\\/]\.ssh[\\/]/i,
  /[\\/]\.gnupg[\\/]/i,
  /[\\/]\.aws[\\/]/i,
  /[\\/]\.azure[\\/]/i,
  /[\\/]\.gcloud[\\/]/i,
  /[\\/]\.docker[\\/]/i,
  /[\\/]\.kube[\\/]/i,
  /[\\/]credential/i,
  /[\\/]\.env$/i,
  /[\\/]\.env\./i,
  /[\\/]\.npmrc$/i,
  /[\\/]\.netrc$/i,
  /[\\/]\.pgpass$/i,
];

const SENSITIVE_PATTERNS_UNIX = [
  /^\/etc\/shadow/i,
  /^\/etc\/passwd/i,
  /^\/etc\/sudoers/i,
  /[\\/]\.ssh[\\/]/i,
  /[\\/]\.gnupg[\\/]/i,
  /[\\/]\.aws[\\/]/i,
  /[\\/]\.azure[\\/]/i,
  /[\\/]\.gcloud[\\/]/i,
  /[\\/]\.docker[\\/]/i,
  /[\\/]\.kube[\\/]/i,
  /[\\/]credential/i,
  /[\\/]\.env$/i,
  /[\\/]\.env\./i,
  /[\\/]\.npmrc$/i,
  /[\\/]\.netrc$/i,
  /[\\/]\.pgpass$/i,
];

function isPathBlocked(filePath) {
  const resolved = path.resolve(filePath);
  const patterns = process.platform === 'win32' ? SENSITIVE_PATTERNS_WIN : SENSITIVE_PATTERNS_UNIX;
  return patterns.some(re => re.test(resolved));
}

function executeReadFile(filePath) {
  if (isPathBlocked(filePath)) {
    return { error: 'Access denied: this path is restricted for security.' };
  }
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const truncated = content.length > 50000;
    return { content: truncated ? content.slice(0, 50000) + '\n... [truncated]' : content };
  } catch (err) {
    return { error: err.message };
  }
}

function executeWriteFile(filePath, content) {
  if (isPathBlocked(filePath)) {
    return { error: 'Access denied: this path is restricted for security.' };
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf-8');
    return { success: true, path: filePath, bytesWritten: Buffer.byteLength(content) };
  } catch (err) {
    return { error: err.message };
  }
}

function executeEditFile(filePath, oldText, newText) {
  if (isPathBlocked(filePath)) {
    return { error: 'Access denied: this path is restricted for security.' };
  }
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const updated = replaceFirstLiteral(content, String(oldText ?? ''), String(newText ?? ''));
    if (updated === null || !oldText) {
      return { error: 'old_text not found in file' };
    }
    fs.writeFileSync(filePath, updated, 'utf-8');
    return { success: true, path: filePath };
  } catch (err) {
    return { error: err.message };
  }
}

async function executeDeleteFile(filePath) {
  if (isPathBlocked(filePath)) {
    return { error: 'Access denied: this path is restricted for security.' };
  }
  try {
    await shell.trashItem(filePath);
    return { success: true, path: filePath, trashedNotDeleted: true };
  } catch (err) {
    return { error: err.message };
  }
}

function executeListDirectory(dirPath) {
  if (isPathBlocked(dirPath)) {
    return { error: 'Access denied: this path is restricted for security.' };
  }
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const items = entries.slice(0, 100).map(e => {
      const fullPath = path.join(dirPath, e.name);
      let size = null;
      try {
        if (!e.isDirectory()) size = fs.statSync(fullPath).size;
      } catch {}
      return { name: e.name, type: e.isDirectory() ? 'directory' : 'file', size };
    });
    return { path: dirPath, entries: items, total: entries.length };
  } catch (err) {
    return { error: err.message };
  }
}

const MUTATING_TOOLS = new Set(['write_file', 'edit_file', 'delete_file']);

let ipcMainRef = null;

let pendingConfirmCancel = null;

function requestConfirmation(event, details) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (approved) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      ipcMainRef.removeListener(IPC.CONFIRM_ACTION_RESPONSE, onResponse);
      if (pendingConfirmCancel === cancel) pendingConfirmCancel = null;
      resolve(approved === true);
    };
    const onResponse = (_e, approved) => finish(approved);
    const cancel = () => finish(false);
    const timeout = setTimeout(cancel, 60000);

    // Only one confirmation can be pending at a time
    if (pendingConfirmCancel) pendingConfirmCancel();
    pendingConfirmCancel = cancel;
    ipcMainRef.on(IPC.CONFIRM_ACTION_RESPONSE, onResponse);

    event.sender.send(IPC.CONFIRM_ACTION, details);
  });
}

// --- AI init ---

const SYSTEM_INSTRUCTION = `You are a concise assistant inside a desktop launcher called Trim. Give short, direct answers - a few sentences max. Include all key facts but skip filler, introductions, and unnecessary detail. Use Markdown for structure (headings, lists, code fences, bold). Use bullet points for lists. Never repeat the question.

Math vs money (important):
- Math: wrap expressions in $...$ or \\(...\\) for inline, $$...$$ or \\[...\\] for display. Examples: $5$, $x$, $3\\cdot(a+b)$, $f(x)=2x$.
- Money/currency: never use paired math delimiters. Write plain text like $5, €12.50, or 5 USD. A single $ before an amount is fine; never write $5$ to mean five dollars.

You have access to these tools:

**run_command** - Run a shell command on the user's computer (PowerShell on Windows, sh on macOS/Linux). This is your main tool for getting things done on the system:
- Use it for ANY system task: installing/updating/removing software (prefer winget on Windows), bulk file operations (move, rename, copy, search, zip), processes and services, system settings and info, networking, git, npm, builds, opening apps or URLs (Start-Process).
- The user sees the exact command and approves it before it runs, so write clear, readable commands; one focused command per step is easier to approve than a giant script.
- Commands are non-interactive: add -Force, --yes, -y, --accept-package-agreements --accept-source-agreements etc. where a tool would otherwise prompt. Raise timeout_seconds for installs and long builds.
- Read the result (exit_code, stdout, stderr) and fix or explain failures.

**run_python** - Execute Python code locally for computation, data processing, plotting:
- Save plots to PLOT_PATH using plt.savefig(PLOT_PATH) - shown automatically
- NEVER save plots to other paths or reference images in text (no ![](...)  links)
- NEVER run OS commands or change the system from Python (no subprocess, os.system, shutil file moves/deletes) - use run_command so the user can approve it
- NEVER use Python for file system operations - use run_command or the file tools below
- Set show_output=true when user should see code/result, false for intermediate calculations
- Set working_directory to an absolute path when the user wants to work with files in a specific location (e.g. their Desktop). Relative paths in code will resolve from there.

**File tools** - For interacting with the user's file system:
- read_file(path) - Read file contents (no confirmation needed)
- write_file(path, content) - Create or overwrite a file (requires user approval)
- edit_file(path, old_text, new_text) - Find-and-replace in a file (requires user approval)
- delete_file(path) - Move a file or folder to Recycle Bin / Trash (requires user approval)
- list_directory(path) - List directory contents (no confirmation needed)

Always use absolute paths for file tools. The user will approve write/edit/delete before execution.

**googleSearch** - Search the web for current information.

**generate_image** - Generate an image from a text description. ALWAYS call this tool when the user asks you to create, draw, generate, design, or make an image/picture/illustration/icon/logo. Provide a detailed, descriptive prompt. The generated image will be displayed inline — do not claim you cannot generate images.`;

function getSystemInstruction(forceShowOutput) {
  const osName = platformAdapter ? platformAdapter.getOSLabel() : (process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux');
  const osLine = `\n\nEnvironment context:\n- Current operating system: ${osName}. Prefer OS-appropriate commands and paths.`;
  return forceShowOutput
    ? SYSTEM_INSTRUCTION + osLine + FORCE_CODE_ADDENDUM
    : SYSTEM_INSTRUCTION + osLine;
}

const FORCE_CODE_ADDENDUM = `\n\nIMPORTANT - Force Code mode is ON:
- Use Python code execution for ALL calculations, math, logic, comparisons, data lookups, and any verifiable task.
- Do NOT rely on LLM reasoning for math or numbers - always write and run code to get deterministic, correct results.
- Always set show_output=true so the user sees the code and its output.
- Only skip code if the question is purely conversational with no computable component.`;

const AI_TOOLS = [
  { googleSearch: {} },
  { codeExecution: {} },
  { functionDeclarations: [
    PYTHON_TOOL,
    RUN_COMMAND_TOOL,
    READ_FILE_TOOL,
    WRITE_FILE_TOOL,
    EDIT_FILE_TOOL,
    DELETE_FILE_TOOL,
    LIST_DIRECTORY_TOOL,
    GENERATE_IMAGE_TOOL,
  ] },
];

// Map text models to their image-capable counterparts
const IMAGE_MODEL_MAP = {
  'gemini-4-hydrogen': 'gemini-3.1-flash-image-preview',
  'gemini-4-neon': 'gemini-3-pro-image-preview',
  'gemini-3-flash-preview': 'gemini-3.1-flash-image-preview',
  'gemini-3.1-pro-preview': 'gemini-3-pro-image-preview',
  'gemini-2.5-flash': 'gemini-3.1-flash-image-preview',
  'gemini-2.5-pro': 'gemini-3-pro-image-preview',
};

function resolveImageModel(modelName) {
  if (IMAGE_MODEL_MAP[modelName]) return IMAGE_MODEL_MAP[modelName];
  const lower = String(modelName || '').toLowerCase();
  if (lower.includes('pro')) return 'gemini-3-pro-image-preview';
  return 'gemini-3.1-flash-image-preview';
}

function getConversationsPath() {
  return getCachePath('ai-conversations.json');
}

function loadConversationsSync() {
  try {
    const raw = fs.readFileSync(getConversationsPath(), 'utf-8');
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveConversationsSync(list) {
  try {
    fs.writeFileSync(getConversationsPath(), JSON.stringify(list), 'utf-8');
  } catch (err) {
    dbg('[AI HISTORY] Failed to save:', err.message);
  }
}

/** Strip bulky inline media from history contents so disk stays manageable */
function slimContentsForStorage(contents) {
  if (!Array.isArray(contents)) return [];
  return contents.map(msg => {
    if (!msg || !Array.isArray(msg.parts)) return msg;
    return {
      ...msg,
      parts: msg.parts.map(part => {
        if (part && part.inlineData && part.inlineData.data && part.inlineData.data.length > 8000) {
          return {
            text: `[Attached ${part.inlineData.mimeType || 'media'} omitted from history]`,
          };
        }
        return part;
      }),
    };
  });
}

function initAI(apiKey) {
  if (!apiKey) { ai = null; return; }
  const { GoogleGenAI } = require('@google/genai');
  ai = new GoogleGenAI({ apiKey });
}

// --- Send status to renderer ---

function sendStatus(event, text) {
  try {
    event.sender.send(IPC.AI_STATUS, { text });
  } catch {}
}

// --- AI query with function calling loop ---

let chatHistory = null; // { contents: [], model: string }
let turnCounter = 0; // increments per user query
// File change log: [{ turn, tool, path, before, after }]
// before/after are file contents (null = didn't exist / was deleted)
let fileChangeLog = [];
// Maps turn index → contents array length at turn start, for pruning on revert
const turnContentOffsets = new Map();

// Resolve #filepath references in query - read files and build multi-part content
function resolveFileReferences(query) {
  // Match #"C:\path with spaces\file.png" or #C:\path\file.png or #/unix/path
  const fileRefRegex = /#(?:"([^"]+)"|([A-Za-z]:[\\\/][^\s#]+|\/[^\s#]+))/g;
  const files = [];
  let match;
  while ((match = fileRefRegex.exec(query)) !== null) {
    const filePath = match[1] || match[2];
    if (!filePath) continue;
    files.push({ ref: match[0], filePath });
  }
  dbg(`[#REF RESOLVE] Found ${files.length} file refs:`, files.map(f => f.filePath));
  if (files.length === 0) return { text: query, extraParts: [] };

  let processedText = query;
  const extraParts = [];

  for (const file of files) {
    if (isPathBlocked(file.filePath)) {
      dbg(`[#REF RESOLVE] Blocked: "${file.filePath}"`);
      processedText = processedText.replace(file.ref, `[Access denied: ${path.basename(file.filePath)}]`);
      continue;
    }
    const ext = path.extname(file.filePath).toLowerCase();
    try {
      dbg(`[#REF RESOLVE] Reading "${file.filePath}" (ext=${ext})`);
      const MAX_BINARY_SIZE = 20 * 1024 * 1024; // 20 MB
      if (ext === '.pdf') {
        const stat = fs.statSync(file.filePath);
        if (stat.size > MAX_BINARY_SIZE) {
          processedText = processedText.replace(file.ref, `[File too large: ${path.basename(file.filePath)} (${Math.round(stat.size / 1024 / 1024)}MB, limit 20MB)]`);
          continue;
        }
        const buf = fs.readFileSync(file.filePath);
        extraParts.push({
          inlineData: { mimeType: 'application/pdf', data: buf.toString('base64') },
        });
        processedText = processedText.replace(file.ref, `[Attached: ${path.basename(file.filePath)}]`);
      } else if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
        const stat = fs.statSync(file.filePath);
        if (stat.size > MAX_BINARY_SIZE) {
          processedText = processedText.replace(file.ref, `[File too large: ${path.basename(file.filePath)} (${Math.round(stat.size / 1024 / 1024)}MB, limit 20MB)]`);
          continue;
        }
        const buf = fs.readFileSync(file.filePath);
        const mime = `image/${ext === '.jpg' ? 'jpeg' : ext.slice(1)}`;
        extraParts.push({
          inlineData: { mimeType: mime, data: buf.toString('base64') },
        });
        processedText = processedText.replace(file.ref, `[Attached image: ${path.basename(file.filePath)}]`);
      } else {
        // Text file - inline the start (never load the whole file; refuse binaries)
        const name = path.basename(file.filePath);
        const preview = readTextPreview(file.filePath, 50000);
        if (preview.binary) {
          processedText = processedText.replace(file.ref, () => `[Binary file not attached: ${name} (only text, PDF and image files can be attached)]`);
          continue;
        }
        processedText = processedText.replace(file.ref, () => `[File: ${name}]`);
        const note = preview.truncated ? '\n... [truncated: only the first part of the file is included]' : '';
        processedText += `\n\n--- Contents of ${file.filePath} ---\n${preview.text}${note}\n--- End of file ---`;
      }
    } catch (err) {
      dbg(`[#REF RESOLVE] Error reading "${file.filePath}":`, err.message);
      processedText = processedText.replace(file.ref, `[File not found: ${file.filePath}]`);
    }
  }

  return { text: processedText, extraParts };
}

let activeQueryId = 0;
let activeAbortController = null;

/** Cancel the in-flight AI query (HTTP request, running Python, pending confirmation). */
function abortActiveAIQuery() {
  activeQueryId++;
  if (activeAbortController) {
    try { activeAbortController.abort(); } catch {}
    activeAbortController = null;
  }
  if (pendingConfirmCancel) pendingConfirmCancel();
  return true;
}

async function handleAIQuery(event, query, usePro, forceShowOutput, followUp, pastedImages) {
  // A new query supersedes any older one still in flight
  if (activeAbortController) {
    try { activeAbortController.abort(); } catch {}
  }
  const queryId = ++activeQueryId;
  const controller = new AbortController();
  activeAbortController = controller;
  const isAborted = () => queryId !== activeQueryId || controller.signal.aborted;
  const currentTurn = ++turnCounter;

  if (!ai) {
    return { error: 'No API key configured. Use /settings to add your Gemini API key.' };
  }

  const settings = loadSettingsSync();
  const modelName = usePro
    ? (settings.modelPro || DEFAULTS.modelPro)
    : (settings.model || DEFAULTS.model);

  sendStatus(event, usePro ? 'Asking Gemini Pro...' : 'Asking Gemini...');

  try {
    // Resolve #file references in the query
    const { text: resolvedQuery, extraParts } = resolveFileReferences(query);

    // Build contents: continue existing conversation or start fresh
    const userParts = [{ text: resolvedQuery }, ...extraParts];

    // Add pasted images (supports multiple clipboard pastes)
    if (Array.isArray(pastedImages) && pastedImages.length > 0) {
      let attached = 0;
      for (const img of pastedImages) {
        if (img.dataUri && img.mimeType) {
          const base64 = img.dataUri.replace(/^data:[^;]+;base64,/, '');
          userParts.push({ inlineData: { mimeType: img.mimeType, data: base64 } });
          attached++;
        }
      }
      if (attached > 0) {
        const label = attached === 1
          ? '[Pasted image attached]'
          : `[${attached} pasted images attached]`;
        userParts[0] = { text: resolvedQuery + '\n\n' + label };
      }
    }
    let contents;
    if (followUp && chatHistory && chatHistory.model === modelName) {
      contents = [...chatHistory.contents, { role: 'user', parts: userParts }];
    } else {
      contents = [{ role: 'user', parts: userParts }];
      turnContentOffsets.clear();
    }

    // Record where this turn starts in the contents array (before the new user message)
    turnContentOffsets.set(currentTurn, contents.length - 1);

    // Conditionally add force-code instruction
    const sysInstruction = getSystemInstruction(forceShowOutput);

    const codeOutputs = [];
    const generatedImages = []; // Images generated natively by the model
    const MAX_ROUNDS = 10;
    let round = 0;

    // eslint-disable-next-line no-constant-condition
    while (true) {
    while (round < MAX_ROUNDS) {
      // Bail out if a newer query has started or the user stopped this one
      if (isAborted()) {
        return { error: '__aborted__' };
      }

      const response = await ai.models.generateContent({
        model: modelName,
        contents,
        config: {
          tools: AI_TOOLS,
          systemInstruction: sysInstruction,
          abortSignal: controller.signal,
          toolConfig: {
            includeServerSideToolInvocations: true,
          },
        },
      });
      if (isAborted()) return { error: '__aborted__' };

      const candidate = response.candidates?.[0];
      const functionCalls = response.functionCalls;

      if (functionCalls && functionCalls.length > 0) {
        // Append model turn to history
        if (candidate?.content) {
          contents.push(candidate.content);
        } else {
          contents.push({
            role: 'model',
            parts: functionCalls.map(fc => ({
              functionCall: { name: fc.name, args: fc.args || {}, id: fc.id },
            })),
          });
        }

        const responseParts = [];
        for (const fc of functionCalls) {
          if (fc.name === 'run_python') {
            const code = fc.args?.code || '';
            const packages = fc.args?.packages || [];
            const showOutput = forceShowOutput || fc.args?.show_output !== false;
            const workingDir = fc.args?.working_directory || null;

            // Persistent app venv for third-party packages; bundled/system Python for stdlib-only
            let py;
            if (needsVenv(packages)) {
              const env = await ensurePersistentVenv(event);
              if (!env) {
                responseParts.push({
                  functionResponse: {
                    name: 'run_python',
                    response: { result: { error: 'Python 3 not found.' } },
                    id: fc.id,
                  },
                });
                continue;
              }
              py = env.python;
            } else {
              if (!pythonCmd) pythonCmd = findPython();
              if (!pythonCmd) {
                responseParts.push({
                  functionResponse: {
                    name: 'run_python',
                    response: { result: { error: 'Python 3 not found.' } },
                    id: fc.id,
                  },
                });
                continue;
              }
              py = pythonCmd;
            }

            sendStatus(event, 'Running Python code...');

            const plotPath = path.join(os.tmpdir(), `trim-plot-${Date.now()}.png`);
            const pyResult = await runPythonCode(py, code, packages, plotPath, workingDir, event, controller.signal);
            if (isAborted()) return { error: '__aborted__' };

            if (showOutput) {
              codeOutputs.push({
                code,
                stdout: pyResult.stdout || null,
                error: pyResult.error || null,
                plot: pyResult.plot || null,
              });
            } else if (pyResult.plot) {
              // Always show plots even if AI chose show_output=false
              codeOutputs.push({
                code: null,
                stdout: null,
                error: null,
                plot: pyResult.plot,
              });
            }

            sendStatus(event, 'Analyzing results...');

            responseParts.push({
              functionResponse: {
                name: 'run_python',
                response: {
                  result: {
                    stdout: pyResult.stdout || '',
                    error: pyResult.error || '',
                    has_plot: !!pyResult.plot,
                  },
                },
                id: fc.id,
              },
            });
          } else if (fc.name === 'run_command') {
            const command = String(fc.args?.command || '');
            const requestedDir = fc.args?.working_directory ? String(fc.args.working_directory) : '';
            const cwd = requestedDir || os.homedir();
            const shell = shellLabel();
            let result;
            if (!command.trim()) {
              result = { error: 'Missing command.' };
            } else if (requestedDir && !(fs.existsSync(cwd) && fs.statSync(cwd).isDirectory())) {
              result = { error: `working_directory does not exist: ${cwd}` };
            } else {
              sendStatus(event, 'Waiting for approval...');
              const approved = await requestConfirmation(event, {
                tool: 'run_command', command, cwd, shell,
                timeoutSeconds: clampTimeout(fc.args?.timeout_seconds) / 1000,
              });
              if (isAborted()) return { error: '__aborted__' };
              if (!approved) {
                result = { error: 'User denied this command.' };
              } else {
                sendStatus(event, 'Running command...');
                try {
                  result = await runCommand(command, { cwd, timeoutSeconds: fc.args?.timeout_seconds, signal: controller.signal });
                } catch (err) {
                  result = { error: `Could not start ${shell}: ${err.message}` };
                }
                if (isAborted()) return { error: '__aborted__' };
                if (result.timed_out) result.note = 'The command was killed after reaching its timeout.';
                // The user approved it, so always show what ran and what came back
                const failed = result.error || result.timed_out || (result.exit_code !== 0 && result.exit_code !== null);
                const shown = [result.stdout, !failed ? result.stderr : ''].filter(Boolean).join('\n');
                const errText = result.error
                  || [failed ? result.stderr : '', result.timed_out ? '[Timed out]' : '', (!result.timed_out && result.exit_code) ? `[Exit code ${result.exit_code}]` : '']
                    .filter(Boolean).join('\n');
                codeOutputs.push({ code: command, lang: process.platform === 'win32' ? 'powershell' : 'bash', label: shell, stdout: shown || null, error: errText || null, plot: null });
              }
            }
            sendStatus(event, 'Analyzing results...');
            responseParts.push({
              functionResponse: { name: 'run_command', response: { result }, id: fc.id },
            });
          } else if (fc.name === 'read_file') {
            sendStatus(event, 'Reading file...');
            const result = executeReadFile(fc.args.path);
            responseParts.push({
              functionResponse: { name: 'read_file', response: { result }, id: fc.id },
            });
          } else if (fc.name === 'list_directory') {
            sendStatus(event, 'Listing directory...');
            const result = executeListDirectory(fc.args.path);
            responseParts.push({
              functionResponse: { name: 'list_directory', response: { result }, id: fc.id },
            });
          } else if (MUTATING_TOOLS.has(fc.name)) {
            // Build confirmation details
            const details = { tool: fc.name, path: fc.args.path };
            if (fc.name === 'write_file') {
              const content = fc.args.content || '';
              details.contentPreview = content.slice(0, 500);
              details.contentLength = content.length;
            } else if (fc.name === 'edit_file') {
              details.oldText = (fc.args.old_text || '').slice(0, 300);
              details.newText = (fc.args.new_text || '').slice(0, 300);
            } else if (fc.name === 'delete_file') {
              try { details.isDirectory = fs.statSync(fc.args.path).isDirectory(); }
              catch { details.isDirectory = false; }
            }

            sendStatus(event, 'Waiting for approval...');
            const approved = await requestConfirmation(event, details);
            if (isAborted()) return { error: '__aborted__' };

            let result;
            if (approved) {
              // Byte-exact snapshot before mutation for revert support
              const snapshot = snapshotPath(fc.args.path);

              sendStatus(event, `Executing ${fc.name.replace(/_/g, ' ')}...`);
              if (fc.name === 'write_file') {
                result = executeWriteFile(fc.args.path, fc.args.content || '');
              } else if (fc.name === 'edit_file') {
                result = executeEditFile(fc.args.path, fc.args.old_text, fc.args.new_text);
              } else if (fc.name === 'delete_file') {
                result = await executeDeleteFile(fc.args.path);
              }

              // Record change for revert if it succeeded
              if (result && result.success) {
                fileChangeLog.push({ turn: currentTurn, tool: fc.name, path: fc.args.path, ...snapshot });
              }
            } else {
              result = { error: 'User denied this operation.' };
            }

            sendStatus(event, 'Analyzing results...');
            responseParts.push({
              functionResponse: { name: fc.name, response: { result }, id: fc.id },
            });
          } else if (fc.name === 'generate_image') {
            sendStatus(event, 'Generating image...');
            const imageModel = resolveImageModel(modelName);
            try {
              const promptText = (fc.args && fc.args.prompt) ? String(fc.args.prompt) : '';
              if (!promptText.trim()) {
                responseParts.push({
                  functionResponse: {
                    name: 'generate_image',
                    response: { result: { error: 'Missing image prompt.' } },
                    id: fc.id,
                  },
                });
                continue;
              }
              // Image models are often overloaded (503 "high demand"): retry once, then try the
              // other image model before giving up.
              const fallbackModel = imageModel.includes('pro') ? 'gemini-3.1-flash-image-preview' : 'gemini-3-pro-image-preview';
              const attempts = [imageModel, imageModel, fallbackModel];
              let imgResponse;
              let usedModel = imageModel;
              for (let i = 0; i < attempts.length; i++) {
                usedModel = attempts[i];
                try {
                  // Gemini image models require TEXT+IMAGE modalities (IMAGE-only fails)
                  imgResponse = await ai.models.generateContent({
                    model: usedModel,
                    contents: [{ role: 'user', parts: [{ text: promptText }] }],
                    config: {
                      responseModalities: ['TEXT', 'IMAGE'],
                      abortSignal: controller.signal,
                    },
                  });
                  break;
                } catch (attemptErr) {
                  if (isAborted() || !isRetryableAIError(attemptErr) || i === attempts.length - 1) throw attemptErr;
                  logAIEvent('image_retry', { model: usedModel, attempt: i + 1, error: describeError(attemptErr) });
                  sendStatus(event, i === 0 ? 'Image model busy, retrying...' : 'Trying another image model...');
                  if (i === 0) await new Promise(r => setTimeout(r, 2000));
                }
              }
              const imgCandidate = imgResponse.candidates?.[0];
              const imgParts = imgCandidate?.content?.parts || [];
              let imageGenerated = false;
              let imageNote = '';
              for (const imgPart of imgParts) {
                if (imgPart.thought) continue;
                if (imgPart.inlineData) {
                  const mime = imgPart.inlineData.mimeType || 'image/png';
                  const data = imgPart.inlineData.data;
                  if (data && mime.startsWith('image/')) {
                    const dataUri = `data:${mime};base64,${data}`;
                    generatedImages.push({ dataUri, mimeType: mime });
                    imageGenerated = true;
                  }
                } else if (imgPart.text && !imageNote) {
                  imageNote = String(imgPart.text).slice(0, 200);
                }
              }
              responseParts.push({
                functionResponse: {
                  name: 'generate_image',
                  response: {
                    result: imageGenerated
                      ? { success: true, model: usedModel, note: 'The image is already displayed to the user. Reply with at most one short sentence; do not repeat the prompt or output JSON.' }
                      : { error: imageNote || `No image was generated by ${usedModel}.` },
                  },
                  id: fc.id,
                },
              });
            } catch (imgErr) {
              dbg('[IMAGE GEN]', imgErr);
              if (!isAborted()) logAIEvent('image_error', { model: imageModel, error: describeError(imgErr) });
              responseParts.push({
                functionResponse: {
                  name: 'generate_image',
                  response: { result: { error: `Image generation failed: ${imgErr.message || 'Unknown error'}` } },
                  id: fc.id,
                },
              });
            }
          }
        }

        // Send function responses back
        contents.push({ role: 'user', parts: responseParts });
        round++;
      } else {
        // Final response - extract text, sources, and any codeExecution inline results
        let text = response.text || '';
        const grounding = candidate?.groundingMetadata;
        const sources = grounding?.groundingChunks
          ?.filter(c => c.web)
          .map(c => ({ title: c.web.title, uri: c.web.uri })) || [];

        // Extract inline codeExecution results (server-side code + plots)
        // and any inline images from responses
        const parts = candidate?.content?.parts || [];
        let currentCode = null;
        let currentOutput = null;
        for (const part of parts) {
          // Skip thought parts (thinking model internals)
          if (part.thought) continue;

          if (part.executableCode && part.executableCode.code) {
            // New code block - flush any previous one
            if (currentCode) {
              codeOutputs.push({ code: currentCode, stdout: currentOutput, error: null, plot: null });
            }
            currentCode = part.executableCode.code;
            currentOutput = null;
          }
          if (part.codeExecutionResult) {
            currentOutput = part.codeExecutionResult.output || null;
          }
          if (part.inlineData && part.inlineData.mimeType && part.inlineData.mimeType.startsWith('image/')) {
            const dataUri = `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`;
            // If there's a preceding code block, this image is a code execution plot
            if (currentCode) {
              codeOutputs.push({ code: currentCode, stdout: currentOutput, error: null, plot: dataUri });
              currentCode = null;
              currentOutput = null;
            } else {
              // Native model-generated image (text-to-image / image generation)
              generatedImages.push({ dataUri, mimeType: part.inlineData.mimeType });
            }
          }
        }
        // Flush remaining code block without a plot
        if (currentCode || currentOutput) {
          codeOutputs.push({ code: currentCode, stdout: currentOutput, error: null, plot: null });
        }

        text = sanitizeAIResponseText(text, { hasGeneratedImages: generatedImages.length > 0 });

        // An answer with nothing to show (blocked prompt, safety stop, token limit) looks like
        // "it doesn't work" to the user; record why
        if (!text && codeOutputs.length === 0 && generatedImages.length === 0) {
          logAIEvent('empty_answer', {
            model: modelName,
            finishReason: candidate?.finishReason || null,
            finishMessage: candidate?.finishMessage || null,
            blockReason: response.promptFeedback?.blockReason || null,
            hasCandidate: !!candidate,
          });
          const reason = response.promptFeedback?.blockReason || candidate?.finishReason;
          text = `_Gemini returned no answer${reason ? ` (${String(reason).toLowerCase().replace(/_/g, ' ')})` : ''}. Try again or rephrase._`;
        }

        // Save conversation history for follow-ups
        if (candidate?.content) {
          contents.push(candidate.content);
        } else if (text) {
          contents.push({ role: 'model', parts: [{ text }] });
        }
        chatHistory = { contents, model: modelName };

        const hadFileChanges = fileChangeLog.some(c => c.turn === currentTurn);
        return { text, sources, codeOutputs, generatedImages, turnIndex: currentTurn, hadFileChanges };
      }
    }

    // Reached round limit; ask user whether to keep going
    sendStatus(event, 'Waiting for approval...');
    const keepGoing = await requestConfirmation(event, { tool: 'continue_processing', roundsUsed: round });
    if (isAborted()) return { error: '__aborted__' };
    if (!keepGoing) {
      const stopText = 'Stopped after ' + round + ' rounds.';
      // Keep the turn (tool calls, results, file changes) in memory so follow-ups know what happened
      contents.push({ role: 'model', parts: [{ text: `${stopText} The user chose to stop here before I finished.` }] });
      chatHistory = { contents, model: modelName };
      const hadFileChanges = fileChangeLog.some(c => c.turn === currentTurn);
      return { text: stopText, sources: [], codeOutputs, generatedImages, turnIndex: currentTurn, hadFileChanges };
    }
    round = 0; // reset and continue the outer loop
    } // end outer while
  } catch (err) {
    if (isAborted() || (err && err.name === 'AbortError')) return { error: '__aborted__' };
    logAIEvent('query_error', { model: modelName, mode: usePro ? 'ai_pro' : 'ai', followUp: !!followUp, error: describeError(err) });
    return { error: friendlyError(err) };
  } finally {
    if (activeAbortController === controller) activeAbortController = null;
  }
}

/** Remove tool-call / grounding blobs Gemini sometimes leaks into visible text */
function sanitizeAIResponseText(text, { hasGeneratedImages = false } = {}) {
  if (!text) return '';

  // Fenced or inline generate_image JSON
  text = text.replace(/```(?:json)?\s*\{[^`]*?generate_image[^`]*?\}\s*```/gi, '').trim();
  text = text.replace(/\{[^{}]*"generate_image"[^{}]*\}/gi, '').trim();

  // Unquoted metadata blobs, e.g. {true: true,url:https://images.google.com/...}
  text = text.replace(/\{[^{}]*\burl\s*:\s*https?:\/\/[^\s}]+[^}]*\}/gi, '').trim();

  // When we already rendered a generated image, drop image-search URLs the model cites
  if (hasGeneratedImages) {
    // The model sometimes echoes its image prompt as JSON, e.g. {"image_description": "..."}.
    // Drop any paragraph (fenced or bare) that is nothing but a JSON object.
    const isJsonObject = (s) => {
      try { const v = JSON.parse(s); return !!v && typeof v === 'object' && !Array.isArray(v); } catch { return false; }
    };
    text = text.replace(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/gi, (m, body) => (isJsonObject(body) ? '' : m));
    text = text.split(/\n\s*\n/).filter(p => !isJsonObject(p.trim())).join('\n\n').trim();
    text = text.replace(/https?:\/\/(?:www\.)?images\.google\.com\/search[^\s)>\]}"']*/gi, '').trim();
  }

  // Collapse extra blank lines left after stripping
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function friendlyError(err) {
  const msg = (err.message || '').toLowerCase();
  if (msg.includes('fetch failed') || msg.includes('enotfound') || msg.includes('enetunreach') || msg.includes('etimedout'))
    return 'No internet connection - check your network and try again.';
  if (msg.includes('api key') || msg.includes('401') || msg.includes('403'))
    return 'Invalid API key. Check your key in /settings.';
  if (msg.includes('429') || msg.includes('rate') || msg.includes('quota'))
    return 'Rate limited - wait a moment and try again.';
  if (msg.includes('500') || msg.includes('503') || msg.includes('unavailable'))
    return 'Gemini is temporarily unavailable. Try again shortly.';
  return err.message || 'Something went wrong.';
}

function normalizePathKey(p) {
  return path.resolve(p).toLowerCase();
}

function computeFileSearchScore(entry, queryLower, depthHint = 99) {
  const name = (entry.name || '').toLowerCase();
  const fullPath = (entry.path || '').toLowerCase();
  let score = 0;

  if (name === queryLower) score = 1200;
  else if (name.startsWith(queryLower)) score = 1000;
  else if (name.includes(queryLower)) score = 780;
  else if (fullPath.includes(queryLower)) score = 520;
  else return 0;

  if (entry.isDirectory) score += 60;
  const depthBonus = Math.max(0, 140 - (depthHint * 20));
  score += depthBonus;

  return score;
}

function rankAndTrim(candidateMap, limit = 20) {
  return [...candidateMap.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(v => v.entry);
}

function addOrUpgradeCandidate(candidateMap, entry, score) {
  if (score <= 0) return false;
  const key = normalizePathKey(entry.path);
  const existing = candidateMap.get(key);
  if (!existing || score > existing.score) {
    candidateMap.set(key, { entry, score });
    return true;
  }
  return false;
}

function createEntry(name, fullPath, isDirectory) {
  return { name, path: fullPath, isDirectory: !!isDirectory };
}

function collectFromCache(queryLower, settings, candidateMap) {
  for (const cached of fileSearchCache.values()) {
    const entry = createEntry(cached.name, cached.path, false);
    const score = computeFileSearchScore(entry, queryLower, cached.minDepth || 99);
    if (score > 0) addOrUpgradeCandidate(candidateMap, entry, score + 80);
  }
}

function quickExistenceCheck(entries, candidateMap, sender, requestId, query) {
  const targets = entries.filter(e => !e.isDirectory).map(e => e.path);
  if (targets.length === 0) return;

  let idx = 0;
  const missing = [];

  const tick = () => {
    const BATCH = 16;
    const end = Math.min(idx + BATCH, targets.length);
    for (; idx < end; idx++) {
      const p = targets[idx];
      if (!fs.existsSync(p)) missing.push(p);
    }

    if (idx < targets.length) {
      setImmediate(tick);
      return;
    }

    if (missing.length === 0) return;

    let changed = false;
    for (const p of missing) {
      const key = normalizePathKey(p);
      if (candidateMap.delete(key)) changed = true;
      if (fileSearchCache.delete(p)) changed = true;
    }
    if (changed) {
      scheduleFileSearchCacheSave();
      const active = activeFolderRequests.get(sender.id);
      if (active === requestId && !sender.isDestroyed()) {
        sender.send(IPC.SEARCH_FOLDERS_UPDATE, {
          requestId,
          query,
          results: rankAndTrim(candidateMap, 20),
        });
      }
    }
  };

  setImmediate(tick);
}

function collectShallowMatches(queryLower, roots, candidateMap, settings) {
  const MAX_DIRS = 180;
  const MAX_DEPTH = 1;
  const BATCH = 12; // yield to event loop every N directories
  const queue = roots
    .filter(r => fs.existsSync(r))
    .map(r => ({ dir: r, depth: 0 }));

  let visited = 0;

  return new Promise(resolve => {
    const tick = () => {
      let processed = 0;
      while (queue.length > 0 && visited < MAX_DIRS && processed < BATCH) {
        const { dir, depth } = queue.shift();
        visited += 1;
        processed += 1;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch { continue; }

        for (const e of entries) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          // Skip macOS directories that are huge and rarely useful for search
          if (process.platform === 'darwin' && MACOS_SKIP_DIRS.has(e.name)) continue;
          const fullPath = path.join(dir, e.name);
          const entry = createEntry(e.name, fullPath, e.isDirectory());
          const score = computeFileSearchScore(entry, queryLower, depth);
          if (score > 0) addOrUpgradeCandidate(candidateMap, entry, score);
          if (!e.isDirectory()) upsertFileSearchCache(entry, depth, settings);
          if (e.isDirectory() && depth < MAX_DEPTH) {
            queue.push({ dir: fullPath, depth: depth + 1 });
          }
        }
      }

      if (queue.length === 0 || visited >= MAX_DIRS) {
        resolve();
      } else {
        setImmediate(tick);
      }
    };
    tick();
  });
}

function streamDeepMatches(queryLower, roots, candidateMap, settings, sender, requestId, query) {
  const MAX_DEPTH = 5;
  const BATCH_DIRS = 18;
  const queue = roots
    .filter(r => fs.existsSync(r))
    .map(r => ({ dir: r, depth: 0 }));

  let scanned = 0;
  let changedSinceLastEmit = false;
  let emitCounter = 0;
  let lastFingerprint = rankAndTrim(candidateMap, 20).map(v => v.path).join('|');

  const emitIfChanged = () => {
    const top = rankAndTrim(candidateMap, 20);
    const fingerprint = top.map(v => v.path).join('|');
    if (fingerprint === lastFingerprint) return;
    lastFingerprint = fingerprint;
    if (!sender.isDestroyed()) {
      dbg(`[SEARCH_FOLDERS DEEP] Emitting update: ${top.length} results, scanned=${scanned}`);
      sender.send(IPC.SEARCH_FOLDERS_UPDATE, { requestId, query, results: top });
    }
  };

  const tick = () => {
    const active = activeFolderRequests.get(sender.id);
    if (active !== requestId || sender.isDestroyed()) return;

    let processed = 0;
    while (queue.length > 0 && processed < BATCH_DIRS) {
      const { dir, depth } = queue.shift();
      processed += 1;
      scanned += 1;

      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { continue; }

      for (const e of entries) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        if (process.platform === 'darwin' && MACOS_SKIP_DIRS.has(e.name)) continue;
        const fullPath = path.join(dir, e.name);
        const entry = createEntry(e.name, fullPath, e.isDirectory());
        const score = computeFileSearchScore(entry, queryLower, depth);
        if (score > 0 && addOrUpgradeCandidate(candidateMap, entry, score)) {
          changedSinceLastEmit = true;
        }
        if (!e.isDirectory()) upsertFileSearchCache(entry, depth, settings);
        if (e.isDirectory() && depth < MAX_DEPTH) {
          queue.push({ dir: fullPath, depth: depth + 1 });
        }
      }
    }

    emitCounter += 1;
    if (changedSinceLastEmit && (emitCounter % 4 === 0 || queue.length === 0)) {
      changedSinceLastEmit = false;
      emitIfChanged();
    }

    // Hard stop keeps deep scan bounded while still materially improving results.
    if (queue.length === 0 || scanned > 1600) {
      emitIfChanged();
      return;
    }

    setImmediate(tick);
  };

  setImmediate(tick);
}

// --- Register all IPC handlers ---

// --- Calculator math engine (SymPy worker) ---

let casEngine = null;

function getCasEngine() {
  if (casEngine) return casEngine;
  const { CasEngine } = require('./casEngine');
  casEngine = new CasEngine({
    findPython: () => {
      if (!pythonCmd) pythonCmd = findPython();
      return pythonCmd;
    },
    libDir: path.join(app.getPath('userData'), 'cas-lib'),
    workDir: path.join(app.getPath('userData'), 'cas'),
    worksheetFile: path.join(app.getPath('userData'), 'cas-worksheet.json'),
    env: childProcessEnv(),
    onStatus: (status) => {
      const { BrowserWindow } = require('electron');
      for (const win of BrowserWindow.getAllWindows()) {
        try { win.webContents.send(IPC.CAS_STATUS, status); } catch { /* window closing */ }
      }
    },
  });
  return casEngine;
}

function stopCasEngine() {
  if (casEngine) casEngine.stop();
}

function registerHandlers(ipcMain) {
  ipcMainRef = ipcMain;
  initAILog(path.join(app.getPath('userData'), 'logs'));

  ipcMain.handle(IPC.CAS_EVAL, async (_e, input, commit) => getCasEngine().evaluate(String(input ?? ''), { commit: !!commit }));
  ipcMain.handle(IPC.CAS_RESET, async () => getCasEngine().reset());
  ipcMain.handle(IPC.CAS_WORKSHEET, async () => getCasEngine().getWorksheet());
  ipcMain.handle(IPC.CAS_COMMIT, async (_e, input, index) => getCasEngine().commitRow(String(input ?? ''), Number.isInteger(index) ? index : null));
  ipcMain.handle(IPC.CAS_DELETE_ROW, async (_e, index) => getCasEngine().deleteRow(Number(index)));
  ipcMain.handle(IPC.CAS_STATUS, async () => getCasEngine().getStatus());
  // Warm the engine in the background so the first c: query doesn't wait for SymPy to load
  setTimeout(() => { getCasEngine().start().catch(() => {}); }, 2000);
  platformAdapter = createPlatformAdapter({
    app,
    fs,
    path,
    os,
    shell,
    nativeImage,
    runPowerShell,
    getScriptsPath,
  });

  const settings = loadSettingsSync();
  if (settings.apiKey) initAI(settings.apiKey);
  applyAutoStart(settings.autoStart !== false);

  // Load persistent caches
  loadIconCache();
  loadAppCache();
  loadUsageData();
  loadFileSearchCache();

  // Clean up any orphaned temp dirs from previous crashes
  cleanupOrphanedTempDirs();

  // Background-refresh app list (serves cached data instantly, updates in background)
  function refreshAppList() {
    platformAdapter.listApps().then(fresh => {
      if (Array.isArray(fresh) && fresh.length > 0) {
        appCache = fresh;
        saveAppCache();
      }
    }).catch(() => {});
  }
  setImmediate(refreshAppList);

  ipcMain.handle(IPC.SEARCH_APPS, async () => {
    if (appCache) return appCache;
    try {
      appCache = await platformAdapter.listApps();
      saveAppCache();
    } catch {
      appCache = [];
    }
    return appCache;
  });

  ipcMain.handle(IPC.GET_USAGE, async () => {
    return usageData;
  });

  ipcMain.handle(IPC.GET_ICON, async (_e, filePath) => {
    if (iconCache.has(filePath)) return iconCache.get(filePath);

    // Image files (UWP icons) - read directly
    const ext = path.extname(filePath).toLowerCase();
    if (['.png', '.jpg', '.jpeg', '.bmp', '.ico', '.webp', '.gif', '.icns'].includes(ext)) {
      try {
        const buf = fs.readFileSync(filePath);
        const mime = ext === '.ico' ? 'image/x-icon'
          : ext === '.bmp' ? 'image/bmp'
            : ext === '.icns' ? 'image/icns'
              : `image/${ext === '.jpg' ? 'jpeg' : ext.slice(1)}`;
        const dataUri = platformAdapter.toDataUriFromBuffer(buf, mime);
        iconCache.set(filePath, dataUri);
        scheduleIconCacheSave();
        return dataUri;
      } catch {
        iconCache.set(filePath, null);
        return null;
      }
    }

    try {
      const dataUri = await platformAdapter.getPlatformIconDataUri(filePath);
      iconCache.set(filePath, dataUri);
      if (dataUri) scheduleIconCacheSave();
      return dataUri;
    } catch {
      iconCache.set(filePath, null);
      return null;
    }
  });

  ipcMain.handle(IPC.OPEN_APP, async (_e, appPath, appName) => {
    try {
      if (appName) recordAppLaunch(appName);
      await platformAdapter.openApp(appPath);
    } catch (err) {
      console.error('Failed to open app:', err);
    }
  });

  ipcMain.handle(IPC.AI_QUERY, async (event, query, usePro, forceShowOutput, followUp, pastedImages) => {
    return handleAIQuery(event, query, usePro, forceShowOutput, followUp, pastedImages);
  });

  ipcMain.handle(IPC.AI_ABORT, async () => abortActiveAIQuery());

  ipcMain.handle('trim:copy-text', async (_e, text) => {
    try {
      require('electron').clipboard.writeText(String(text ?? ''));
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('trim:copy-image', async (_e, dataUri) => {
    try {
      const { nativeImage, clipboard } = require('electron');
      const img = nativeImage.createFromDataURL(dataUri);
      clipboard.writeImage(img);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('trim:read-clipboard-image', async () => {
    try {
      const { nativeImage, clipboard } = require('electron');
      const img = clipboard.readImage();
      if (img.isEmpty()) return null;
      const pngBuffer = img.toPNG();
      const dataUri = `data:image/png;base64,${pngBuffer.toString('base64')}`;
      return { dataUri, mimeType: 'image/png' };
    } catch {
      return null;
    }
  });

  ipcMain.handle(IPC.SEARCH_FOLDERS, async (_e, query) => {
    try {
      const sender = _e.sender;
      const requestId = ++folderSearchRequestSeq;
      activeFolderRequests.set(sender.id, requestId);

      const cleanQuery = (query || '').trim();
      dbg(`[SEARCH_FOLDERS] query="${cleanQuery}", reqId=${requestId}`);
      if (!cleanQuery) {
        return { requestId, results: [] };
      }

      const settings = loadSettingsSync();
      const queryLower = cleanQuery.toLowerCase();
      const hasPathSep = cleanQuery.includes('/') || cleanQuery.includes('\\');
      const hasDrive = /^[a-zA-Z]:/.test(cleanQuery);

      if (hasPathSep || hasDrive) {
        // Direct path mode: list specific directory
        dbg(`[SEARCH_FOLDERS] Direct path mode (pathSep=${hasPathSep}, drive=${hasDrive})`);
        let expanded = cleanQuery;
        if (expanded === '~' || /^~[\\/]/.test(expanded)) expanded = path.join(os.homedir(), expanded.slice(1));
        if (/^[a-zA-Z]:$/.test(expanded)) expanded += path.sep; // "C:" → drive root
        const searchPath = path.isAbsolute(expanded) ? expanded : path.join(os.homedir(), expanded);
        // "dir/" lists the folder's contents; "dir/na" filters entries of dir by "na"
        const endsWithSep = /[\\/]$/.test(cleanQuery) || /^[a-zA-Z]:$/.test(cleanQuery);
        const dir = endsWithSep ? searchPath : path.dirname(searchPath);
        const pattern = endsWithSep ? '' : path.basename(searchPath).toLowerCase();

        if (!fs.existsSync(dir)) {
          dbg(`[SEARCH_FOLDERS] Dir not found: "${dir}"`);
          return { requestId, results: [] };
        }

        const entries = fs.readdirSync(dir, { withFileTypes: true });
        const results = entries
          .filter(e => e.name.toLowerCase().includes(pattern || ''))
          .slice(0, 20)
          .map(e => ({
            name: e.name,
            path: path.join(dir, e.name),
            isDirectory: e.isDirectory(),
          }));

        for (const entry of results) upsertFileSearchCache(entry, 0, settings);
        dbg(`[SEARCH_FOLDERS] Direct path: ${results.length} results in "${dir}"`);
        return { requestId, results };
      }

      // Recursive search mode: search common locations
      const pattern = queryLower;
      if (!pattern) return { requestId, results: [] };

      const roots = platformAdapter.getSearchRoots(settings);

      const seen = new Set();
      const uniqueRoots = roots.filter(r => {
        const norm = path.resolve(r).toLowerCase();
        if (seen.has(norm)) return false;
        seen.add(norm);
        return true;
      });

      const candidates = new Map();
      collectFromCache(pattern, settings, candidates);
      dbg(`[SEARCH_FOLDERS] From cache: ${candidates.size} candidates`);
      await collectShallowMatches(pattern, uniqueRoots, candidates, settings);
      dbg(`[SEARCH_FOLDERS] After shallow scan: ${candidates.size} candidates`);

      const initialResults = rankAndTrim(candidates, 20);
      dbg(`[SEARCH_FOLDERS] Returning ${initialResults.length} initial results, starting deep scan...`);
      quickExistenceCheck(initialResults, candidates, sender, requestId, cleanQuery);
      streamDeepMatches(pattern, uniqueRoots, candidates, settings, sender, requestId, cleanQuery);

      return { requestId, results: initialResults };
    } catch (err) {
      console.error(`[SEARCH_FOLDERS] Error:`, err);
      return { requestId: ++folderSearchRequestSeq, results: [] };
    }
  });

  ipcMain.handle(IPC.OPEN_FOLDER, async (_e, folderPath) => {
    // Directories and documents open normally. Executables/scripts are revealed
    // in the file manager instead of being run directly.
    let stat;
    try {
      stat = fs.statSync(folderPath);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      shell.openPath(folderPath);
      return;
    }
    const EXEC_EXTS = new Set([
      '.exe', '.bat', '.cmd', '.com', '.ps1', '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh',
      '.msi', '.scr', '.lnk', '.reg', '.sh', '.bash', '.command', '.app', '.appimage', '.run', '.bin', '.desktop',
    ]);
    const isUnixExecutable = process.platform !== 'win32' && (stat.mode & 0o111) !== 0;
    if (EXEC_EXTS.has(path.extname(folderPath).toLowerCase()) || isUnixExecutable) {
      shell.showItemInFolder(folderPath);
      return;
    }
    shell.openPath(folderPath);
  });

  ipcMain.handle(IPC.LOAD_SETTINGS, async () => {
    return loadSettingsSync();
  });

  ipcMain.handle(IPC.SAVE_SETTINGS, async (_e, data) => {
    const current = loadSettingsSync();
    const merged = { ...current, ...data };
    if (Array.isArray(merged.cachedFileTypes)) {
      merged.cachedFileTypes = merged.cachedFileTypes
        .map(v => (typeof v === 'string' ? v.trim().toLowerCase() : ''))
        .filter(Boolean)
        .map(v => (v.startsWith('.') ? v : `.${v}`))
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .slice(0, 200);
    } else {
      merged.cachedFileTypes = [];
    }
    saveSettingsWithEncryption(merged);
    if (data.apiKey !== undefined) initAI(data.apiKey);
    if (data.autoStart !== undefined) applyAutoStart(data.autoStart);
    if (data.shortcut !== undefined) {
      const globalHotkey = require('./globalHotkey');
      globalHotkey.register(data.shortcut, { silent: true });
    }
    appCache = null;
    return merged;
  });

  ipcMain.handle(IPC.UPDATE_SHORTCUT, async (_e, accelerator) => {
    const globalHotkey = require('./globalHotkey');
    const ok = globalHotkey.register(accelerator, { silent: true });
    if (!ok) {
      // Re-register the saved shortcut on failure
      const settings = loadSettingsSync();
      globalHotkey.register(settings.shortcut, { silent: true });
    }
    return ok;
  });

  ipcMain.handle(IPC.SUSPEND_SHORTCUT, async () => {
    const globalHotkey = require('./globalHotkey');
    globalHotkey.unregister();
  });

  ipcMain.handle(IPC.RESUME_SHORTCUT, async () => {
    const globalHotkey = require('./globalHotkey');
    const settings = loadSettingsSync();
    globalHotkey.register(settings.shortcut);
  });

  ipcMain.handle(IPC.SET_BACKGROUND_MATERIAL, async (e, type, appColorHex) => {
    const win = require('electron').BrowserWindow.fromWebContents(e.sender);
    if (!win) return;
    const allowed = ['acrylic', 'none'];
    if (!allowed.includes(type)) return;
    if (process.platform === 'win32') {
      win.setBackgroundMaterial(type);
      // Opaque bg for 'none' so the window isn't see-through white;
      // transparent bg for acrylic so the effect shows.
      if (type === 'none') {
        win.setBackgroundColor(appColorHex ? `#FF${appColorHex.replace('#', '')}` : '#FF1E1E28');
      } else {
        win.setBackgroundColor('#00000000');
      }
    } else if (process.platform === 'darwin') {
      win.setVibrancy(type === 'none' ? null : 'under-window');
    } else if (/^#[0-9a-f]{6}$/i.test(appColorHex || '')) {
      // Linux has no blur material: keep the opaque window color in sync with the theme
      win.setBackgroundColor(`#FF${appColorHex.slice(1)}`);
    }
  });

  ipcMain.handle(IPC.CLEANUP, async () => {
    abortActiveAIQuery();
    resetAISessionState();
    return true;
  });

  ipcMain.handle(IPC.CLEAR_AI_HISTORY, async () => {
    saveConversationsSync([]);
    return { ok: true };
  });

  ipcMain.handle(IPC.RESET_PYTHON_ENV, async () => {
    await resetPythonEnvironment();
    return { ok: true };
  });

  ipcMain.handle(IPC.AI_HISTORY_LIST, async () => {
    return loadConversationsSync().map(c => ({
      id: c.id,
      title: c.title || 'Untitled',
      mode: c.mode || 'ai',
      updatedAt: c.updatedAt || 0,
      preview: c.preview || '',
    }));
  });

  ipcMain.handle(IPC.AI_HISTORY_SAVE, async (_e, meta) => {
    if (!meta || !meta.id) return { error: 'Missing conversation id' };
    const list = loadConversationsSync();
    const idx = list.findIndex(c => c.id === meta.id);
    const entry = {
      id: meta.id,
      title: (meta.title || 'Untitled').slice(0, 120),
      mode: meta.mode === 'ai_pro' ? 'ai_pro' : 'ai',
      updatedAt: Date.now(),
      preview: (meta.preview || '').slice(0, 200),
      html: typeof meta.html === 'string' ? meta.html : '',
      contents: slimContentsForStorage(chatHistory?.contents || meta.contents || []),
      model: chatHistory?.model || meta.model || null,
    };
    if (idx >= 0) list[idx] = { ...list[idx], ...entry };
    else list.unshift(entry);
    // Cap history
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    saveConversationsSync(list.slice(0, 40));
    return { id: entry.id };
  });

  ipcMain.handle(IPC.AI_HISTORY_LOAD, async (_e, id) => {
    const list = loadConversationsSync();
    const entry = list.find(c => c.id === id);
    if (!entry) return { error: 'Conversation not found' };
    chatHistory = entry.contents && entry.model
      ? { contents: entry.contents, model: entry.model }
      : null;
    turnCounter = 0;
    fileChangeLog = [];
    turnContentOffsets.clear();
    return {
      id: entry.id,
      title: entry.title,
      mode: entry.mode,
      html: entry.html || '',
      updatedAt: entry.updatedAt,
    };
  });

  ipcMain.handle(IPC.AI_HISTORY_DELETE, async (_e, id) => {
    const list = loadConversationsSync().filter(c => c.id !== id);
    saveConversationsSync(list);
    return { ok: true };
  });

  ipcMain.handle(IPC.GET_CACHE_SIZE, async () => {
    const files = [
      getIconCachePath(),
      getAppCachePath(),
      getUsageCachePath(),
      getFileSearchCachePath(),
    ];
    const totalBytes = files.reduce((sum, f) => sum + safeFileSize(f), 0);
    return { totalBytes };
  });

  ipcMain.handle(IPC.CLEAR_CACHE, async () => {
    appCache = null;
    iconCache.clear();
    usageData = {};
    fileSearchCache.clear();
    try { fs.unlinkSync(getIconCachePath()); } catch {}
    try { fs.unlinkSync(getAppCachePath()); } catch {}
    try { fs.unlinkSync(getUsageCachePath()); } catch {}
    try { fs.unlinkSync(getFileSearchCachePath()); } catch {}
    return true;
  });

  ipcMain.handle(IPC.IS_DEV_MODE, () => !app.isPackaged);

  ipcMain.handle(IPC.GET_RUNTIME_INFO, () => ({
    platform: process.platform,
    isLinux: process.platform === 'linux',
    exePath: app.getPath('exe'),
    isPackaged: app.isPackaged,
    appImagePath: process.env.APPIMAGE || null,
  }));

  // Revert all file changes made after the given turn index
  ipcMain.handle(IPC.REVERT_TO_TURN, async (_e, turnIndex) => {
    // Collect changes to undo: everything after the specified turn, in reverse order
    const toRevert = fileChangeLog.filter(c => c.turn > turnIndex).reverse();
    if (toRevert.length === 0) return { reverted: 0 };

    let reverted = 0;
    const errors = [];
    for (const change of toRevert) {
      try {
        restoreChange(change);
        reverted++;
      } catch (err) {
        errors.push({ path: change.path, error: err.message });
      }
    }

    // Remove reverted entries from the log
    fileChangeLog = fileChangeLog.filter(c => c.turn <= turnIndex);

    // Prune chat history: truncate contents to the start of the reverted turn
    // so the model no longer sees messages that reference reverted file states
    const nextTurn = turnIndex + 1;
    const cutOffset = turnContentOffsets.get(nextTurn);
    if (chatHistory && chatHistory.contents && cutOffset !== undefined) {
      chatHistory.contents = chatHistory.contents.slice(0, cutOffset);
    }
    // Clean up offset entries for pruned turns
    for (const [t] of turnContentOffsets) {
      if (t > turnIndex) turnContentOffsets.delete(t);
    }
    turnCounter = turnIndex;

    return { reverted, turnIndex, errors: errors.length > 0 ? errors : undefined };
  });
}

module.exports = { registerHandlers, loadSettingsSync, stopCasEngine };
