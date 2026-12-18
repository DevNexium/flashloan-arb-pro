'use strict';

const { formatUnits, parseUnits } = require('ethers');

/** Formats a raw integer amount with token decimals: thousands separators, capped fraction digits. */
function fmtAmount(value, decimals = 18, { maxFrac = 6 } = {}) {
  const raw = formatUnits(value, decimals);
  let [whole, frac = ''] = raw.split('.');
  if (maxFrac >= 0) frac = frac.slice(0, maxFrac);
  frac = frac.replace(/0+$/, '');
  const negative = whole.startsWith('-');
  const digits = negative ? whole.slice(1) : whole;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}${grouped}${frac ? `.${frac}` : ''}`;
}

/** Parses a human amount ("1.5") into raw integer units. */
function parseAmount(value, decimals = 18, name = 'amount') {
  const s = String(value).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`Invalid ${name} "${value}": expected a non-negative decimal number`);
  // Guard against scientific notation and whitespace-only or signed inputs above; parseUnits handles
  // decimal rounding exactly.
  try {
    return parseUnits(s, decimals);
  } catch (err) {
    throw new Error(`Invalid ${name} "${value}" for ${decimals} decimals`);
  }
}

/** Converts a raw integer amount into a float (display / USD maths only). */
function toFloat(value, decimals = 18) {
  return Number(formatUnits(value, decimals));
}

function fmtUsd(n) {
  const negative = n < 0;
  const abs = Math.abs(n);
  const [whole, frac = ''] = abs.toFixed(abs >= 1000 ? 0 : 2).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}$${grouped}${frac ? `.${frac}` : ''}`;
}

function fmtSignedUsd(n) {
  return `${n >= 0 ? '+' : '-'}$${fmtUsd(Math.abs(n)).slice(1)}`;
}

function fmtPrice(n) {
  if (!Number.isFinite(n)) return 'n/a';
  if (n >= 1000) return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (n >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4 });
  return n.toLocaleString('en-US', { maximumFractionDigits: 6 });
}

function fmtGwei(wei) {
  const gwei = Number(formatUnits(wei, 9));
  if (gwei >= 1) return `${gwei.toFixed(gwei >= 100 ? 0 : 2)} gwei`;
  return `${gwei.toPrecision(3)} gwei`;
}

function fmtPct(bps) {
  return `${(Number(bps) / 100).toFixed(2)}%`;
}

function pad(str, width, align = 'left') {
  const s = String(str);
  if (s.length >= width) return s;
  return align === 'right' ? s.padStart(width) : s.padEnd(width);
}

module.exports = { fmtAmount, parseAmount, toFloat, fmtUsd, fmtSignedUsd, fmtPrice, fmtGwei, fmtPct, pad };
