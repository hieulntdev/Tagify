'use strict';

const fs = require('node:fs');
const { Settings } = require('../../../src/main/services/settings');
const [dir, checkpoint] = process.argv.slice(2);

function stop(stage) {
  if (stage === checkpoint) process.kill(process.pid, 'SIGKILL');
}

let created = 0;
let verified = 0;
let sequence = 0;
const pending = new Map();
process.on('message', ({ id, reply }) => {
  pending.get(id)(reply);
  pending.delete(id);
});
const settings = new Settings(dir, async (_, payload) => {
  if (payload.operation === 'create' && !created) stop('before create');
  const reply = await new Promise(resolve => {
    const id = ++sequence;
    pending.set(id, resolve);
    process.send({ id, payload });
  });
  if (payload.operation === 'create') stop(++created === 1 ? 'first create' : 'all created');
  if (payload.operation === 'get' && created && ++verified === 1) stop('read-back');
  return reply;
});

const rename = fs.renameSync;
fs.renameSync = (...args) => {
  stop('before replace');
  rename(...args);
  stop('after replace');
};
const sync = fs.fsyncSync;
fs.fsyncSync = fd => {
  if (fs.fstatSync(fd).isDirectory()) stop('before directory sync');
  sync(fd);
};

settings.migrate().then(() => process.disconnect());
