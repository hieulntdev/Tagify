'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { devNull } = require('node:os');
const { checkHost, checkPE, checkPython } = require('./windows-architecture');
const { execFileSync } = require('node:child_process');
const { buildSync } = require('esbuild');
const { version, author, description, repository, license, licenseName, copyright } = require('../package.json');
const lock = require('../package-lock.json');
const buildInputs = require('./build-inputs.lock.json');
const { digest, verifyDigest, verifyRuntime, portablePython, buildPolicy, verifyInputs, verifyReport } = require('./verify-build-inputs');
const { version: tauriVersion, bundle: bundleConfig } = require('../src-tauri/tauri.conf.json');

const { macOS, publisher, shortDescription, longDescription } = bundleConfig;

const component = '(?:0|[1-9][0-9]*)';
const releaseVersion = new RegExp(`^${component}\\.${component}\\.${component}$`);
if (typeof version !== 'string' || !releaseVersion.test(version)) {
  throw new Error('Expected a Tagify version in MAJOR.MINOR.PATCH format without leading zeros.');
}
if (lock.version !== version || lock.packages[''].version !== version || tauriVersion !== version) {
  throw new Error(`Synchronize the Tagify version in package-lock.json and tauri.conf.json with package.json (${version}).`);
}

const cargo = fs.readFileSync(path.join(__dirname, '../src-tauri/Cargo.toml'), 'utf8').split('[features]')[0];
const cargoLock = fs.readFileSync(path.join(__dirname, '../src-tauri/Cargo.lock'), 'utf8');
const workerSource = fs.readFileSync(path.join(__dirname, '../backend/worker.py'), 'utf8');
const cargoVersion = cargo.match(/^version = "([^"]+)"/m)?.[1];
const lockedVersion = cargoLock.match(/^name = "tagify"\r?\nversion = "([^"]+)"/m)?.[1];
const workerVersion = workerSource.match(/^WORKER_VERSION = "([^"]+)"/m)?.[1];
if ([cargoVersion, lockedVersion, workerVersion].some((value) => value !== version)) {
  throw new Error(`Synchronize Cargo.toml, Cargo.lock and WORKER_VERSION with package.json (${version}).`);
}
if (publisher !== author || shortDescription !== description || longDescription !== description ||
    !cargo.includes(`authors = ["${author}"]`) || !cargo.includes(`description = "${description}"`) ||
    !cargo.includes(`repository = "${repository}"`)) {
  throw new Error('Synchronize application metadata with package.json.');
}

const grant = fs.readFileSync(path.join(__dirname, '../COPYING.md'), 'utf8').replaceAll('\r\n', '\n');
if (license !== 'GPL-3.0-or-later' || licenseName !== license || lock.packages[''].license !== license ||
    bundleConfig.license !== licenseName || bundleConfig.copyright !== copyright ||
    bundleConfig.resources?.['../LICENSE'] !== 'LICENSE' || bundleConfig.resources?.['../COPYING.md'] !== 'COPYING.md' ||
    !cargo.includes('license = "GPL-3.0-or-later"') ||
    digest(path.join(__dirname, '../LICENSE')) !== 'fb981668c18a279e285fc4d83fba1e836cc84dd4daa73c9697d3cfd2d8aca6e0' ||
    !grant.includes(copyright) || !grant.includes('or (at your option) any later version') ||
    !grant.includes('WITHOUT ANY') || !grant.includes('WARRANTY')) {
  throw new Error('Synchronize license and copyright metadata with LICENSE.');
}

