'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const target = 'x86_64-pc-windows-msvc';

function checkPE(file, nsisStub = false) {
  const fd = fs.openSync(file, 'r');
  const dos = Buffer.alloc(64);
  const header = Buffer.alloc(26);
  try {
    const invalid = new Error(`Invalid Windows PE header: ${file}`);
    if (fs.readSync(fd, dos, 0, dos.length, 0) !== dos.length || dos.readUInt16LE(0) !== 0x5a4d) throw invalid;
    const offset = dos.readUInt32LE(60);
    if (offset < dos.length || fs.readSync(fd, header, 0, header.length, offset) !== header.length ||
        header.readUInt32LE(0) !== 0x4550) throw invalid;
    const machine = header.readUInt16LE(4);
    const magic = header.readUInt16LE(24);
    if (machine === 0x8664 && magic === 0x20b) return;
    // NSIS can use a 32-bit launcher for an x64 application. Never allow it for the payload.
    if (nsisStub && machine === 0x14c && magic === 0x10b) return;
    throw new Error(`Expected Windows x64 PE for ${file}, got Machine 0x${machine.toString(16)}.`);
  } finally {
    fs.closeSync(fd);
  }
}

function checkHost(host, node) {
  const architecture = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    '[System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture'], { encoding: 'utf8' }).trim();
  if (host !== target || process.arch !== 'x64' || architecture !== 'X64') {
    throw new Error('Tagify requires a native Windows x64 host, Rust MSVC and Node x64.');
  }
  checkPE(process.execPath);
  checkPE(node);
}

function checkPython(python, venv) {
  checkPE(python);
  const [platform, base] = execFileSync(python, ['-I', '-c',
    'import sys, sysconfig; print(sys.implementation.name, sysconfig.get_platform(), sys.maxsize.bit_length()); print(sys._base_executable)'
  ], { encoding: 'utf8' }).trim().split(/\r?\n/u);
  if (platform !== 'cpython win-amd64 63') throw new Error(`Expected Windows x64 CPython: ${python}`);
  checkPE(base);
  if (!venv) return;
  const site = path.join(venv, 'Lib', 'site-packages');
  for (const file of fs.readdirSync(site, { recursive: true })) {
    if (/\.(pyd|dll|exe)$/iu.test(file)) checkPE(path.join(site, file));
  }
}

function checkApplication(root, directory) {
  checkPE(path.join(directory, 'Tagify.exe'));
  for (const name of ['music-backend', 'metadata-worker']) {
    checkPE(path.join(root, 'src-tauri', 'binaries', `${name}-${target}.exe`));
  }
}

function checkInstallers(directory, bundles) {
  for (const kind of bundles) {
    if (!['nsis', 'msi'].includes(kind)) throw new Error(`Unsupported Windows installer: ${kind}`);
    const folder = path.join(directory, 'bundle', kind);
    const suffix = kind === 'msi' ? '_x64_en-US.msi' : '_x64-setup.exe';
    const file = path.join(folder, `Tagify_${require('../package.json').version}${suffix}`);
    if (kind === 'nsis') {
      checkPE(file, true);
      continue;
    }
    const template = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(New-Object -ComObject WindowsInstaller.Installer).SummaryInformation($env:TAGIFY_MSI_PATH, 0).Property(7)'
    ], { encoding: 'utf8', env: { ...process.env, TAGIFY_MSI_PATH: file } }).trim();
    if (!/^x64(?:;|$)/iu.test(template)) throw new Error(`Expected x64 MSI template for ${file}.`);
  }
}

module.exports = { checkPE, checkHost, checkPython, checkApplication, checkInstallers };
