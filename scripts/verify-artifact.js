'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { digest, verifyDigest, verifyExecutable, verifyReport } = require('./verify-build-inputs');

const binaries = ['Tagify', 'music-backend', 'metadata-worker'];
const run = (program, ...args) => execFileSync(program, args, { encoding: 'utf8' }).trim();

function normalizeLinkEdit(file, signedSize) {
  const bytes = fs.readFileSync(file);
  if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c) {
    throw new Error('Expected a thin ARM64 Mach-O.');
  }
  const end = 32 + bytes.readUInt32LE(20);
  for (let offset = 32; offset < end;) {
    const size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > end) throw new Error('Invalid Mach-O command.');
    if (bytes.readUInt32LE(offset) === 0x19 && size === 72 &&
        bytes.toString('ascii', offset + 8, offset + 24) === '__LINKEDIT\0\0\0\0\0\0') {
      const start = Number(bytes.readBigUInt64LE(offset + 40));
      const length = Number(bytes.readBigUInt64LE(offset + 48));
      const aligned = size => BigInt(Math.ceil(size / 16384) * 16384);
      // Removing a signature leaves the original allocation in the header.
      if (start + length !== bytes.length || bytes.readBigUInt64LE(offset + 32) !== aligned(signedSize - start)) {
        throw new Error('Unexpected __LINKEDIT size.');
      }
      bytes.writeBigUInt64LE(aligned(length), offset + 32);
      fs.writeFileSync(file, bytes);
      return;
    }
    offset += size;
  }
  throw new Error('Missing __LINKEDIT segment.');
}

function compareUnsigned(source, packaged) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-unsigned-'));
  try {
    const copies = [source, packaged].map((file, index) => {
      const copy = path.join(tmp, String(index));
      fs.copyFileSync(file, copy);
      if (run('otool', '-l', copy).includes('LC_CODE_SIGNATURE')) {
        const size = fs.statSync(copy).size;
        run('codesign', '--remove-signature', copy);
        normalizeLinkEdit(copy, size);
      }
      return copy;
    });
    verifyDigest(copies[1], digest(copies[0]), path.basename(packaged) + ' before signing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function verifyApp(app, artifact) {
  run('codesign', '--verify', '--deep', '--strict', app);
  const plist = path.join(app, 'Contents', 'Info.plist');
  const read = key => run('plutil', '-extract', key, 'raw', '-o', '-', plist);
  if (read('CFBundleIdentifier') !== 'com.tagify.tauri' || read('CFBundleVersion') !== artifact.inputs.version ||
      read('CFBundleShortVersionString') !== artifact.inputs.version) throw new Error('Invalid package identity.');
  for (const name of ['LICENSE', 'COPYING.md', 'THIRD_PARTY_LICENSES/NOTICES.txt']) {
    verifyDigest(path.join(app, 'Contents', 'Resources', name), digest(path.join(__dirname, '..', name)), name);
  }
  const licenses = 'THIRD_PARTY_LICENSES/Rust';
  for (const name of fs.readdirSync(path.join(__dirname, '..', licenses), {recursive: true})) {
    const source = path.join(__dirname, '..', licenses, name);
    if (fs.statSync(source).isFile()) {
      verifyDigest(path.join(app, 'Contents', 'Resources', licenses, name), digest(source), name);
    }
  }
  for (const name of binaries) {
    const file = path.join(app, 'Contents', 'MacOS', name);
    if (run('lipo', '-archs', file) !== 'arm64') throw new Error('Invalid architecture for ' + name);
    verifyDigest(file, artifact.binaries[name], name);
  }
  verifyExecutable(path.join(app, 'Contents', 'MacOS', 'Tagify'), artifact.reportHash, artifact.binaries.Tagify);
}

function verifyArtifact(root, directory, artifact, image) {
  const { inputs, reportHash, executableHash, dmg } = artifact;
  verifyReport(root, inputs.target, inputs);
  const file = path.join(root, '.desktop-build', `provenance-${inputs.target}.json`);
  verifyDigest(file, reportHash, 'build inputs');
  if (JSON.stringify(inputs) !== JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')))) {
    throw new Error('Inconsistent artifact provenance.');
  }
  const app = path.join(directory, 'Tagify.app');
  verifyApp(app, artifact);
  const binaryDir = path.join(app, 'Contents', 'MacOS');
  const source = artifact.profile === 'debug' ? 'debug' : 'release';
  const compiled = path.resolve(root, 'src-tauri', process.env.CARGO_TARGET_DIR || 'target', source, 'Tagify');
  verifyExecutable(compiled, reportHash, executableHash);
  compareUnsigned(compiled, path.join(binaryDir, 'Tagify'));
  for (const name of binaries.slice(1)) {
    compareUnsigned(path.join(root, 'src-tauri', 'binaries', `${name}-${inputs.target}`), path.join(binaryDir, name));
  }
  if (!dmg) return;
  image ??= path.join(directory, `Tagify_${inputs.version}_aarch64.dmg`);
  verifyDigest(image, dmg, 'DMG');
  run('hdiutil', 'verify', image);
  const mount = fs.mkdtempSync(path.join(os.tmpdir(), 'tagify-mount-'));
  try {
    run('hdiutil', 'attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, image);
    try {
      verifyApp(path.join(mount, 'Tagify.app'), artifact);
    } finally {
      run('hdiutil', 'detach', mount);
    }
  } finally {
    fs.rmdirSync(mount);
  }
}

function recordArtifact(root, build, executableHash, includeDmg) {
  const bundle = path.join(build.directory, 'bundle');
  const app = path.join(bundle, 'macos', 'Tagify.app');
  const image = path.join(bundle, 'dmg', `Tagify_${build.report.version}_aarch64.dmg`);
  const artifact = {
    inputs: build.report, reportHash: build.reportHash, executableHash, profile: path.basename(build.directory),
    binaries: Object.fromEntries(binaries.map(name => [name, digest(path.join(app, 'Contents', 'MacOS', name))])),
    dmg: includeDmg ? digest(image) : null
  };
  verifyArtifact(root, path.dirname(app), artifact, image);
  return artifact;
}

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const directory = path.resolve(process.argv[2]);
  const artifact = JSON.parse(fs.readFileSync(path.join(directory, 'provenance.json'), 'utf8'));
  if (!artifact.dmg) throw new Error('Missing DMG provenance.');
  verifyArtifact(root, directory, artifact);
  console.log('Verified Tagify.app and DMG against build provenance.');
}

module.exports = { recordArtifact, verifyArtifact, compareUnsigned };
