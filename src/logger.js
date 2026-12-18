'use strict';

const enabled = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const wrap = (code) => (value) => (enabled ? `\x1b[${code}m${value}\x1b[0m` : String(value));

const c = {
  bold: wrap('1'),
  dim: wrap('2'),
  red: wrap('31'),
  green: wrap('32'),
  yellow: wrap('33'),
  blue: wrap('34'),
  magenta: wrap('35'),
  cyan: wrap('36'),
};

function rule(width = 78) {
  console.log(c.dim('-'.repeat(width)));
}

function title(text, width = 78) {
  console.log(c.bold(text));
  rule(width);
}

module.exports = { c, enabled, rule, title };
