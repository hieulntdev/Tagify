const CACHE_LIMIT = 400;

export class GridArtwork {
  cache = new Map();
  pending = new Map();
  loading = false;

  constructor(read, onReady) {
    this.read = read;
    this.onReady = onReady;
  }

  // Replace the queue on every page or viewport change. Only the current
  // request can outlive a page, since the metadata worker processes serially.
  update(records, firstVisible, endVisible, drafts) {
    this.pending.clear();
    if (!records.length) this.cache.clear();
    const enqueue = (record) => {
      const { fileId } = record;
      const hash = record.artwork?.[0]?.imageHash;
      const cached = this.cache.get(fileId);
      if (cached) {
        this.cache.delete(fileId);
        if (cached.hash === hash) this.cache.set(fileId, cached);
      }
      if (hash && !drafts.has(fileId) && !this.cache.has(fileId)) {
        this.pending.set(fileId, hash);
      }
    };
    records.slice(firstVisible, endVisible).forEach(enqueue);
    records.slice(0, firstVisible).forEach(enqueue);
    records.slice(endVisible).forEach(enqueue);
    if (!this.loading && this.pending.size) this.load();
  }

  url(record, draft) {
    if (draft) return draft.mode === 'replace' ? draft.thumbnailDataUrl : null;
    const cached = this.cache.get(record.fileId);
    return cached && cached.hash === record.artwork?.[0]?.imageHash ? cached.url : null;
  }

  async load() {
    this.loading = true;
    while (this.pending.size) {
      const [fileId, hash] = this.pending.entries().next().value;
      let url = null;
      try {
        url = await this.read(fileId, hash);
      } catch {
        // An unreadable cover should leave the music icon in place.
      }
      if (this.pending.get(fileId) !== hash) continue;
      this.pending.delete(fileId);
      this.cache.set(fileId, { hash, url });
      if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value);
      if (url) this.onReady(fileId, url);
    }
    this.loading = false;
  }
}
