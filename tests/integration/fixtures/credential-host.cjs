'use strict';

function mockCredentialHost() {
  const values = new Map();
  let locked = false;
  return ({ operation, key, value }) => {
    switch (operation) {
      case 'lock':
        if (locked) return { code: 'SETTINGS_BUSY' };
        locked = true;
        return { ok: true };
      case 'unlock':
        locked = false;
        return { ok: true };
      case 'check':
        return { configured: values.has(key) };
      case 'get':
        return { value: values.get(key) ?? null };
      case 'create':
        if (values.has(key)) return { code: 'CREDENTIAL_CONFLICT' };
        // fall through to the common write
      case 'set':
        if (!locked) return { code: 'CREDENTIAL_DENIED' };
        values.set(key, value);
        return { ok: true };
      default:
        return { code: 'CREDENTIAL_INVALID' };
    }
  };
}

module.exports = { mockCredentialHost };
