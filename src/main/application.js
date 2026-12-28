'use strict';

const { version, description, author, repository, licenseName, copyright } = require('../../package.json');
const application = {
  version: process.env.MUSIC_METADATA_APP_VERSION || version,
  description, author, repository, license: licenseName, copyright
};
const userAgent = `Tagify/${application.version}`;

module.exports = { application, userAgent };
