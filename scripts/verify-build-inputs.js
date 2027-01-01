'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');

const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function verifyDigest(file, expected, label) {
  if (!/^[a-f0-9]{64}$/u.test(expected ?? '')) throw new Error(`Missing locked SHA-256 for ${label}.`);
  const actual = digest(file);
  if (actual !== expected) throw new Error(`SHA-256 mismatch for ${label}.`);
  return actual;
}

function verifyRuntime(lock, version, arch, label) {
  if (!lock?.source || !lock?.evidence) throw new Error(`Missing upstream evidence for ${label}.`);
  if (lock.version !== version || lock.arch !== arch) throw new Error(`Unexpected version or architecture for ${label}.`);
}

function portablePython(lock, archive, stage) {
  if (!lock?.source || !lock?.evidence) throw new Error('Missing upstream evidence for the CPython archive.');
  if (!archive) throw new Error('Set MUSIC_METADATA_CPYTHON_ARCHIVE to the locked CPython distribution archive.');
  const copy = path.join(stage, 'python.tar.gz');
  fs.copyFileSync(archive, copy, fs.constants.COPYFILE_EXCL);
  verifyDigest(copy, lock.archiveSha256, 'CPython distribution archive');
  execFileSync('tar', ['-xzf', copy, '-C', stage]);
  const base = path.join(stage, 'python');
  const executable = path.join(base, 'bin', 'python3.12');
  const library = path.join(base, 'lib', 'libpython3.12.dylib');
  verifyDigest(executable, lock.executableSha256, 'CPython interpreter');
  verifyDigest(library, lock.librarySha256, 'CPython shared library');
  return { executable, library };
}

function buildPolicy(env, packaging) {
  const category = env.MUSIC_METADATA_BUILD_CATEGORY;
  if (category && !['development', 'test', 'security-test', 'release'].includes(category)) {
    throw new Error('Unknown build category.');
  }
  if (env.MUSIC_METADATA_VERIFY_BUILD_INPUTS === '1' || env.MUSIC_METADATA_CPYTHON_ARCHIVE ||
      ['security-test', 'release'].includes(category)) return 'verified';
  if (!packaging) return 'local-development';
  if (env.TAURI_CONFIG && env.TAURI_CONFIG !== '{}') return 'verified';
  if (category === 'test') return 'local-test';
  if (env.TAURI_ENV_DEBUG === 'true' && !category) return 'local-development';
  return 'verified';
}

const manifests = ['package.json', 'package-lock.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock',
  'src-tauri/tauri.conf.json', 'src-tauri/tauri.macos.release.conf.json', 'requirements.txt', 'requirements-build.txt'];

function verifyReleaseRuntime(openssl, node, root) {
  if (openssl === '3.5.10' && node?.version === 'v26.15.1' && node.patch?.commit ===
      '7b8b76968ed09e0d9b9e4a920f269c4b639953f9') {
    verifyDigest(path.join(root, 'scripts/openssl-CVE-2026-120664.patch'), node.patch.sha256, 'OpenSSL backport');
    return;
  }
  const match = /^3\.5\.(\d+)$/u.exec(openssl);
  if (!match || Number(match[1]) < 11) {
    throw new Error('Release requires a reviewed Node runtime with the CVE-2026-120664 fix.');
  }
}

function verifyInputs(root, lock, target, node) {
  if (!lock?.node || !lock.python || !lock.rust?.evidence || !lock.wheels || !lock.manifests) {
    throw new Error('Missing locked build evidence.');
  }
  for (const file of manifests) verifyDigest(path.join(root, file), lock.manifests[file], file);
  verifyRuntime(lock.node, process.version, process.arch, 'Node');
  verifyDigest(process.execPath, lock.node.executableSha256, 'build Node executable');
  verifyDigest(node, lock.node.executableSha256, 'Node SEA executable');
  if (process.env.MUSIC_METADATA_BUILD_CATEGORY === 'release') verifyReleaseRuntime(process.versions.openssl, lock.node, root);
  const archive = process.env.MUSIC_METADATA_NODE_ARCHIVE;
  if (!archive) throw new Error('Set MUSIC_METADATA_NODE_ARCHIVE to the locked Node distribution archive.');
  verifyDigest(archive, lock.node.archiveSha256, 'Node distribution archive');
  const member = `node-${lock.node.version}-darwin-${lock.node.arch}/bin/node`;
  const bytes = execFileSync('tar', ['-xOf', archive, member], { maxBuffer: 256 * 1024 * 1024 });
  if (createHash('sha256').update(bytes).digest('hex') !== lock.node.executableSha256) {
    throw new Error('Node archive member mismatch.');
  }
  const rust = execFileSync('rustc', ['-vV'], { encoding: 'utf8' });
  if (!rust.includes(`release: ${lock.rust.version}\n`) || !rust.includes(`host: ${target}\n`)) {
    throw new Error('Unexpected Rust version or target.');
  }
  const bin = path.join(execFileSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).trim(), 'bin');
  for (const tool of ['cargo', 'rustc']) verifyDigest(path.join(bin, tool), lock.rust[tool + 'Sha256'], tool);
}

