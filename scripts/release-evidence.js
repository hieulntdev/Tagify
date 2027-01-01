'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { digest, verifyDigest, verifyInputs } = require('./verify-build-inputs');

const read = file => fs.readFileSync(file, 'utf8');
const json = file => JSON.parse(read(file));
const write = (file, data) => fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const hash = data => createHash('sha256').update(data).digest('hex');
const run = (cwd, command, ...args) => execFileSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const prop = (name, value) => ({ name: 'tagify:' + name, value });
const property = (item, name) => item.properties?.find(p => p.name === 'tagify:' + name)?.value;

function projectFiles(root) {
  return run(root, 'git', 'ls-files', '-z').split('\0')
    .filter(name => name && !['AGENTS.md', 'THIRD_PARTY_COMPONENTS.json'].includes(name));
}

function snapshot(root, vendor, output) {
  if (![vendor, output].every(file => file && path.isAbsolute(file))) throw new Error('Expected absolute paths.');
  const files = projectFiles(root);
  for (const name of fs.readdirSync(path.join(vendor, 'vendor'), { recursive: true })) {
    const entry = fs.lstatSync(path.join(vendor, 'vendor', name));
    if (entry.isFile()) files.push('vendor/' + name);
    else if (!entry.isDirectory()) throw new Error('Unexpected vendor entry ' + name);
  }
  fs.mkdirSync(output, { mode: 0o700 });
  const manifest = [];
  for (const name of files.sort()) {
    const file = path.join(name.startsWith('vendor/') ? vendor : root, name);
    if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular file ' + name);
    const destination = path.join(output, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
    manifest.push(digest(destination) + '  ' + name + '\n');
  }
  fs.writeFileSync(path.join(output, 'SHA256SUMS'), manifest.join(''), { flag: 'wx' });
}

function releaseInputs(env) {
  const inputs = json(path.join(env.CARGO_TARGET_DIR, 'release-inputs.json'));
  if (inputs.run !== env.MUSIC_METADATA_BUILD_RUN) throw new Error('Stale release inputs.');
  return inputs;
}

function verifyInventory(root, target, inventory, source) {
  const lock = require('./build-inputs.lock.json')[target];
  const notices = read(path.join(root, 'THIRD_PARTY_LICENSES/NOTICES.txt'));
  const components = new Map(inventory.components.map(c => [c['bom-ref'], c]));
  if (inventory.bomFormat !== 'CycloneDX' || inventory.specVersion !== '1.6' ||
      inventory.metadata.component.version !== require('../package.json').version ||
      components.size !== inventory.components.length) throw new Error('Invalid release inventory.');
  for (const c of components.values()) {
    const ref = c['bom-ref'];
    const sections = property(c, 'notice-sections');
    if (!property(c, 'coverage') || (!sections && !/^(os\/|file:|asset\/tagify-logo)/u.test(ref))) {
      throw new Error('Missing evidence or notice for ' + ref);
    }
    for (const section of sections?.split(/\s+/u) || []) {
      if (!notices.includes('[' + section + ']')) throw new Error('Missing notice ' + section);
    }
    for (const key of ['source', 'build-recipe']) {
      const file = property(c, key)?.split(/[#!]/u)[0];
      if (file?.startsWith('vendor/') && !fs.statSync(path.join(source, file)).isFile()) {
        throw new Error('Missing source ' + file);
      }
    }
  }
  const expected = {
    ['node/node.js@' + lock.node.version.slice(1)]: lock.node.executableSha256,
    ['python/cpython@' + lock.python.version]: lock.python.archiveSha256
  };
  for (const [ref, value] of Object.entries(expected)) {
    if (components.get(ref)?.hashes?.[0]?.content !== value) throw new Error('Runtime mismatch ' + ref);
  }
  for (const ref of ['file:Tagify', 'file:music-backend', 'file:metadata-worker',
    'rust-std/rust-standard-library@' + lock.rust.version, 'node-vendored/v8@' + process.versions.v8]) {
    if (!components.has(ref)) throw new Error('Missing component ' + ref);
  }
  for (const prefix of ['node-cargo/', 'node-v8/', 'rust-std-vendored/', 'pillow-native/', 'cpython-native/']) {
    if (![...components.keys()].some(ref => ref.startsWith(prefix))) throw new Error('Missing vendor group ' + prefix);
  }
  const crates = read(path.join(root, 'src-tauri/Cargo.lock')).split('[[package]]').slice(1);
  const checksums = new Map();
  for (const entry of crates) {
    const name = entry.match(/^name = "(.+)"$/mu)[1];
    const version = entry.match(/^version = "(.+)"$/mu)[1];
    const checksum = entry.match(/^checksum = "(.+)"$/mu)?.[1];
    if (!checksum && name === 'tagify') continue;
    const ref = 'pkg:cargo/' + name + '@' + version;
    checksums.set(ref, checksum);
    const file = path.join(source, 'vendor/cargo', name + '-' + version + '.crate');
    if (fs.existsSync(file)) verifyDigest(file, checksum, ref);
  }
  for (const [ref, c] of components) {
    if (ref.startsWith('pkg:cargo/') && checksums.get(ref) !== c.hashes?.[0]?.content) {
      throw new Error('Cargo inventory mismatch ' + ref);
    }
  }
  const graph = JSON.parse(run(root, 'cargo', 'metadata', '--offline', '--locked', '--format-version', '1',
    '--filter-platform', target, '--manifest-path', 'src-tauri/Cargo.toml'));
  const packages = new Map(graph.packages.map(p => [p.id, p]));
  for (const pkg of packages.values()) {
    if (pkg.id === graph.resolve.root) continue;
    const file = path.join(source, 'vendor/cargo', pkg.name + '-' + pkg.version + '.crate');
    if (!fs.existsSync(file) && !/^objc2-(app-kit|core-foundation|core-graphics|foundation|io-surface|quartz-core|uniform-type-identifiers|web-kit)$/u.test(pkg.name)) {
      throw new Error('Missing target source ' + pkg.name);
    }
  }
  // Cargo metadata includes inactive optional features. Use the selected target's normal edges.
  const tree = run(root, 'cargo', 'tree', '--offline', '--locked', '--target', target,
    '--manifest-path', 'src-tauri/Cargo.toml', '--edges', 'normal,no-proc-macro', '--prefix', 'none');
  for (const line of tree.trim().split('\n')) {
    const [name, version] = line.split(' ');
    if (name !== 'tagify' && !components.has('pkg:cargo/' + name + '@' + version.slice(1))) {
      throw new Error('Unlisted runtime dependency ' + name);
    }
  }
  return components;
}

function preflight(root, target, env) {
  const directory = env.CARGO_TARGET_DIR;
  const source = env.TAGIFY_RELEASE_SOURCE;
  const inventory = env.TAGIFY_RELEASE_INVENTORY;
  if (![directory, source, inventory].every(file => file && path.isAbsolute(file)) ||
      fs.existsSync(directory) || directory.includes(',')) throw new Error('Expected fresh absolute staging and reviewed inputs.');
  const lock = require('./build-inputs.lock.json')[target];
  verifyInputs(root, lock, target, process.execPath);
  verifyDigest(env.MUSIC_METADATA_CPYTHON_ARCHIVE, lock.python.archiveSha256, 'CPython archive');
  const manifest = read(path.join(source, 'SHA256SUMS'));
  const project = new Set(projectFiles(root));
  const files = [];
  for (const line of manifest.trimEnd().split('\n')) {
    const match = line.match(/^([a-f0-9]{64})  ([\w.+/-]+)$/u);
    if (!match || match[2].split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid source manifest entry.');
    }
    const [, sha, name] = match;
    const file = path.join(source, name);
    if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) throw new Error('Unsafe source path ' + name);
    verifyDigest(file, sha, name);
    if (!name.startsWith('vendor/')) {
      if (!project.delete(name)) throw new Error('Unexpected project file ' + name);
      verifyDigest(path.join(root, name), sha, name);
    }
    files.push(name);
  }
  if (project.size || new Set(files).size !== files.length) throw new Error('Missing or duplicate source files.');
  verifyDigest(path.join(source, 'vendor/node-' + lock.node.version + '.tar.xz'), lock.node.sourceSha256, 'Node source');
  const inventoryHash = verifyDigest(inventory, env.TAGIFY_RELEASE_INVENTORY_SHA256, 'reviewed inventory');
  const vendorManifest = manifest.split('\n').filter(line => line.includes('  vendor/')).join('\n') + '\n';
  if (hash(vendorManifest) !== env.TAGIFY_VENDOR_MANIFEST_SHA256) throw new Error('Unreviewed vendor source set.');
  const components = verifyInventory(root, target, json(inventory), source);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  env.TAGIFY_LINK_MAP = path.join(directory, 'Tagify.map');
  const archive = path.join(directory, 'corresponding-source.tar.gz');
  run(source, 'tar', '--no-xattrs', '--no-mac-metadata', '--uid', '0', '--gid', '0', '--uname', 'root',
    '--gname', 'root', '-s', ',^,Tagify-' + require('../package.json').version + '/,',
    '-czf', archive, 'SHA256SUMS', ...files);
  write(path.join(directory, 'release-inputs.json'), {
    run: env.MUSIC_METADATA_BUILD_RUN, inventoryHash, vendorManifestHash: hash(vendorManifest),
    sourceManifestHash: hash(manifest), sourceArchiveHash: digest(archive),
    noticesHash: digest(path.join(root, 'THIRD_PARTY_LICENSES/NOTICES.txt')),
    cargo: [...components.keys()].filter(ref => ref.startsWith('pkg:cargo/')).sort()
  });
}

function collect(build, env) {
  const inputs = releaseInputs(env);
  const map = read(env.TAGIFY_LINK_MAP);
  if (!map.includes('# Object files:') || !map.includes('# Symbols:') || !map.includes('macos_quit.o')) {
    throw new Error('Missing Tagify link evidence.');
  }
  const compiled = new Map();
  for (const file of fs.readdirSync(path.join(build.directory, 'build'), { recursive: true })) {
    if (!file.endsWith('.rlib')) continue;
    const library = path.join(build.directory, 'build', file);
    const dep = path.join(path.dirname(library), path.basename(library).slice(3, -5) + '.d');
    const pkg = read(dep).match(/\/index\.crates\.io-[^/]+\/([^/]+?)-(\d+\.\d+\.\d+[^/]*)\//u);
    if (pkg) {
      const ref = 'pkg:cargo/' + pkg[1] + '@' + pkg[2];
      const id = path.basename(library).slice(3, -5);
      compiled.set(ref, { sha256: digest(library), inMap: map.includes('.' + id + '.') || map.includes('/lib' + id + '.rlib(') });
    }
  }
  for (const ref of inputs.cargo) {
    if (!compiled.has(ref)) throw new Error('Missing compiled library ' + ref);
  }
  const evidence = {
    run: inputs.run, executableHash: digest(build.executable), mapHash: digest(env.TAGIFY_LINK_MAP),
    rlibs: Object.fromEntries(compiled), profile: 'release', lto: 'thin'
  };
  write(path.join(env.CARGO_TARGET_DIR, 'link-evidence.json'), evidence);
}

function finish(artifact, env) {
  const directory = env.CARGO_TARGET_DIR;
  const inputs = releaseInputs(env);
  const link = json(path.join(directory, 'link-evidence.json'));
  if (link.run !== inputs.run || link.executableHash !== artifact.executableHash || !artifact.dmg ||
      JSON.stringify(artifact.inputs.releaseInputs) !== JSON.stringify(inputs)) {
    throw new Error('Release evidence does not match the build.');
  }
  const inventory = json(env.TAGIFY_RELEASE_INVENTORY);
  verifyDigest(env.TAGIFY_RELEASE_INVENTORY, inputs.inventoryHash, 'inventory');
  artifact.release = {
    source: inputs.sourceArchiveHash, inventory: inputs.inventoryHash,
    linkEvidence: digest(path.join(directory, 'link-evidence.json')), linkerMap: link.mapHash,
    compiledCrates: inputs.cargo.length
  };
  inventory.serialNumber = 'urn:uuid:' + randomUUID();
  inventory.metadata.component.hashes = [{ alg: 'SHA-256', content: artifact.dmg }];
  inventory.metadata.properties = [
    prop('artifact-dmg-sha256', artifact.dmg), prop('source-archive-sha256', inputs.sourceArchiveHash),
    prop('artifact-provenance', hash(JSON.stringify(artifact, null, 2) + '\n')),
    prop('scope', 'macOS ARM64. Conservative distribution inventory including possible static inputs and build-only dependencies.'),
    prop('rust-evidence', 'Cargo.lock, compiled rlibs, dep-info and linker map. Exact inclusion after Thin LTO is unverified.'),
    prop('notice-sha256', inputs.noticesHash), prop('link-evidence-sha256', artifact.release.linkEvidence)
  ];
  for (const c of inventory.components) {
    if (c['bom-ref'].startsWith('file:')) c.hashes = [{ alg: 'SHA-256', content: artifact.binaries[c.name] }];
    if (c['bom-ref'].startsWith('pkg:cargo/')) {
      const library = link.rlibs[c['bom-ref']];
      c.properties.push(prop('rlib-sha256', library.sha256));
      if (library.inMap) c.properties.push(prop('linker-evidence', 'Object recorded in the linker map. Exact surviving code unverified.'));
    }
  }
  write(path.join(directory, 'THIRD_PARTY_COMPONENTS.json'), inventory);
}

if (require.main === module) snapshot(path.resolve(__dirname, '..'), ...process.argv.slice(2));

module.exports = { preflight, releaseInputs, collect, finish, verifyInventory };