function documentation() {
  const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8').replaceAll('\r\n', '\n');
  const help = read('README.md').split('## Using Tagify\n')[1]?.split('\n## ')[0].trim();
  if (!help) throw new Error('Missing Using Tagify section in README.md.');
  const releases = [];
  for (const section of read('CHANGELOG.md').split(/^## /m)) {
    const [heading, ...body] = section.split('\n');
    const match = heading.match(/^\[([^\]]+)\](?: - (\d{4}-\d{2}-\d{2}))?$/);
    if (!match || !releaseVersion.test(match[1])) continue;
    const [, release, date] = match;
    if (date && new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Invalid release date.');
    releases.push({ version: release, date, body: body.join('\n').trim() });
  }
  if (!releases.length) throw new Error('No release history in CHANGELOG.md.');
  return { help, releases };
}

function checkMacOSPython(python, target) {
  // Query the same shared library PyInstaller will embed in the worker.
  const [architecture, library] = execFileSync(python, ['-c', [
    'import platform',
    'from PyInstaller.depend.bindepend import get_python_library_path',
    'print(platform.machine())',
    'print(get_python_library_path())'
  ].join('\n')], { encoding: 'utf8' }).trim().split('\n');
  const expectedArchitecture = target === 'aarch64-apple-darwin' ? 'arm64' : 'x86_64';
  if (architecture !== expectedArchitecture) {
    throw new Error(`Use a ${expectedArchitecture} Python environment for ${target}.`);
  }

  const buildInfo = execFileSync('xcrun', ['vtool', '-arch', architecture, '-show-build', library], { encoding: 'utf8' });
  const deploymentTarget = buildInfo.match(/^[ \t]+minos (\d+(?:\.\d+)*)$/m)?.[1]
    ?? buildInfo.match(/\bcmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version (\d+(?:\.\d+)*)/m)?.[1];
  if (!deploymentTarget) throw new Error(`Could not determine the macOS deployment target for ${library}.`);

  const [major, minor = 0, patch = 0] = deploymentTarget.split('.').map(Number);
  const [minimumMajor, minimumMinor = 0, minimumPatch = 0] = macOS.minimumSystemVersion.split('.').map(Number);
  if ((major - minimumMajor || minor - minimumMinor || patch - minimumPatch) > 0) {
    throw new Error(`Python at ${library} requires macOS ${deploymentTarget}. Use a Python 3.12 environment built for macOS ${macOS.minimumSystemVersion} or earlier.`);
  }
  return { library, deploymentTarget };
}

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');
const buildDir = path.join(root, '.desktop-build');
const binaryDir = path.join(root, 'src-tauri', 'binaries');
const windows = process.platform === 'win32';
const host = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)?.[1].trim();
const target = process.env.TAURI_ENV_TARGET_TRIPLE || host;
if (!host || target !== host || !['darwin', 'win32'].includes(process.platform)) {
  throw new Error('Build the metadata sidecars on macOS or Windows using tools native to the target architecture.');
}

const pythonPath = windows ? 'Scripts/python.exe' : 'bin/python';
const defaultPython = path.join(root, '.venv', pythonPath);
const node = process.env.MUSIC_METADATA_SEA_NODE || process.execPath;
if (windows) checkHost(host, node);
const suffix = windows ? '.exe' : '';
const backend = path.join(binaryDir, `music-backend-${target}${suffix}`);
const workerName = `metadata-worker-${target}`;
const worker = path.join(binaryDir, workerName + suffix);

const targetInputs = buildInputs[target];
const pythonInput = process.env.MUSIC_METADATA_CPYTHON_ARCHIVE;
const policy = buildPolicy(process.env, process.argv.includes('--build'));
const verificationRequired = policy === 'verified';
const nodeLock = targetInputs?.node;
const pythonLock = targetInputs?.python;
if (verificationRequired && (!nodeLock || !pythonLock)) throw new Error('No verified build-input lock for this target.');
if (verificationRequired && !pythonInput) throw new Error('Set MUSIC_METADATA_CPYTHON_ARCHIVE to the locked CPython distribution archive.');
if (verificationRequired) verifyInputs(root, targetInputs, target, node);
// Verify the pinned executable before asking it to report its identity.
const nodeUpstream = Boolean(nodeLock);
if (nodeUpstream) {
  verifyRuntime(nodeLock, process.version, process.arch, 'Node SEA');
  verifyDigest(node, nodeLock.executableSha256, 'Node SEA executable');
}
const nodeInfo = execFileSync(node, ['-p', '[process.arch, process.version, process.config.variables.node_shared].join(" ")'], { encoding: 'utf8' }).trim();
if (nodeInfo !== `${process.arch} ${process.version} false`) {
    throw new Error('Set MUSIC_METADATA_SEA_NODE to the standalone Node.js binary matching the build version and architecture.');
}
if (process.platform === 'darwin') {
  const nodeArchitecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (target !== `${nodeArchitecture}-apple-darwin`) {
    throw new Error(`Use matching Node.js and Rust toolchains for ${target}.`);
  }
}

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(binaryDir, { recursive: true });
fs.mkdirSync(dist, { recursive: true });

