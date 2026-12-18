#!/usr/bin/env node
'use strict';

/**
 * Packages the desktop UI as a standalone Windows application folder using @electron/packager.
 *
 *   npm run package
 *
 * Output: dist/Flashloan-Arb-Pro-win32-x64/Flashloan-Arb-Pro.exe (double-click to launch; no Node.js needed).
 *
 * The Electron runtime is copied from:
 *   1. the folder named by the ELECTRON_ZIP_DIR environment variable (must contain electron-v<version>-win32-x64.zip)
 *   2. .cache/electron in this project
 *   3. the downloaded copy in the OS temp folder (if present)
 *   4. otherwise @electron/packager downloads it automatically
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { packager } = require('@electron/packager');

const ROOT = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const electronPkg = require('electron/package.json');

const PLATFORM = process.platform === 'win32' ? 'win32' : process.platform;
const ARCH = process.arch === 'ia32' ? 'ia32' : process.arch;
const ZIP_NAME = `electron-v${electronPkg.version}-${PLATFORM}-${ARCH}.zip`;

function findElectronZipDir() {
  const candidates = [
    process.env.ELECTRON_ZIP_DIR,
    path.join(ROOT, '.cache', 'electron'),
    path.join(os.tmpdir(), 'opencode'),
    path.join(os.tmpdir(), 'electron-zips'),
  ].filter(Boolean);
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, ZIP_NAME))) return dir;
    } catch {
      // ignore unreadable candidates
    }
  }
  return null;
}

/**
 * Paths that must not be bundled into the app. @electron/packager calls this with paths like
 * "/app/main.js" (relative to the project root, forward slashes, leading slash).
 */
function shouldIgnore(file) {
  let rel = String(file).replace(/\\/g, '/');
  const rootNorm = ROOT.replace(/\\/g, '/');
  if (rel.startsWith(`${rootNorm}/`)) rel = rel.slice(rootNorm.length + 1);
  rel = rel.replace(/^\/+/, '');
  if (rel === '' || rel === '.') return false;
  if (/^(dist|test|state|\.cache|\.git|\.vscode|\.idea|coverage)(\/|$)/.test(rel)) return true;
  if (rel === 'node_modules/.cache' || rel.startsWith('node_modules/.cache/')) return true;
  // Never bundle real environment files (they may hold a private key); the example file is harmless.
  const base = path.posix.basename(rel);
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example')) return true;
  if (
    rel === 'README.md' ||
    rel === '.gitignore' ||
    rel === 'hardhat.config.cjs' ||
    rel === 'package-lock.json' ||
    rel === 'scripts/smoke-app.js' ||
    rel === 'scripts/smoke-mock.js' ||
    rel === 'scripts/package-app.js'
  ) {
    return true;
  }
  return false;
}

async function main() {
  const zipDir = findElectronZipDir();
  const outDir = path.join(ROOT, 'dist');

  const options = {
    dir: ROOT,
    out: outDir,
    name: 'Flashloan-Arb-Pro',
    executableName: 'Flashloan-Arb-Pro',
    platform: PLATFORM,
    arch: ARCH,
    overwrite: true,
    asar: true,
    prune: true,
    appVersion: pkg.version,
    appCopyright: 'Flashloan-Arb-Pro',
    win32metadata: {
      CompanyName: 'Flashloan-Arb-Pro',
      FileDescription: 'Flashloan-Arb-Pro - arbitrage trading console',
      ProductName: 'Flashloan-Arb-Pro',
      OriginalFilename: 'Flashloan-Arb-Pro.exe',
    },
    ignore: shouldIgnore,
    quiet: true,
  };
  if (zipDir) {
    options.electronZipDir = zipDir;
    console.log(`Using Electron runtime zip from ${zipDir}`);
  } else {
    console.log(`No local ${ZIP_NAME} found; @electron/packager will download Electron ${electronPkg.version}.`);
  }

  console.log(`Packaging Flashloan-Arb-Pro ${pkg.version} for ${PLATFORM}-${ARCH}...`);
  const appPaths = await packager(options);
  for (const appPath of appPaths) {
    const exe = PLATFORM === 'win32' ? path.join(appPath, 'Flashloan-Arb-Pro.exe') : path.join(appPath, 'Flashloan-Arb-Pro');
    console.log(`Built ${appPath}`);
    console.log(`Executable: ${exe} (${fs.existsSync(exe) ? 'present' : 'MISSING'})`);
  }
  console.log('Done. Double-click Flashloan-Arb-Pro.exe to launch the UI.');
}

main().catch((err) => {
  console.error('Packaging failed:', err && err.stack ? err.stack : String(err));
  process.exit(1);
});
