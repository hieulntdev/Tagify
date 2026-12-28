'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildSync } = require('esbuild');
const { version, author, description, repository, license, licenseName, copyright } = require('../package.json');
const lock = require('../package-lock.json');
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

const notice = fs.readFileSync(path.join(__dirname, '../LICENSE'), 'utf8').replaceAll('\r\n', '\n').trim();
if (license !== 'SEE LICENSE IN LICENSE' || lock.packages[''].license !== license ||
    bundleConfig.license !== licenseName || bundleConfig.copyright !== copyright ||
    bundleConfig.resources?.['../LICENSE'] !== 'LICENSE' || !cargo.includes('license-file = "../LICENSE"') ||
    notice !== `License: ${licenseName}\n${copyright}`) {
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

const python = path.join(root, '.venv', windows ? 'Scripts/python.exe' : 'bin/python');
const node = process.env.MUSIC_METADATA_SEA_NODE || process.execPath;
const suffix = windows ? '.exe' : '';
const backend = path.join(binaryDir, `music-backend-${target}${suffix}`);
const workerName = `metadata-worker-${target}`;
const worker = path.join(binaryDir, workerName + suffix);

const nodeInfo = execFileSync(node, ['-p', '[process.arch, process.version, process.config.variables.node_shared].join(" ")'], { encoding: 'utf8' }).trim();
if (nodeInfo !== `${process.arch} ${process.version} false`) {
  throw new Error('Set MUSIC_METADATA_SEA_NODE to the official, standalone Node.js binary matching the build version and architecture.');
}
if (process.platform === 'darwin') {
  const nodeArchitecture = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
  if (target !== `${nodeArchitecture}-apple-darwin`) {
    throw new Error(`Use matching Node.js and Rust toolchains for ${target}.`);
  }
  checkMacOSPython(python, target);
}

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(binaryDir, { recursive: true });
fs.mkdirSync(dist, { recursive: true });

const run = (program, args) => execFileSync(program, args, { cwd: root, stdio: 'inherit' });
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

const codesign = process.env.APPLE_SIGNING_IDENTITY;
if (process.platform === 'darwin') {
  run('codesign', ['--force', '--sign', codesign || '-', backend]);
}

const pythonOptions = [
  '-m', 'PyInstaller', '--noconfirm', '--onefile', '--console',
  '--distpath', binaryDir, '--workpath', buildDir, '--specpath', buildDir,
  '--name', workerName
];
if (process.platform === 'darwin' && codesign) pythonOptions.push('--codesign-identity', codesign);
run(python, [...pythonOptions, 'backend/worker.py']);
fs.accessSync(worker, fs.constants.F_OK);

fs.cpSync(path.join(root, 'src', 'renderer'), dist, {
  recursive: true,
  filter: (source) => path.basename(source) !== '.DS_Store'
});
buildSync({
  entryPoints: [path.join(root, 'src/tauri/bridge.js')],
  outfile: path.join(dist, 'tauri-bridge.js'),
  define: { TAGIFY_DOCUMENTATION: JSON.stringify(documentation()) },
  platform: 'browser',
  format: 'esm',
  bundle: true
});