const run = (program, args) => execFileSync(program, args, { cwd: root, stdio: 'inherit' });
// A fresh environment ensures an already-installed package cannot bypass
// pip's wheel hash checks or add undeclared PyInstaller hooks.
const pythonStage = fs.mkdtempSync(path.join(buildDir, 'python-build-'));
const report = path.join(buildDir, `provenance-${target}.json`);
try {
  fs.rmSync(report, { force: true });
  const portable = verificationRequired ? portablePython(pythonLock, pythonInput, pythonStage) : null;
  const python = portable?.executable || defaultPython;
  if (windows) checkPython(python);
  const [pythonVersion, architecture, interpreter] = execFileSync(python, ['-I', '-c',
    'import os, platform, sys; print(platform.python_version()); print(platform.machine()); print(os.path.realpath(sys._base_executable))'
  ], { encoding: 'utf8' }).trim().split(/\r?\n/u);
  const expectedArch = windows ? 'amd64' : process.arch === 'arm64' ? 'arm64' : 'x86_64';
  if (!pythonVersion.startsWith('3.12.') || architecture.toLowerCase() !== expectedArch) {
    throw new Error(`Use native CPython 3.12 for ${target}.`);
  }
  if (portable) {
    verifyRuntime(pythonLock, pythonVersion, architecture, 'CPython');
    verifyDigest(interpreter, pythonLock.executableSha256, 'CPython base executable');
  }
  const venv = path.join(pythonStage, 'venv');
  run(python, ['-I', '-m', 'venv', venv]);
  const buildPython = path.join(venv, pythonPath);
  if (windows) checkPE(buildPython);
  const pipReport = path.join(pythonStage, 'install.json');
  const wheelhouse = process.env.MUSIC_METADATA_PYTHON_WHEELHOUSE;
  const index = wheelhouse
    ? ['--no-index', '--find-links', path.resolve(wheelhouse)]
    : ['--index-url', 'https://pypi.org/simple'];
  execFileSync(buildPython, ['-I', '-m', 'pip', '--isolated', 'install', '--disable-pip-version-check', '--no-cache-dir',
    '--require-hashes', '--only-binary=:all:', ...index, '--report', pipReport, '-r', 'requirements-build.txt'
  ], { cwd: root, stdio: 'inherit', env: { ...process.env, PIP_CONFIG_FILE: devNull } });
  run(buildPython, ['-I', '-m', 'pip', 'check']);
  if (windows) checkPython(buildPython, venv);
  const archive = windows ? {} : checkMacOSPython(buildPython, target);
  if (portable) {
    if (fs.realpathSync(archive.library) !== fs.realpathSync(portable.library)) {
      throw new Error('PyInstaller selected a CPython library outside the verified distribution.');
    }
    verifyDigest(archive.library, pythonLock.librarySha256, 'PyInstaller CPython shared library');
  }
  const bundle = path.join(buildDir, 'backend.cjs');
  buildSync({ entryPoints: [path.join(root, 'src/main/index.js')], outfile: bundle, platform: 'node', format: 'cjs', bundle: true });
  const seaConfig = path.join(buildDir, 'sea.json');
  fs.writeFileSync(seaConfig, JSON.stringify({
    main: bundle,
    output: backend,
    disableExperimentalSEAWarning: true,
    execArgvExtension: 'none'
  }));
  run(node, ['--build-sea', seaConfig]);
  if (windows) checkPE(backend);

  const codesign = process.env.APPLE_SIGNING_IDENTITY;
  if (process.platform === 'darwin') {
    run('codesign', ['--force', '--sign', codesign || '-', backend]);
  }

  const pythonOptions = [
    '-I', '-m', 'PyInstaller', '--noconfirm', '--clean', '--onefile', '--console',
    '--distpath', binaryDir, '--workpath', pythonStage, '--specpath', pythonStage,
    '--name', workerName
  ];
  // PyInstaller enables Hardened Runtime for an explicit identity, including "-".
  // Its default signs ad-hoc without requiring a Team ID for the embedded Python library.
  if (process.platform === 'darwin' && codesign && codesign !== '-') {
    pythonOptions.push('--codesign-identity', codesign);
  }
  execFileSync(buildPython, [...pythonOptions, 'backend/worker.py'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, PYINSTALLER_CONFIG_DIR: path.join(pythonStage, 'cache') }
  });
  fs.accessSync(worker, fs.constants.F_OK);
  if (windows) checkPE(worker);
  const wheels = JSON.parse(fs.readFileSync(pipReport, 'utf8')).install.map(({ metadata, download_info }) => ({
    name: metadata.name, version: metadata.version,
    wheel: decodeURIComponent(new URL(download_info.url).pathname.split('/').pop()),
    source: wheelhouse ? 'Local wheel archive checked against PyPI SHA-256 in requirements' : download_info.url,
    sha256: download_info.archive_info.hashes.sha256
  }));
  const rust = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).trim();
  const inputs = ['requirements.txt', 'requirements-build.txt', 'package-lock.json', 'src-tauri/Cargo.lock',
    'scripts/build-inputs.lock.json'];
  const provenance = {
    ...(process.env.MUSIC_METADATA_BUILD_CATEGORY === 'release' &&
      { releaseInputs: require('./release-evidence').releaseInputs(process.env) }),
    category: process.env.MUSIC_METADATA_BUILD_CATEGORY || 'default',
    run: process.env.MUSIC_METADATA_BUILD_RUN,
    policy, version, target, rust, node: { version: process.version, arch: process.arch, sha256: digest(node),
      upstream: nodeUpstream ? { method: 'locked archive member SHA-256', ...nodeLock } : null },
    buildNode: { version: process.version, arch: process.arch, sha256: digest(process.execPath) },
    esbuild: { version: require('esbuild').version },
    python: { version: pythonVersion, arch: architecture, executableSha256: digest(interpreter),
      library: archive.library && path.basename(archive.library), deploymentTarget: archive.deploymentTarget,
      librarySha256: archive.library && digest(archive.library),
      upstream: portable ? { method: 'upstream distribution archive SHA-256', ...pythonLock } : null },
    wheels, locks: Object.fromEntries(inputs.map((file) => [file, digest(path.join(root, file))])),
    sidecars: { 'music-backend': digest(backend), 'metadata-worker': digest(worker) }
  };
  if (verificationRequired) verifyReport(root, target, provenance);
  fs.writeFileSync(report, JSON.stringify(provenance, null, 2) + '\n');
  console.log(`Build inputs: ${policy}. Wrote ${path.relative(root, report)}.`);
} finally {
  fs.rmSync(pythonStage, { recursive: true, force: true });
}

fs.cpSync(path.join(root, 'src', 'renderer'), dist, {
  recursive: true,
  filter: (source) => path.basename(source) !== '.DS_Store'
});
fs.copyFileSync(path.join(root, 'THIRD_PARTY_LICENSES', 'NOTICES.txt'), path.join(dist, 'third-party-licenses.txt'));
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(dist, 'license.txt'));
buildSync({
  entryPoints: [path.join(root, 'src/tauri/bridge.js')],
  outfile: path.join(dist, 'tauri-bridge.js'),
  define: { TAGIFY_DOCUMENTATION: JSON.stringify(documentation()) },
  platform: 'browser',
  format: 'esm',
  bundle: true
});
