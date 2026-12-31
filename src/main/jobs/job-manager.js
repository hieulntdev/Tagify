'use strict';

const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const { basename, win32 } = require('node:path');
const { publicError } = require('../../shared/schemas');

class JobManager extends EventEmitter {
  constructor() {
    super();
    this.jobs = new Map();
    this.activeRuns = new Set();
    this.shuttingDown = false;
  }

  create(type, items, processor, options = {}) {
    if (this.shuttingDown) throw Object.assign(new Error('The application is shutting down and cannot start another job.'), { code: 'APP_SHUTTING_DOWN' });
    const id = crypto.randomUUID();
    const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 1));
    const itemStatuses = Object.fromEntries(items.map((item, index) => [this.itemKey(item, index), 'pending']));
    const job = {
      id, type, state: 'queued', total: items.length, processed: 0,
      saved: 0, skipped: 0, failed: 0, conflict: 0,
      matched: 0, noMatch: 0, cancelled: 0,
      currentFile: '', cancelRequested: false, errors: [], results: {}, itemStatuses,
      concurrency, startedAt: Date.now(), _controller: new AbortController(),
      _inProgressStatus: options.inProgressStatus || 'processing',
      _compactProgress: options.compactProgress === true
    };
    Object.assign(job, options.publicData || {});
    this.jobs.set(id, job);
    queueMicrotask(() => {
      const run = this.run(job, items, processor);
      this.activeRuns.add(run);
      run.finally(() => this.activeRuns.delete(run));
    });
    return this.public(job);
  }

  async run(job, items, processor) {
    job.state = 'running';
    this.emitUpdate(job);
    let nextIndex = 0;
    const runNext = async () => {
      while (!job.cancelRequested) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= items.length) return;
        const item = items[index];
        const key = this.itemKey(item, index);
        const currentFile = basename(win32.basename(item.path || item.absolutePath || item.fileId || String(key)));
        job.currentFile = currentFile;
        job.itemStatuses[key] = job._inProgressStatus;
        this.emitUpdate(job);
        let itemError;
        try {
          const result = await processor(item, job, { signal: job._controller.signal, index, key });
          const bucket = result?.status || 'saved';
          if (Object.hasOwn(job, bucket)) job[bucket] += 1;
          else job.saved += 1;
          job.itemStatuses[key] = bucket === 'noMatch' ? 'no-match' : bucket;
          if (result && Object.hasOwn(result, 'result')) job.results[key] = result.result;
        } catch (error) {
          if (job.cancelRequested || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
            job.cancelled += 1;
            job.itemStatuses[key] = 'cancelled';
          } else {
            const bucket = ['FILE_CHANGED', 'OUTPUT_EXISTS', 'DUPLICATE_OUTPUT', 'OUTPUT_CONFLICT', 'RENAME_COLLISION'].includes(error?.code)
              ? 'conflict'
              : 'failed';
            job[bucket] += 1;
            job.itemStatuses[key] = bucket;
            itemError = { path: currentFile, ...publicError(error) };
            job.errors.push(itemError);
          }
        }
        job.processed += 1;
        this.emitUpdate(job, { fileId: key, path: currentFile, status: job.itemStatuses[key], result: job.results[key], error: itemError });
      }
    };
    await Promise.all(Array.from({ length: Math.min(job.concurrency, Math.max(items.length, 1)) }, () => runNext()));
    if (job.cancelRequested) {
      for (const [key, status] of Object.entries(job.itemStatuses)) {
        if (status === 'pending') {
          job.itemStatuses[key] = 'cancelled';
          job.cancelled += 1;
        }
      }
    }
    job.currentFile = '';
    job.state = job.cancelRequested ? 'canceled' : 'completed';
    job.finishedAt = Date.now();
    this.emitUpdate(job);
    this.emit('complete', this.public(job));
    // Published snapshots own their results. History only needs the job
    // counters, item statuses and errors once processing has finished.
    job.results = {};
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return false;
    if (job.state === 'queued' || job.state === 'running') {
      job.cancelRequested = true;
      job._controller.abort();
    }
    return true;
  }

  cancelAll() {
    this.shuttingDown = true;
    return this.cancelActive();
  }

  cancelActive() {
    let canceled = 0;
    for (const job of this.jobs.values()) {
      if (job.state === 'queued' || job.state === 'running') {
        this.cancel(job.id);
        canceled += 1;
      }
    }
    return canceled;
  }

  async resetForImport() {
    this.cancelActive();
    if (!await this.waitForIdle(30000)) return false;
    this.jobs.clear();
    return true;
  }

  hasActiveType(type) {
    return [...this.jobs.values()].some((job) => job.type === type && (job.state === 'queued' || job.state === 'running'));
  }

  async waitForIdle(timeout = 3000) {
    if (!this.activeRuns.size) return true;
    let timer;
    const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeout); });
    const settled = Promise.allSettled([...this.activeRuns]).then(() => true);
    const result = await Promise.race([settled, timedOut]);
    clearTimeout(timer);
    return result;
  }

  emitUpdate(job, item) {
    this.emit('progress', this.public(job), item);
  }

  itemKey(item, index) { return String(item?.fileId || item?.id || index); }

  public(job) {
    const { _controller, _inProgressStatus, _compactProgress, ...safe } = job;
    if (_compactProgress) {
      delete safe.results;
      delete safe.itemStatuses;
    }
    return {
      ...safe,
      errors: _compactProgress ? [] : job.errors.slice(-100),
      percent: job.total ? Math.round((job.processed / job.total) * 1000) / 10 : 0
    };
  }
}

module.exports = { JobManager };
