#!/usr/bin/env node
import { mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import sharp from 'sharp';

const root = resolve(import.meta.dirname, '..');
const source = resolve(root, 'build/icon.svg');
const output = resolve(root, 'build/icon.png');

mkdir(dirname(output), { recursive: true }).then(() =>
  sharp(source)
    .resize(256, 256)
    .png()
    .toFile(output),
).then(() => {
  console.log('Generated build/icon.png from the tracked SVG source.');
}).catch((error) => {
  console.error(`Icon generation failed: ${error.message}`);
  process.exitCode = 1;
});
