'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { digest, verifyDigest } = require('./verify-build-inputs');
const { verifyInventory } = require('./release-evidence');
const { verifyArtifact } = require('./verify-artifact');

const root = path.resolve(__dirname, '..');
const [candidate, source, sbom, output] = process.argv.slice(2);
if (![candidate, source, sbom, output].every(file => file && path.isAbsolute(file))) {
  throw new Error('Expected absolute paths for candidate, corresponding source, SBOM and new asset directory.');
}
const version = require('../package.json').version;
const installer = `Tagify_${version}_aarch64.dmg`;
const provenance = path.join(candidate, 'provenance.json');
const artifact = JSON.parse(fs.readFileSync(provenance, 'utf8'));
if (artifact.profile !== 'release' || artifact.inputs.category !== 'release' ||
    artifact.inputs.target !== 'aarch64-apple-darwin' || !artifact.dmg) {
  throw new Error('Expected a verified Wave 1 release build.');
}
verifyArtifact(root, candidate, artifact);
const approvedSource = verifyDigest(source, process.env.TAGIFY_CORRESPONDING_SOURCE_SHA256, 'approved corresponding source');
const reviewedSbom = verifyDigest(sbom, process.env.TAGIFY_SBOM_SHA256, 'reviewed candidate SBOM');
const inventory = JSON.parse(fs.readFileSync(sbom, 'utf8'));
const properties = new Map(inventory.metadata.properties.map(item => [item.name, item.value]));
const evidence = artifact.inputs.releaseInputs;
const stage = process.env.CARGO_TARGET_DIR;
if (!evidence || !artifact.release || !stage || !path.isAbsolute(stage)) {
  throw new Error('Missing release build evidence.');
}
verifyDigest(path.join(stage, 'THIRD_PARTY_COMPONENTS.json'), reviewedSbom, 'build SBOM');
verifyDigest(path.join(stage, 'link-evidence.json'), artifact.release.linkEvidence, 'link evidence');
verifyDigest(path.join(stage, 'corresponding-source.tar.gz'), approvedSource, 'build source');
const sourceDir = process.env.TAGIFY_RELEASE_SOURCE;
verifyDigest(path.join(sourceDir, 'SHA256SUMS'), evidence.sourceManifestHash, 'source manifest');
const components = verifyInventory(root, artifact.inputs.target, inventory, sourceDir);
const link = JSON.parse(fs.readFileSync(path.join(stage, 'link-evidence.json'), 'utf8'));
if (inventory.bomFormat !== 'CycloneDX' || inventory.metadata.component.version !== version ||
    properties.get('tagify:artifact-dmg-sha256') !== artifact.dmg ||
    inventory.metadata.component.hashes?.[0]?.content !== artifact.dmg ||
    properties.get('tagify:artifact-provenance') !== digest(provenance) ||
    properties.get('tagify:source-archive-sha256') !== approvedSource ||
    evidence.sourceArchiveHash !== approvedSource || artifact.release.source !== approvedSource ||
    properties.get('tagify:notice-sha256') !== evidence.noticesHash ||
    properties.get('tagify:link-evidence-sha256') !== artifact.release.linkEvidence ||
    link.executableHash !== artifact.executableHash || link.run !== artifact.inputs.run ||
    link.mapHash !== artifact.release.linkerMap || evidence.cargo.length !== artifact.release.compiledCrates ||
    inventory.compositions?.some(item => !['complete', 'incomplete'].includes(item.aggregate))) {
  throw new Error('Inconsistent release inventory or build evidence.');
}
for (const ref of evidence.cargo) {
  if (!link.rlibs[ref] || !components.get(ref)?.properties.some(p =>
    p.name === 'tagify:rlib-sha256' && p.value === link.rlibs[ref].sha256)) {
    throw new Error('Missing compiled component ' + ref);
  }
}
for (const [name, sha] of Object.entries(artifact.binaries)) {
  if (components.get('file:' + name)?.hashes?.[0]?.content !== sha) throw new Error('SBOM mismatch ' + name);
}

const resources = path.join(candidate, 'Tagify.app', 'Contents', 'Resources');
const notices = path.join(resources, 'THIRD_PARTY_LICENSES');
verifyDigest(path.join(notices, 'NOTICES.txt'), evidence.noticesHash, 'notices');
const files = {
  [installer]: path.join(candidate, installer),
  'provenance.json': provenance,
  'THIRD_PARTY_COMPONENTS.json': sbom,
  'corresponding-source.tar.gz': source,
  'LICENSE': path.join(resources, 'LICENSE'),
  'COPYING.md': path.join(resources, 'COPYING.md')
};
const expected = {
  [installer]: artifact.dmg,
  'THIRD_PARTY_COMPONENTS.json': reviewedSbom,
  'corresponding-source.tar.gz': approvedSource,
  'LICENSE': digest(path.join(root, 'LICENSE')),
  'COPYING.md': digest(path.join(root, 'COPYING.md'))
};
fs.mkdirSync(output, { mode: 0o700 });
for (const [name, file] of Object.entries(files)) {
  const destination = path.join(output, name);
  fs.copyFileSync(file, destination, fs.constants.COPYFILE_EXCL);
  verifyDigest(destination, expected[name] ?? digest(file), name);
}
const noticeArchive = path.join(output, 'THIRD_PARTY_LICENSES.zip');
execFileSync('ditto', ['-c', '-k', '--keepParent', notices, noticeArchive]);
const checksums = [...Object.keys(files), path.basename(noticeArchive)]
  .map(name => `${digest(path.join(output, name))}  ${name}\n`).join('');
fs.writeFileSync(path.join(output, 'SHA256SUMS'), checksums, { flag: 'wx' });
execFileSync('shasum', ['-a', '256', '-c', 'SHA256SUMS'], { cwd: output, stdio: 'inherit' });
