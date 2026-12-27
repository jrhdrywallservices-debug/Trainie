#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

// Read package.json
const pkgPath = path.join(__dirname, '..', 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

// Parse current version
const parts = pkg.version.split('.');
const patch = parseInt(parts[2]) + 1;
const newVersion = `${parts[0]}.${parts[1]}.${patch}`;

// Update package.json
pkg.version = newVersion;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

// Update index.html - update the APP_VERSION constant
const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');
html = html.replace(/const APP_VERSION = "v\d+\.\d+\.\d+";/, `const APP_VERSION = "v${newVersion}";`);
fs.writeFileSync(htmlPath, html);

// Update service worker cache version
const swPath = path.join(__dirname, '..', 'public', 'sw.js');
let sw = fs.readFileSync(swPath, 'utf8');
sw = sw.replace(/const CACHE_NAME = 'rumpus-v\d+\.\d+\.\d+';/, `const CACHE_NAME = 'rumpus-v${newVersion}';`);
fs.writeFileSync(swPath, sw);

console.log(`✓ Version bumped to v${newVersion}`);
console.log(`✓ package.json updated`);
console.log(`✓ APP_VERSION constant updated`);
console.log(`✓ Service worker cache updated to rumpus-v${newVersion}`);
