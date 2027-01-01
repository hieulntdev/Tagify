'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { buildPolicy, verifiedBuild, verifyExecutable } = require('./verify-build-inputs');
const { recordArtifact } = require('./verify-artifact');

const root = path.resolve(__dirname, '..');
const [command, ...args] = process.argv.slice(2);
const env = { ...process.env };
const run = (...options) => execFileSync(process.execPath, [require.resolve('@tauri-apps/cli/tauri.js'), ...options],
  { cwd: root, env, stdio: 'inherit' });

function build() {
  const debug = args.includes('--debug') || args.includes('-d');
  const custom = args.includes('--config') || args.includes('-c') || args.some(arg => arg.startsWith('--config='));
  const policy = buildPolicy({ ...env, TAURI_ENV_DEBUG: String(debug), TAURI_CONFIG: custom ? 'custom' : '{}' }, true);
  if (command !== 'build' || policy !== 'verified' || args.includes('--no-bundle') || args.includes('--help')) {
    run(command, ...args);
    if (process.platform === 'win32' && command === 'build' && !args.includes('--help')) {
      const directory = path.resolve(root, 'src-tauri', env.CARGO_TARGET_DIR || 'target', debug ? 'debug' : 'release');
      const { checkApplication, checkInstallers } = require('./windows-architecture');
      checkApplication(root, directory);
      if (!args.includes('--no-bundle')) {
        const option = args.findIndex(arg => arg === '-b' || arg === '--bundles' || arg.startsWith('--bundles='));
        const selected = option < 0 ? 'nsis,msi' : args[option].split('=')[1] || args[option + 1];
        checkInstallers(directory, selected.split(','));
      }
    }
    return;
  }
  if (args.some(arg => ['--target', '-t', '--runner', '-r', '--no-sign'].includes(arg) ||
      arg.startsWith('--target=') || arg.startsWith('--runner='))) {
    throw new Error('Verified packaging requires a native signed build with the default runner.');
  }
  const target = execFileSync('rustc', ['-vV'], { encoding: 'utf8' }).match(/^host: (.+)$/m)[1];
  const separator = args.indexOf('--');
  const options = separator < 0 ? args : args.slice(0, separator);
  const cargo = separator < 0 ? [] : args.slice(separator);
  env.MUSIC_METADATA_BUILD_RUN = randomUUID();
  env.TAURI_ENV_DEBUG = String(debug);
  const release = env.MUSIC_METADATA_BUILD_CATEGORY === 'release';
  const evidence = release && require('./release-evidence');
  if (release) evidence.preflight(root, target, env);
  run('build', '--no-bundle', ...options, ...cargo);
  const build = verifiedBuild(root, target, env);
  env.MUSIC_METADATA_BUILD_EXECUTABLE = verifyExecutable(build.executable, build.reportHash);
  if (release) evidence.collect(build, env);
  run('bundle', '--no-binary-patching', ...options);
  verifyExecutable(build.executable, build.reportHash, env.MUSIC_METADATA_BUILD_EXECUTABLE);
  const output = path.join(root, '.desktop-build', `artifact-${target}.json`);
  const includeDmg = !options.some(arg => ['--bundles', '-b'].includes(arg) || arg.startsWith('--bundles='))
    || options.some(arg => arg.split(/[=,]/u).includes('dmg'));
  const artifact = recordArtifact(root, build, env.MUSIC_METADATA_BUILD_EXECUTABLE, includeDmg);
  if (release) evidence.finish(artifact, env);
  fs.writeFileSync(output, JSON.stringify(artifact, null, 2) + '\n');
  console.log('Verified package provenance:', output);
}

build();