function verifyReport(root, target, report) {
  const lock = require('./build-inputs.lock.json')[target];
  if (!lock || report.policy !== 'verified' || report.target !== target ||
      report.version !== require('../package.json').version) throw new Error('Missing verified build provenance.');
  if (!lock.rust?.evidence || !lock.wheels || !lock.manifests) throw new Error('Missing locked build evidence.');
  for (const runtime of ['node', 'python']) {
    const actual = report[runtime];
    const expected = lock[runtime];
    verifyRuntime(expected, actual.version, actual.arch, runtime);
    if (!actual.upstream || Object.entries(expected).some(([name, value]) =>
      !isDeepStrictEqual(actual.upstream[name], value))) {
      throw new Error('Inconsistent upstream evidence for ' + runtime);
    }
  }
  verifyRuntime(lock.node, report.buildNode.version, report.buildNode.arch, 'build Node');
  verifyDigest(process.execPath, lock.node.executableSha256, 'build Node executable');
  if (report.category === 'release') verifyReleaseRuntime(process.versions.openssl, lock.node, root);
  if (report.buildNode.sha256 !== lock.node.executableSha256 || report.node.sha256 !== lock.node.executableSha256 ||
      report.python.executableSha256 !== lock.python.executableSha256 ||
      report.python.librarySha256 !== lock.python.librarySha256 ||
      !report.rust.includes(`release: ${lock.rust.version}\n`) ||
      !report.rust.includes(`host: ${target}\n`)) throw new Error('Runtime provenance mismatch.');
  for (const file of manifests) verifyDigest(path.join(root, file), lock.manifests[file], file);
  for (const file of ['scripts/build-inputs.lock.json', 'package-lock.json', 'src-tauri/Cargo.lock',
    'requirements.txt', 'requirements-build.txt']) verifyDigest(path.join(root, file), report.locks[file], file);
  const installed = new Map(report.wheels.map(wheel => [wheel.wheel, wheel.sha256]));
  if (installed.size !== report.wheels.length || installed.size !== Object.keys(lock.wheels).length ||
      Object.entries(lock.wheels).some(([name, hash]) => installed.get(name) !== hash)) {
    throw new Error('Wheel provenance mismatch.');
  }
  for (const name of ['music-backend', 'metadata-worker']) {
    verifyDigest(path.join(root, 'src-tauri', 'binaries', `${name}-${target}`), report.sidecars[name], name);
  }
}

function verifyExecutable(file, reportHash, expectedHash) {
  if (!/^[a-f0-9]{64}$/u.test(reportHash) || !fs.readFileSync(file).includes(reportHash)) {
    throw new Error('Executable does not contain the verified provenance digest.');
  }
  return expectedHash === undefined ? digest(file) : verifyDigest(file, expectedHash, 'Tagify executable');
}

function verifiedBuild(root, target, env) {
  const file = path.join(root, '.desktop-build', `provenance-${target}.json`);
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  verifyReport(root, target, report);
  if (!env.MUSIC_METADATA_BUILD_RUN || report.run !== env.MUSIC_METADATA_BUILD_RUN ||
      report.category !== (env.MUSIC_METADATA_BUILD_CATEGORY || 'default')) {
    throw new Error('Stale build run or inconsistent build category.');
  }
  const profile = env.TAURI_ENV_DEBUG === 'true' ? 'debug' : 'release';
  const directory = path.resolve(root, 'src-tauri', env.CARGO_TARGET_DIR || 'target', profile);
  const executable = path.join(directory, 'Tagify');
  return { report, directory, executable, reportHash: digest(file) };
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const policy = buildPolicy(process.env, true);
  if (process.platform === 'win32' && !process.argv[2]) {
    const profile = process.env.TAURI_ENV_DEBUG === 'true' ? 'debug' : 'release';
    const directory = path.resolve(root, 'src-tauri', process.env.CARGO_TARGET_DIR || 'target', profile);
    require('./windows-architecture').checkApplication(root, directory);
  }
  if (policy === 'verified') {
    const target = process.argv[2] || process.env.TAURI_ENV_TARGET_TRIPLE ||
      execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)?.[1];
    if (process.argv[2]) {
      const report = path.join(root, '.desktop-build', `provenance-${target}.json`);
      verifyReport(root, target, JSON.parse(fs.readFileSync(report, 'utf8')));
      process.stdout.write(digest(report));
    } else {
      const { executable, reportHash } = verifiedBuild(root, target, process.env);
      verifyExecutable(executable, reportHash, process.env.MUSIC_METADATA_BUILD_EXECUTABLE || '');
    }
  }
}

module.exports = { digest, verifyDigest, verifyRuntime, portablePython, buildPolicy, verifyInputs, verifyReport,
  verifyExecutable, verifiedBuild, verifyReleaseRuntime };
