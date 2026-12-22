'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

function readJsonFile(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

module.exports = { CLAUDE_HOME, CODEX_HOME, readJsonFile };
