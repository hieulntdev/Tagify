'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { digest, verifyDigest, verifyRuntime, portablePython, buildPolicy, verifyInputs, verifyReport,
  verifyExecutable, verifyReleaseRuntime } = require('../../scripts/verify-build-inputs');
const { checkPE, checkApplication } = require('../../scripts/windows-architecture');

test('release evidence preserves Cargo build metadata and separates linker observations', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-release-evidence-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const out = path.join(directory, 'build', 'toml', 'example', 'out');
  fs.mkdirSync(out, { recursive: true });
  const executable = path.join(directory, 'Tagify');
  const map = path.join(directory, 'Tagify.map');
  const ref = 'pkg:cargo/toml@1.2.3+spec-1.1.0';
  fs.writeFileSync(executable, 'fixture');
  fs.writeFileSync(map, '# Object files:\nmacos_quit.o\nTagify.toml-1234.toml.rcgu.o\n# Symbols:\n');
  fs.writeFileSync(path.join(out, 'libtoml-1234.rlib'), 'library');
  fs.writeFileSync(path.join(out, 'toml-1234.d'),
    'toml: /index.crates.io-1234/toml-1.2.3+spec-1.1.0/src/lib.rs');
  fs.writeFileSync(path.join(directory, 'release-inputs.json'), JSON.stringify({ run: 'run', cargo: [ref] }));
  const env = { CARGO_TARGET_DIR: directory, TAGIFY_LINK_MAP: map, MUSIC_METADATA_BUILD_RUN: 'run' };
  const { collect } = require('../../scripts/release-evidence');
  collect({ directory, executable }, env);
  const evidence = JSON.parse(fs.readFileSync(path.join(directory, 'link-evidence.json')));
  assert.deepEqual(evidence.rlibs[ref], { sha256: digest(path.join(out, 'libtoml-1234.rlib')), inMap: true });
  assert.throws(() => collect({ directory, executable }, { ...env, MUSIC_METADATA_BUILD_RUN: 'other' }), /Stale/);
});

test('release requires a reviewed OpenSSL patch level for the Node SEA runtime', () => {
  for (const version of ['3.5.10', '3.5.9', '4.1.0', undefined]) {
    assert.throws(() => verifyReleaseRuntime(version), /CVE-2026-120664/);
  }
  verifyReleaseRuntime('3.5.11');
  verifyReleaseRuntime('3.5.12');
});

test('the Node backport requires the exact OpenSSL commit and patch bytes', () => {
  const root = path.resolve(__dirname, '../..');
  const node = {
    version: 'v26.15.1',
    patch: {
      commit: '7b8b76968ed09e0d9b9e4a920f269c4b639953f9',
      sha256: '2c2a48ed62307c0bddde95ee08f51b8becbd80cf54f42a602cc11a90a202bc7c'
    }
  };
  verifyReleaseRuntime('3.5.10', node, root);
  node.patch.sha256 = '0'.repeat(64);
  assert.throws(() => verifyReleaseRuntime('3.5.10', node, root), /SHA-256 mismatch/);
  node.patch.commit = 'unreviewed';
  assert.throws(() => verifyReleaseRuntime('3.5.10', node, root), /CVE-2026-120664/);
});

test('Windows x64 rejects mismatched app and sidecar PE headers, including an ARM64 worker', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-pe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binaries = path.join(root, 'src-tauri', 'binaries');
  fs.mkdirSync(binaries, { recursive: true });
  const files = [
    path.join(root, 'Tagify.exe'),
    path.join(binaries, 'music-backend-x86_64-pc-windows-msvc.exe'),
    path.join(binaries, 'metadata-worker-x86_64-pc-windows-msvc.exe')
  ];
  const header = Buffer.alloc(512);
  header.write('MZ');
  header.writeUInt32LE(128, 60);
  header.write('PE\0\0', 128);
  header.writeUInt16LE(0x20b, 152);
  const write = (file, machine) => {
    header.writeUInt16LE(machine, 132);
    fs.writeFileSync(file, header);
  };
  for (const file of files) write(file, 0x8664);
  checkApplication(root, root);
  for (const file of files) {
    write(file, 0xaa64);
    assert.throws(() => checkApplication(root, root), /Machine 0xaa64/);
    write(file, 0x8664);
  }
  const stub = path.join(root, 'setup.exe');
  header.writeUInt16LE(0x10b, 152);
  write(stub, 0x14c);
  assert.throws(() => checkPE(stub), /Machine 0x14c/);
  checkPE(stub, true);
  write(stub, 0xaa64);
  assert.throws(() => checkPE(stub, true), /Machine 0xaa64/);
  fs.writeFileSync(stub, header.subarray(0, 132));
  assert.throws(() => checkPE(stub), /Invalid Windows PE/);
  header.writeUInt32LE(0xffffffff, 60);
  fs.writeFileSync(stub, header);
  assert.throws(() => checkPE(stub), /Invalid Windows PE/);
});

test('repackaging rejects a stale executable, a mismatched report and changes after compilation', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-binding-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Tagify');
  const current = 'a'.repeat(64);
  const stale = 'b'.repeat(64);
  fs.writeFileSync(file, current);
  const hash = verifyExecutable(file, current);
  assert.throws(() => verifyExecutable(file, stale, hash), /provenance digest/);
  fs.appendFileSync(file, 'changed');
  assert.throws(() => verifyExecutable(file, current, hash), /SHA-256 mismatch/);
  fs.writeFileSync(file, stale);
  assert.throws(() => verifyExecutable(file, current, hash), /provenance digest/);
});

