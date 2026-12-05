const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const GDP = require('../site/gdp-model.js');
const dataset = JSON.parse(fs.readFileSync(path.join(__dirname, '../site/data/gdp-us-bea-2024.json'), 'utf8'));
const entries = Object.entries(dataset.values);
const byFips = new Map(entries.map(([id, value]) => [value.sourceId, { id, ...value }]));

test('BEA county layer keeps a separate explicit 2024 dollar basis with verified U.S. PPP numeraire', () => {
  assert.equal(dataset.unit, '2024 international dollars (US PPP = 1)');
  assert.equal(dataset.source.pppConversionFactor, 1);
  assert.match(dataset.source.method, /No regional price adjustment/);
  assert.match(dataset.source.gdpTable, /^CAGDP1__ALL_AREAS_/);
  assert.match(dataset.source.populationTable, /^CAINC1__ALL_AREAS_/);
  assert.ok(dataset.coverage.countyValues >= 3000);
  assert.equal(byFips.size, entries.length);
});

test('all BEA observations use positive same-year population and reconcile to total GDP', () => {
  for (const [id, value] of entries) {
    assert.ok(id === 'USA' || id.startsWith('USA:'), id);
    assert.match(value.sourceId, /^\d{5}$/);
    assert.equal(value.year, 2024);
    assert.equal(value.populationYear, 2024);
    assert.equal(value.populationUnit, 'persons');
    assert.ok(Number.isFinite(value.population) && value.population > 0);
    assert.ok(Number.isFinite(value.value) && value.value > 0);
    assert.ok(Math.abs(value.value * value.population - value.gdpTotal) < Math.max(0.01, value.gdpTotal * 1e-12));
  }
});

test('San Francisco uses GDP thousands converted to dollars, not personal income or an unconverted total', () => {
  const sf = byFips.get('06075');
  assert.ok(sf);
  assert.equal(sf.id, 'USA:4:1387');
  assert.equal(sf.gdpTotal, 275434512000);
  assert.equal(sf.population, 820945);
  assert.equal(sf.value, 275434512000 / 820945);
});

test('same-name Washington counties remain separate and combined BEA county/city areas are not assigned to a single county', () => {
  assert.ok(byFips.has('41067')); // Washington County, Oregon.
  assert.ok(byFips.has('42125')); // Washington County, Pennsylvania.
  assert.notEqual(byFips.get('41067').id, byFips.get('42125').id);
  assert.equal(byFips.has('51919'), false); // Fairfax + Fairfax city + Falls Church.
  assert.equal(byFips.has('51918'), false); // Dinwiddie + Colonial Heights + Petersburg.
});

test('compatible San Francisco and Alameda county combinations use source population weights', () => {
  const sf = byFips.get('06075'), alameda = byFips.get('06001');
  const combined = { id: 'combo:bay-test', kind: 'combo', members: [
    { id: sf.id, kind: 'sub' }, { id: alameda.id, kind: 'sub' },
  ] };
  const result = GDP.lookup(dataset, combined, false);
  assert.equal(result.year, 2024);
  assert.equal(result.method, 'population-weighted aggregate of source regions');
  assert.equal(result.value, (sf.gdpTotal + alameda.gdpTotal) / (sf.population + alameda.population));
});
