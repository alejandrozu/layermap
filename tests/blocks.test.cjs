// City blocks (site/blocks.js) on a synthetic street grid: 4 × 3 blocks, one divided street, one sidewalk drawn
// as its own line, an area border a few metres off the streets.
const test = require('node:test');
const assert = require('node:assert/strict');
const { build } = require('../site/blocks.js');

const lat0 = 40, dx = 1 / (111320 * Math.cos(lat0 * Math.PI / 180)), dy = 1 / 110574; // degrees per metre
const P = (x, y) => [x * dx, lat0 + y * dy];                                          // metres → lon/lat
const line = (pts, k = 's', n = '') => ({ c: pts.flatMap(([x, y]) => P(x, y)), k, n });

// area: 400 m × 300 m, its border 3 m outside the outer streets (as a simplified census border would be)
const rings = [[P(-3, -3), P(403, -3), P(403, 303), P(-3, 303)].flat()];
const lines = [
  line([[0, -50], [0, 350]], 's', 'West St'), line([[100, -50], [100, 350]], 's', 'First Ave'),
  line([[195, -50], [195, 350]], 's', 'Grand Blvd'), line([[205, -50], [205, 350]], 's', 'Grand Blvd'), // divided street
  line([[300, -50], [300, 350]], 's', 'Third Ave'), line([[400, -50], [400, 350]], 's', 'East St'),
  line([[-50, 0], [450, 0]], 's', 'South St'), line([[-50, 100], [450, 100]], 's', 'Mid St'),
  line([[-50, 200], [450, 200]], 's', 'High St'), line([[-50, 300], [450, 300]], 's', 'North St'),
  line([[104, 0], [104, 300]], 'p', 'First Ave'),                                                  // its sidewalk
];
// one building in the middle of every block
const blds = [];
for (const cx of [50, 150, 250, 350]) for (const cy of [50, 150, 250]) blds.push(...P(cx - 15, cy - 15), ...P(cx + 15, cy + 15));

const r = build({ rings, lines, blds });
const ringPts = idx => { const pts = []; for (const ai of idx) { const a = r.arcs[ai < 0 ? ~ai : ai], q = []; for (let i = 0; i < a.length; i += 2) q.push([(a[i]) / dx, (a[i + 1] - lat0) / dy]); if (ai < 0) q.reverse(); pts.push(...(pts.length ? q.slice(1) : q)); } return pts; };

test('one block per street-bounded cell', () => {
  assert.equal(r.blocks.length, 12);
  for (const b of r.blocks) assert.ok(b.w > 0, 'every block has its building');
});

test('the blocks cover the area exactly once', () => {
  const total = r.blocks.reduce((s, b) => s + b.m2, 0);
  assert.ok(Math.abs(total - 406 * 306) < 5, 'total ' + total);
});

// x of every north–south edge (over 5 m) of the blocks' outlines
const vertical = () => { const xs = new Set(); for (const b of r.blocks) { const p = ringPts(b.rings[0]); for (let i = 1; i < p.length; i++) if (Math.abs(p[i][0] - p[i - 1][0]) < 0.05 && Math.abs(p[i][1] - p[i - 1][1]) > 5) xs.add(Math.round(p[i][0])); } return [...xs].sort((a, b) => a - b); };

test('a divided street is split down its median', () => {
  assert.ok(r.stats.medians >= 1);
  assert.deepEqual(vertical().filter(x => x > 180 && x < 220), [200]);
  // the middle row, away from the area's border: each side of the divided street gets exactly half of it
  const at = (x, y) => r.blocks.find(b => { const p = ringPts(b.rings[0]), xs = p.map(q => q[0]), ys = p.map(q => q[1]); return Math.min(...xs) < x && Math.max(...xs) > x && Math.min(...ys) < y && Math.max(...ys) > y; });
  assert.ok(Math.abs(at(150, 150).m2 - 100 * 100) <= 1, 'west of the median ' + at(150, 150).m2);
  assert.ok(Math.abs(at(250, 150).m2 - 100 * 100) <= 1, 'east of the median ' + at(250, 150).m2);
});

test('a sidewalk line does not make a block; the block reaches the street centre line', () => {
  assert.ok(!vertical().includes(104), 'no edge along the sidewalk');
  assert.ok(vertical().includes(100));
});

test('neighbouring blocks share their border arcs', () => {
  const uses = new Map();
  for (const b of r.blocks) for (const ring of b.rings) for (const ai of ring) { const k = ai < 0 ? ~ai : ai; uses.set(k, (uses.get(k) || 0) + 1); }
  assert.ok([...uses.values()].some(n => n === 2));
  assert.ok([...uses.values()].every(n => n <= 2));
});

test('blocks are named after the streets along them', () => {
  assert.ok(r.blocks.every(b => b.names.length >= 2));
});