test('security TEST and RELEASE require verified inputs even when the legacy flag is off', () => {
  for (const category of ['security-test', 'release']) {
    const env = { MUSIC_METADATA_BUILD_CATEGORY: category, MUSIC_METADATA_VERIFY_BUILD_INPUTS: '0' };
    assert.equal(buildPolicy(env, false), 'verified');
    assert.equal(buildPolicy(env, true), 'verified');
    assert.equal(buildPolicy({ ...env, TAURI_ENV_DEBUG: 'true' }, true), 'verified');
    assert.throws(() => verifyInputs('.', undefined, 'unknown', process.execPath), /Missing locked/);
  }
  assert.equal(buildPolicy({}, true), 'verified');
  assert.equal(buildPolicy({}, false), 'local-development');
  assert.equal(buildPolicy({ TAURI_ENV_DEBUG: 'true' }, true), 'local-development');
  const testEnv = { MUSIC_METADATA_BUILD_CATEGORY: 'test' };
  assert.equal(buildPolicy(testEnv, true), 'local-test');
  assert.equal(buildPolicy({ ...testEnv, TAURI_CONFIG: JSON.stringify(require('../../src-tauri/tauri.macos.release.conf.json')) }, true), 'verified');
  assert.throws(() => buildPolicy({ MUSIC_METADATA_BUILD_CATEGORY: 'typo' }, true), /Unknown build category/);
});

test('packaging rejects local or stale provenance and inconsistent input manifests', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const target = 'aarch64-apple-darwin';
  const lock = require('../../scripts/build-inputs.lock.json')[target];
  assert.throws(() => verifyReport(root, target, { policy: 'local-test', target }), /Missing verified/);
  assert.throws(() => verifyReport(root, target, { policy: 'verified', target, version: 'old' }), /Missing verified/);
  fs.writeFileSync(path.join(root, 'package.json'), '{}');
  assert.throws(() => verifyInputs(root, lock, target, process.execPath), /SHA-256 mismatch for package.json/);
  assert.throws(() => verifyInputs(root, { ...lock, rust: {} }, target, process.execPath), /Missing locked/);
});

test('serialized runtime provenance preserves the locked patch and rejects changed evidence', () => {
  const target = 'aarch64-apple-darwin';
  const lock = require('../../scripts/build-inputs.lock.json')[target];
  const report = JSON.parse(JSON.stringify({
    policy: 'verified', target, version: require('../../package.json').version,
    node: { ...lock.node, upstream: lock.node },
    python: { ...lock.python, upstream: lock.python },
    buildNode: { version: 'invalid', arch: lock.node.arch }
  }));
  const root = path.resolve(__dirname, '../..');
  assert.throws(() => verifyReport(root, target, report), /Unexpected version or architecture for build Node/);
  report.node.upstream.patch.sha256 = '0'.repeat(64);
  assert.throws(() => verifyReport(root, target, report), /Inconsistent upstream evidence for node/);
});

test('required build evidence rejects absent, inconsistent, and corrupted inputs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-build-inputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'input');
  fs.writeFileSync(file, 'fixture');
  const expected = digest(file);
  assert.equal(verifyDigest(file, expected, 'fixture'), expected);
  assert.throws(() => verifyDigest(file, null, 'fixture'), /Missing locked SHA-256/);
  fs.appendFileSync(file, 'changed');
  assert.throws(() => verifyDigest(file, expected, 'fixture'), /SHA-256 mismatch/);
  const lock = { arch: 'arm64', version: '3.12.16', source: 'publisher', evidence: 'manifest', archiveSha256: expected };
  verifyRuntime(lock, lock.version, lock.arch, 'fixture');
  assert.throws(() => verifyRuntime(lock, lock.version, 'x64', 'fixture'), /Unexpected version or architecture/);
  assert.throws(() => verifyRuntime(lock, '3.12.15', lock.arch, 'fixture'), /Unexpected version or architecture/);
  assert.throws(() => verifyRuntime({ ...lock, evidence: null }, lock.version, lock.arch, 'fixture'), /Missing upstream evidence/);
  assert.throws(() => portablePython(lock, '', dir), /Set MUSIC_METADATA_CPYTHON_ARCHIVE/);
  assert.throws(() => portablePython(lock, file, dir), /CPython distribution archive/);
  assert.equal(fs.existsSync(path.join(dir, 'python')), false);
});

test('verified archive contents and manifest agree before permitting portable Python', {
  skip: spawnSync('tar', ['--version']).status !== 0
}, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-build-inputs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, 'python', 'bin', 'python3.12');
  const library = path.join(dir, 'python', 'lib', 'libpython3.12.dylib');
  for (const file of [executable, library]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, path.basename(file));
  }
  const archive = path.join(dir, 'distribution.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', dir, 'python']);
  const lock = { source: 'publisher', evidence: 'manifest', archiveSha256: digest(archive),
    executableSha256: digest(executable), librarySha256: digest(library) };
  const paths = portablePython(lock, archive, fs.mkdtempSync(path.join(dir, 'valid-')));
  assert.equal(digest(paths.executable), lock.executableSha256);
  assert.equal(digest(paths.library), lock.librarySha256);
  assert.throws(() => portablePython({ ...lock, librarySha256: lock.executableSha256 },
    archive, fs.mkdtempSync(path.join(dir, 'invalid-'))), /CPython shared library/);
});
