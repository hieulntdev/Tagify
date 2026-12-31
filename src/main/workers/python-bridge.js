'use strict';

const { EventEmitter } = require('node:events');
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { AppError, publicError } = require('../../shared/schemas');

class PythonBridge extends EventEmitter {
  constructor({ appRoot, workerExecutable, databasePath, timeout = 30000 }) {
    super();
    this.appRoot = appRoot;
    this.workerExecutable = workerExecutable;
    this.databasePath = databasePath;
    this.timeout = timeout;
    this.pending = new Map();
    this.unfinishedWrites = new Set();
    this.sequence = 0;
    this.process = null;
    this.ready = false;
    this.stopping = false;
    this.stopPromise = null;
  }

  static candidates(appRoot) {
    const configured = process.env.MUSIC_METADATA_PYTHON || process.env.PYTHON;
    return [
      configured,
      path.join(appRoot, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
      process.platform === 'win32' ? 'py' : 'python3',
      'python'
    ].filter(Boolean);
  }

  resolvePython() {
    for (const command of PythonBridge.candidates(this.appRoot)) {
      if (command.includes(path.sep) && !fs.existsSync(command)) continue;
      const probeArgs = path.basename(command).toLowerCase() === 'py' ? ['-3', '--version'] : ['--version'];
      const result = spawnSync(command, probeArgs, { encoding: 'utf8', timeout: 3000, windowsHide: true });
      if (!result.error && result.status === 0) return { command, prefix: probeArgs[0] === '-3' ? ['-3'] : [] };
    }
    const error = new Error('Python 3 was not found. Run scripts/setup.sh or install Python 3.9+.');
    error.code = 'WORKER_UNAVAILABLE';
    throw error;
  }

  async start() {
    if (this.process && this.ready) return;
    this.stopping = false;
    let command = this.workerExecutable;
    let args = [];
    if (!command) {
      const python = this.resolvePython();
      command = python.command;
      args = [...python.prefix, '-u', path.join(this.appRoot, 'backend', 'worker.py')];
    }
    this.process = spawn(command, args, {
      cwd: this.appRoot,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, MUSIC_METADATA_DB: this.databasePath },
      detached: process.platform !== 'win32'
    });
    // Worker libraries and the native bootloader can write arbitrary text to stderr.
    // Only documented status lines cross into the renderer.
    const diagnostics = readline.createInterface({ input: this.process.stderr, crlfDelay: Infinity });
    let reported = false;
    diagnostics.on('line', (line) => {
      if (/^(?:\[Lyrics\] (?:Source: editor\/LRCLIB draft|(?:Plain|Synced): (?:Available|Empty|Unchanged)|Synced lines: \d+|Output format: (?:FLAC|OGG|OPUS|MP3|M4A|AIFF|WAV|UNKNOWN)|Embedded field\/frame: (?:LYRICS\/UNSYNCEDLYRICS \(\+SYNCEDLYRICS compatibility\)|USLT|©lyr|Unsupported)|Embedded write: Success|Read-back verification: Passed|External LRC: (?:Written and verified|Not requested)|Save\/read-back verification: Failed \([A-Z_]+\))|Worker error \[[A-Z_]+\]\.|Ignored malformed JSON request\.|Unexpected worker error\.|Could not record failed save\.|The metadata worker could not open the application profile\.)$/u.test(line)) {
        this.emit('diagnostic', line);
      } else if (!reported) {
        reported = true;
        this.emit('diagnostic', 'The worker reported an additional diagnostic.');
      }
    });
    this.process.once('error', () => this.failAll('WORKER_UNAVAILABLE', 'The metadata worker could not be started.'));
    this.process.once('exit', (code, signal) => {
      this.ready = false;
      this.process = null;
      this.unfinishedWrites.clear();
      if (!this.stopping) {
        this.failAll('WORKER_UNAVAILABLE', `Metadata worker stopped (${signal || code}).`);
        this.emit('unavailable');
      }
    });

    this.lines = readline.createInterface({ input: this.process.stdout, crlfDelay: Infinity });
    this.lines.on('line', (line) => this.handleLine(line));
    // A one-file worker unpacks its interpreter before it can answer the first request.
    const startupTimeout = this.workerExecutable ? 30000 : 10000;
    const result = await this.request('ping', {}, startupTimeout, true);
    if (!result?.workerVersion) throw Object.assign(new Error('Metadata worker handshake failed.'), { code: 'WORKER_UNAVAILABLE' });
    this.ready = true;
    return result;
  }

  handleLine(line) {
    let message;
    try { message = JSON.parse(line); } catch {
      this.emit('diagnostic', 'Ignored malformed worker response.');
      return;
    }
    if (message.event) {
      this.emit('event', message);
      return;
    }
    this.unfinishedWrites.delete(message.requestId);
    const pending = this.pending.get(message.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.requestId);
    if (message.ok) pending.resolve(message.result);
    else {
      const error = publicError(new AppError(message.error?.code, message.error?.message, message.error?.details));
      pending.reject(new AppError(error.code, error.message, error.details));
    }
  }

  request(action, payload = {}, timeout = this.timeout, allowStarting = false, allowStopping = false) {
    if (!this.process || (!this.ready && !allowStarting) || (this.stopping && !allowStopping)) {
      return Promise.reject(new AppError('WORKER_UNAVAILABLE', 'The metadata worker is unavailable.'));
    }
    const requestId = `req-${Date.now()}-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        // A timed-out request can still be writing on the serial worker.
        if (['save_metadata', 'rename_apply', 'preflight_output', 'recover_output', 'clear_cache'].includes(action)) this.unfinishedWrites.add(requestId);
        reject(new AppError('WORKER_TIMEOUT', `Worker request timed out: ${action}`));
      }, timeout);
      this.pending.set(requestId, { resolve, reject, timer });
      this.process.stdin.write(`${JSON.stringify({ requestId, action, payload })}\n`, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new AppError('WORKER_UNAVAILABLE', 'The metadata worker stopped responding.'));
      });
    });
  }

  failAll(code, message) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new AppError(code, message));
    }
    this.pending.clear();
  }

  signalProcessTree(child, signal) {
    if (!child || child.exitCode !== null || child.signalCode) return;
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else if (child.pid) {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
      } else child.kill(signal);
    } catch { /* The owned worker may already have exited. */ }
  }

  waitForExit(child, timeout) {
    if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { cleanup(); resolve(false); }, timeout);
      const onExit = () => { cleanup(); resolve(true); };
      const cleanup = () => { clearTimeout(timer); child.removeListener('exit', onExit); };
      child.once('exit', onExit);
    });
  }

  stop({ gracefulTimeout = 3000, forceTimeout = 1500 } = {}) {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = (async () => {
      this.stopping = true;
      const child = this.process;
      if (!child) { this.ready = false; return; }
      try { await this.request('shutdown', {}, gracefulTimeout, true, true); } catch { /* Fall through to owned-process termination. */ }
      if (!await this.waitForExit(child, 250)) {
        this.signalProcessTree(child, 'SIGTERM');
        if (!await this.waitForExit(child, forceTimeout)) {
          this.signalProcessTree(child, 'SIGKILL');
          await this.waitForExit(child, 500);
        }
      }
      this.lines?.close();
      this.failAll('WORKER_STOPPED', 'Metadata worker stopped during application shutdown.');
      if (this.process === child) this.process = null;
      this.ready = false;
    })();
    return this.stopPromise;
  }
}

module.exports = { PythonBridge };
