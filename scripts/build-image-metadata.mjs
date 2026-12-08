import fs from 'node:fs/promises';
import path from 'node:path';
import { imageDimensions } from './lib/image-dimensions.mjs';

const target = 'data/imageDimensions.json';
let dimensions = {};
try { dimensions = JSON.parse(await fs.readFile(target, 'utf8')); } catch {}
const sources = new Set();
async function scan(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await scan(file);
    else if (/\.(md|html)$/.test(file)) {
      const text = await fs.readFile(file, 'utf8');
      for (const m of text.matchAll(/!\[[^\]]*\]\(<?([^\s)>]+)>?|<img\b[^>]*\bsrc=["']([^"']+)/gi)) {
        sources.add((m[1] || m[2]).replace(/&amp;/g, '&').split('#')[0]);
      }
    }
  }
}
await scan('content');
const remote = process.argv.includes('--remote');
const budget = Number(process.argv.find(x => x.startsWith('--budget-ms='))?.split('=')[1] || 20000);
const end = Date.now() + budget;
let added = 0;
const queue = [...sources].filter(src => !dimensions[src]).reverse();
async function worker() {
  while (queue.length && Date.now() < end) {
    const src = queue.shift();
    try {
      let buffer;
      if (/^https?:/.test(src)) {
        // Only fetch the author's own image host, not arbitrary third-party URLs.
        if (!remote || new URL(src).hostname !== 'img.hux.ink') continue;
        const r = await fetch(src, { headers: { Range: 'bytes=0-131071' }, signal: AbortSignal.timeout(Math.min(3000, Math.max(1, end - Date.now()))) });
        if (!r.ok) continue;
        const reader = r.body.getReader();
        const chunks = []; let bytes = 0;
        while (bytes < 131072) {
          const { done, value } = await reader.read(); if (done) break;
          chunks.push(value); bytes += value.length;
        }
        await reader.cancel(); buffer = Buffer.concat(chunks);
      } else {
        const file = path.resolve('static', src.replace(/^\//, ''));
        if (!file.startsWith(path.resolve('static') + path.sep)) continue;
        buffer = await fs.readFile(file);
      }
      const size = imageDimensions(buffer);
      if (size?.width > 0 && size?.height > 0) { dimensions[src] = size; added++; }
    } catch { /* Unknown dimensions stay unknown; builds remain usable offline. */ }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
await fs.mkdir('data', { recursive: true });
await fs.writeFile(target, JSON.stringify(dimensions, null, 2) + '\n');
console.log(`Image metadata: ${added} added, ${Object.keys(dimensions).length} known, ${sources.size} referenced; remote=${remote}`);
