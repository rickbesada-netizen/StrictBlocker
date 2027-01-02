// A short record of every program StrictBlocker closes, and why, so "something
// keeps closing" can be traced to the exact rule. Kept to the last ~300 lines.
// Written by both the app (user) and the protection service (SYSTEM); if a
// writer isn't allowed to write there it just skips.
const fs = require('fs');
const path = require('path');
const { configDir } = require('./paths');

const FILE = () => path.join(configDir(), 'closed-log.txt');
let lines = 0;

function log(image, reason) {
  try {
    const line = new Date().toISOString() + '  ' + String(image) + '  <- ' + String(reason) + '\n';
    fs.appendFileSync(FILE(), line);
    if (++lines % 50 === 0) {
      const all = fs.readFileSync(FILE(), 'utf8').split('\n');
      if (all.length > 400) fs.writeFileSync(FILE(), all.slice(-300).join('\n'));
    }
  } catch (e) {}
}

module.exports = { log };
