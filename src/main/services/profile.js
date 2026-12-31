'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const unix = process.platform !== 'win32';
const { O_DIRECTORY = 0, O_NOFOLLOW = 0, O_NONBLOCK = 0, O_RDONLY } = fs.constants;
const denied = () => Object.assign(new Error('The application profile is not private.'), { code: 'EACCES' });

function openPrivate(target, directory = false) {
  const before = fs.lstatSync(target);
  const correctType = (info) => directory ? info.isDirectory() : info.isFile() && info.nlink === 1;
  if (!correctType(before) || (unix && before.uid !== process.getuid())) throw denied();
  const fd = fs.openSync(target, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (directory ? O_DIRECTORY : 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!correctType(actual) || actual.dev !== before.dev || actual.ino !== before.ino ||
        (unix && actual.uid !== process.getuid())) throw denied();
    if (unix) {
      if (process.platform === 'darwin') {
        // /dev/fd on macOS does not expose the underlying ACL. Check the
        // named entry and revalidate its identity against the open handle.
        const listing = execFileSync('/bin/ls', ['-ldben', path.resolve(target)], {
          stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: { LC_ALL: 'C' }
        });
        const after = fs.lstatSync(target);
        if (after.dev !== actual.dev || after.ino !== actual.ino ||
            /^\s*\d+:.*\ballow\b/mu.test(listing)) throw denied();
      }
      const allowed = directory ? 0o700 : 0o600;
      if (directory && (actual.mode & allowed) !== allowed) throw denied();
      const mode = actual.mode & allowed;
      if ((actual.mode & 0o7777) !== mode) fs.fchmodSync(fd, mode);
      if ((fs.fstatSync(fd).mode & 0o7777) !== mode) throw denied();
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function privateDirectory(target) {
  fs.mkdirSync(target, { mode: 0o700, recursive: true });
  if (unix) fs.closeSync(openPrivate(target, true));
  else if (!fs.lstatSync(target).isDirectory()) throw denied();
}

function readProfileFile(folder, name) {
  const fd = openPrivate(path.join(folder, name));
  try { return fs.readFileSync(fd); }
  finally { fs.closeSync(fd); }
}

module.exports = { privateDirectory, readProfileFile };
