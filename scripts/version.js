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

// Update index.html
const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
let html = fs.readFileSync(htmlPath, 'utf8');
html = html.replace(/content: "v\d+\.\d+\.\d+";/, `content: "v${newVersion}";`);
fs.writeFileSync(htmlPath, html);

console.log(`✓ Version bumped to v${newVersion}`);
