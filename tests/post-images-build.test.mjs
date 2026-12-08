import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

test('Hugo image transformation preserves authored attributes, uses real metadata and leaves unknown sizes unset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hugo-image-fixture-'));
  try {
    for (const sub of ['content', 'data', 'layouts/partials', 'layouts/_default']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    fs.copyFileSync('layouts/partials/post-images.html', path.join(dir, 'layouts/partials/post-images.html'));
    fs.writeFileSync(path.join(dir, 'hugo.toml'), 'baseURL="https://example.test/"\n[markup.goldmark.renderer]\nunsafe=true\n');
    fs.writeFileSync(path.join(dir, 'data/imageDimensions.json'), JSON.stringify({ 'https://example.test/known.jpg?a=1&b=2': { width: 640, height: 480 } }));
    fs.writeFileSync(path.join(dir, 'layouts/_default/single.html'), '{{ partial "post-images.html" .Content | safeHTML }}');
    fs.writeFileSync(path.join(dir, 'content/images.md'), '---\ntitle: Images\n---\n<img src="https://example.test/known.jpg?a=1&amp;b=2" alt="known">\n\n<img src="https://example.test/unknown.jpg" alt="unknown">\n\n<img src="https://example.test/authored.jpg" width="90" height="120" loading="eager" alt="authored">');
    execFileSync('hugo', ['--source', dir], { stdio: 'pipe' });
    const html = fs.readFileSync(path.join(dir, 'public/images/index.html'), 'utf8');
    const imgs = html.match(/<img\b[^>]*>/g);
    assert.equal(imgs.length, 3);
    assert.match(imgs[0], /width="640" height="480"/); assert.match(imgs[0], /loading="eager"/);
    assert.match(imgs[1], /loading="lazy"/); assert.doesNotMatch(imgs[1], /\b(?:width|height)=/);
    assert.match(imgs[2], /width="90" height="120" loading="eager"/);
    imgs.forEach(img => assert.match(img, /decoding="async"/));
  } finally {
    // Remove only the exact directory created above, within the explicit temp root.
    const resolved = fs.realpathSync(dir), tempRoot = fs.realpathSync(os.tmpdir());
    if (resolved.startsWith(tempRoot + path.sep)) fs.rmSync(resolved, { recursive: true, force: true });
  }
});
