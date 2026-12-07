const fs = require('fs');
const https = require('https');
const path = require('path');
const { spawnSync } = require('child_process');

// ---- Configuration ----

const PYTHON_VERSION_WIN = '3.12.10';
const PYTHON_VERSION_MAC = '3.12.13';
const PYTHON_VERSION_LINUX = '3.12.13';
const PBS_RELEASE = '20260408';

// The c: calculator runs on SymPy; keep in sync with src/main/casEngine.js
const CAS_REQUIREMENT = 'sympy==1.14.0';

const WIN_ARCHS = {
  x64:   { packageId: 'python',      resourceDir: 'windows-x64' },
  arm64: { packageId: 'pythonarm64', resourceDir: 'windows-arm64' },
  ia32:  { packageId: 'pythonx86',   resourceDir: 'windows-ia32' },
};

const MAC_ARCHS = {
  arm64: { target: 'aarch64-apple-darwin', resourceDir: 'macos-arm64' },
  x64:   { target: 'x86_64-apple-darwin',  resourceDir: 'macos-x64' },
};

const LINUX_ARCHS = {
  arm64: { target: 'aarch64-unknown-linux-gnu', resourceDir: 'linux-arm64' },
  x64:   { target: 'x86_64-unknown-linux-gnu',  resourceDir: 'linux-x64' },
};

// ---- Helpers ----

function log(message) {
  process.stdout.write(`[bundled-python] ${message}\n`);
}

function fail(message) {
  process.stderr.write(`[bundled-python] ${message}\n`);
  process.exit(1);
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function isCached(runtimeRoot, version) {
  const marker = path.join(runtimeRoot, '.trim-python-version');
  if (!fs.existsSync(marker)) return false;
  return fs.readFileSync(marker, 'utf-8').trim() === version;
}

function writeMarker(runtimeRoot, version) {
  fs.writeFileSync(path.join(runtimeRoot, '.trim-python-version'), `${version}\n`, 'utf-8');
}

function downloadFile(url, destination) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, (response) => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        downloadFile(response.headers.location, destination).then(resolve, reject);
        return;
      }

      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Download failed with status ${response.statusCode}`));
        return;
      }

      const file = fs.createWriteStream(destination);
      response.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    });

    request.on('error', reject);
  });
}

// ---- Windows (NuGet CPython) ----

function expandArchive(archivePath, destinationDir) {
  // When launched from PowerShell 7 (the GitHub Actions default shell on Windows),
  // PSModulePath points at PS7's modules, and Windows PowerShell 5.1 would load PS7's
  // incompatible Microsoft.PowerShell.Archive. Drop it so 5.1 uses its own modules.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key];
  }
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${destinationDir.replace(/'/g, "''")}' -Force`,
  ], { stdio: 'inherit', env });
  if (result.status !== 0) throw new Error(`Expand-Archive failed (exit ${result.status})`);
}

async function prepareWindows(vendorRoot) {
  const arch = WIN_ARCHS[process.arch];
  if (!arch) fail(`Unsupported Windows architecture: ${process.arch}`);

  const runtimeRoot = path.join(vendorRoot, arch.resourceDir);
  const pythonExe = path.join(runtimeRoot, 'tools', 'python.exe');

  if (fs.existsSync(pythonExe) && isCached(runtimeRoot, PYTHON_VERSION_WIN)) {
    log(`Using cached Python ${PYTHON_VERSION_WIN} from ${runtimeRoot}`);
    return pythonExe;
  }

  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  ensureDir(runtimeRoot);

  const archivePath = path.join(vendorRoot, `${arch.resourceDir}.zip`);
  const url = `https://www.nuget.org/api/v2/package/${arch.packageId}/${PYTHON_VERSION_WIN}`;

  log(`Downloading Python ${PYTHON_VERSION_WIN} (${arch.packageId})...`);
  await downloadFile(url, archivePath);

  log(`Extracting to ${runtimeRoot}...`);
  expandArchive(archivePath, runtimeRoot);

  if (!fs.existsSync(pythonExe)) throw new Error(`python.exe not found at ${pythonExe}`);

  log('Bootstrapping pip...');
  const pip = spawnSync(pythonExe, ['-m', 'ensurepip', '--upgrade'], { stdio: 'inherit' });
  if (pip.status !== 0) throw new Error(`ensurepip failed (exit ${pip.status})`);

  writeMarker(runtimeRoot, PYTHON_VERSION_WIN);
  fs.rmSync(archivePath, { force: true });
  log(`Bundled Python ${PYTHON_VERSION_WIN} ready.`);
  return pythonExe;
}

// ---- macOS (python-build-standalone from astral-sh) ----

function extractTarGz(archivePath, destinationDir) {
  ensureDir(destinationDir);
  const result = spawnSync('tar', ['xzf', archivePath, '-C', destinationDir, '--strip-components=1'], {
    stdio: 'inherit',
  });
  if (result.status !== 0) throw new Error(`tar extraction failed (exit ${result.status})`);
}

