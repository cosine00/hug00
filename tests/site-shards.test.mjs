import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseCSV } from '../scripts/lib/timeline-sources.mjs';

const root = process.env.HUGO_TEST_OUTPUT || 'public';
const read = p => fs.readFileSync(p, 'utf8');
const json = p => JSON.parse(read(p));
const decode = s => s.replace(/&#34;|&quot;/g, '"').replace(/&amp;/g, '&').replace(/&#39;/g, "'");
const skip = fs.existsSync(path.join(root, 'exercise/index.html')) ? false : 'Run Hugo first';
function chunks(dir) {
  return fs.readdirSync(dir).filter(x => /^\d+\.json$/.test(x)).sort((a, b) => parseInt(a) - parseInt(b)).flatMap((file, i) => {
    assert.equal(parseInt(file), i, 'shards must have consecutive indices');
    const data = json(path.join(dir, file)).items;
    assert.ok(data.length > 0 && data.length <= 24);
    return data;
  });
}
test('exercise card shards and metadata retain every original activity', { skip }, () => {
  const html = read(path.join(root, 'exercise/index.html'));
  const data = json(path.join(root, html.match(/metaUrl:\s*"([^"]+)"/)[1]));
  const cards = chunks(path.join(root, html.match(/cardBase:\s*"([^"]+)"/)[1]));
  const source = [...json('assets/activities.json'), ...json('assets/act.json')];
  assert.equal(data.length, source.length); assert.equal(cards.length, source.length);
  const ids = cards.map(s => Number(s.match(/data-run-id="([^"]+)"/)[1]));
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort((a, b) => a - b), source.map(r => r.run_id).sort((a, b) => a - b));
  data.forEach((run, i) => { assert.equal(run._card, i); assert.equal(Number(run.run_id), ids[i]); });
  for (let i = 1; i < data.length; i++) assert.ok(data[i - 1].start_date_local >= data[i].start_date_local);
  assert.equal((html.match(/class="runCard /g) || []).length, 12, 'HTML only contains first twelve cards');
});
test('per-year exercise geometry retains exact polylines without initial full embedding', { skip }, () => {
  const html = read(path.join(root, 'exercise/index.html'));
  const paths = JSON.parse(html.match(/tracks:\s*(\{[^\n]+\})/)[1]);
  const raw = Object.assign({}, ...Object.values(paths).map(p => json(path.join(root, p))));
  const geometry = Object.fromEntries(Object.entries(raw).map(([id, line]) => [String(Number(id)), line]));
  assert.equal(Object.keys(geometry).length, Object.keys(raw).length, 'normalization must not collide');
  for (const r of [...json('assets/activities.json'), ...json('assets/act.json')]) assert.equal(geometry[String(r.run_id)], r.summary_polyline || '');
  assert.ok(!html.includes('mapbox-gl.js'), 'external SDK is loaded by the map opener');
});
for (const kind of ['books', 'movies']) {
  test(kind + ' all/year shards preserve complete source order, URLs and year coverage', { skip }, () => {
    const html = read(path.join(root, kind, 'index.html'));
    const base = html.match(/id="collection-list" data-base="([^"]+)"/)[1];
    const counts = JSON.parse(decode(html.match(/data-counts="([^"]+)"/)[1]));
    const rows = parseCSV(read('assets/data/douban/' + (kind === 'books' ? 'book' : 'movie') + '.csv')).slice(1);
    const all = chunks(path.join(root, base, 'all'));
    assert.equal(all.length, rows.length); assert.equal(counts.all, rows.length);
    all.forEach((card, i) => {
      assert.ok(card.includes(rows[i][1].replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')));
      assert.ok(card.includes('loading="lazy"')); assert.ok(card.includes('width="150" height="220"'));
      assert.ok(decode(card).includes(rows[i][5]));
    });
    const years = [...new Set(rows.map(r => r[11].slice(0, 4)))];
    assert.deepEqual(Object.keys(counts).filter(y => y !== 'all').sort(), years.sort());
    for (const year of years) {
      const part = chunks(path.join(root, base, year));
      assert.deepEqual(part, all.filter((_, i) => rows[i][11].startsWith(year)));
      assert.equal(part.length, counts[year]);
    }
    assert.equal((html.match(/class="sc-gKAaRy dfdORB"/g) || []).length, 24);
  });
}