async function prepareMac(vendorRoot) {
  const arch = MAC_ARCHS[process.arch];
  if (!arch) fail(`Unsupported macOS architecture: ${process.arch}`);

  const runtimeRoot = path.join(vendorRoot, arch.resourceDir);
  const pythonBin = path.join(runtimeRoot, 'bin', 'python3');

  if (fs.existsSync(pythonBin) && isCached(runtimeRoot, PYTHON_VERSION_MAC)) {
    log(`Using cached Python ${PYTHON_VERSION_MAC} from ${runtimeRoot}`);
    return pythonBin;
  }

  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  ensureDir(runtimeRoot);

  const filename = `cpython-${PYTHON_VERSION_MAC}+${PBS_RELEASE}-${arch.target}-install_only.tar.gz`;
  const archivePath = path.join(vendorRoot, filename);
  const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}/${filename}`;

  log(`Downloading Python ${PYTHON_VERSION_MAC} (${arch.target})...`);
  await downloadFile(url, archivePath);

  log(`Extracting to ${runtimeRoot}...`);
  extractTarGz(archivePath, runtimeRoot);

  if (!fs.existsSync(pythonBin)) throw new Error(`python3 not found at ${pythonBin}`);

  // install_only builds include pip; verify and fall back to ensurepip
  const pipCheck = spawnSync(pythonBin, ['-m', 'pip', '--version'], { stdio: 'pipe' });
  if (pipCheck.status !== 0) {
    log('pip missing, bootstrapping via ensurepip...');
    const ep = spawnSync(pythonBin, ['-m', 'ensurepip', '--upgrade'], { stdio: 'inherit' });
    if (ep.status !== 0) throw new Error(`ensurepip failed (exit ${ep.status})`);
  }

  writeMarker(runtimeRoot, PYTHON_VERSION_MAC);
  fs.rmSync(archivePath, { force: true });
  log(`Bundled Python ${PYTHON_VERSION_MAC} ready.`);
  return pythonBin;
}

// ---- Linux (python-build-standalone from astral-sh) ----

async function prepareLinux(vendorRoot) {
  const arch = LINUX_ARCHS[process.arch];
  if (!arch) fail(`Unsupported Linux architecture: ${process.arch}`);

  const runtimeRoot = path.join(vendorRoot, arch.resourceDir);
  const pythonBin = path.join(runtimeRoot, 'bin', 'python3');

  if (fs.existsSync(pythonBin) && isCached(runtimeRoot, PYTHON_VERSION_LINUX)) {
    log(`Using cached Python ${PYTHON_VERSION_LINUX} from ${runtimeRoot}`);
    return pythonBin;
  }

  fs.rmSync(runtimeRoot, { recursive: true, force: true });
  ensureDir(runtimeRoot);

  const filename = `cpython-${PYTHON_VERSION_LINUX}+${PBS_RELEASE}-${arch.target}-install_only.tar.gz`;
  const archivePath = path.join(vendorRoot, filename);
  const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${PBS_RELEASE}/${filename}`;

  log(`Downloading Python ${PYTHON_VERSION_LINUX} (${arch.target})...`);
  await downloadFile(url, archivePath);

  log(`Extracting to ${runtimeRoot}...`);
  extractTarGz(archivePath, runtimeRoot);

  if (!fs.existsSync(pythonBin)) throw new Error(`python3 not found at ${pythonBin}`);

  const pipCheck = spawnSync(pythonBin, ['-m', 'pip', '--version'], { stdio: 'pipe' });
  if (pipCheck.status !== 0) {
    log('pip missing, bootstrapping via ensurepip...');
    const ep = spawnSync(pythonBin, ['-m', 'ensurepip', '--upgrade'], { stdio: 'inherit' });
    if (ep.status !== 0) throw new Error(`ensurepip failed (exit ${ep.status})`);
  }

  writeMarker(runtimeRoot, PYTHON_VERSION_LINUX);
  fs.rmSync(archivePath, { force: true });
  log(`Bundled Python ${PYTHON_VERSION_LINUX} ready.`);
  return pythonBin;
}

// ---- Calculator engine (SymPy) ----

function ensureCasPackages(pythonExe) {
  const check = spawnSync(pythonExe, ['-I', '-c', `import sympy, sys; sys.exit(0 if sympy.__version__ == '${CAS_REQUIREMENT.split('==')[1]}' else 1)`], { stdio: 'pipe' });
  if (check.status === 0) {
    log(`${CAS_REQUIREMENT} already installed.`);
    return;
  }
  log(`Installing ${CAS_REQUIREMENT} for the calculator...`);
  const pip = spawnSync(pythonExe, ['-I', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--quiet', CAS_REQUIREMENT], { stdio: 'inherit' });
  if (pip.status !== 0) throw new Error(`Installing ${CAS_REQUIREMENT} failed (exit ${pip.status})`);
}

// ---- Entry point ----

async function main() {
  if (process.env.TRIM_SKIP_BUNDLED_PYTHON === '1') {
    log('Skipping (TRIM_SKIP_BUNDLED_PYTHON=1).');
    return;
  }

  const vendorRoot = path.join(__dirname, '..', 'vendor', 'python');
  ensureDir(vendorRoot);

  let pythonExe = null;
  if (process.platform === 'win32') {
    pythonExe = await prepareWindows(vendorRoot);
  } else if (process.platform === 'darwin') {
    pythonExe = await prepareMac(vendorRoot);
  } else if (process.platform === 'linux') {
    pythonExe = await prepareLinux(vendorRoot);
  } else {
    log(`No bundled Python for platform "${process.platform}", skipping.`);
  }
  if (pythonExe) ensureCasPackages(pythonExe);
}

main().catch((error) => {
  fail(error.message || String(error));
});