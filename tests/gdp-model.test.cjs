const test = require('node:test');
const assert = require('node:assert/strict');
const GDP = require('../site/gdp-model.js');

const country = { id: 'USA', kind: 'country', name: 'United States' };
const state = { id: 'USA:2:0', kind: 'sub', name: 'Alabama', parent: country };
const county = { id: 'USA:4:0', kind: 'sub', name: 'A county', parent: state };
const dataset = { values: { USA: { value: 60000, year: 2024, method: 'national estimate' }, 'USA:2:0': { value: 42000, year: 2024, method: 'regional estimate' } } };

test('direct regional data retains its year and method without mutating the dataset', () => {
  const result = GDP.lookup(dataset, state, false);
  assert.equal(result.value, 42000);
  assert.equal(result.year, 2024);
  assert.equal(result.method, 'regional estimate');
  assert.equal(result.inherited, false);
  assert.equal(dataset.values[state.id].inherited, undefined);
});

test('an unsupported fine subdivision stays missing unless parent values are explicitly enabled', () => {
  assert.equal(GDP.lookup(dataset, county, false), null);
  const result = GDP.lookup(dataset, county, true);
  assert.equal(result.value, 42000);
  assert.equal(result.areaId, state.id);
  assert.equal(result.areaName, 'Alabama');
  assert.equal(result.inherited, true);
});

test('combined regions and geographic unions are never given an unweighted per-capita average', () => {
  for (const kind of ['combo', 'earth', 'region']) assert.equal(GDP.lookup(dataset, { id: 'mixed', kind, parent: country, members: [state, county] }, true), null);
});

test('invalid and absent GDP values never become a zero-valued local observation', () => {
  assert.equal(GDP.lookup(null, state, true), null);
  assert.equal(GDP.lookup({ values: { [state.id]: { value: null } } }, state, false), null);
  assert.equal(GDP.lookup({ values: { [state.id]: { value: -1 } } }, state, false), null);
  assert.equal(GDP.lookup({ values: { [state.id]: { value: NaN } } }, state, false), null);
});

const otherState = { id: 'USA:2:1', kind: 'sub', name: 'Another state', parent: country };
const thirdState = { id: 'USA:2:2', kind: 'sub', name: 'Third state', parent: country };
const weightedDataset = { unit: '2020 PPP US dollars', values: {
  [state.id]: { value: 20000, year: 2023, sourceId: 'A', population: 100, populationYear: 2023, populationUnit: 'persons' },
  [otherState.id]: { value: 60000, year: 2023, sourceId: 'B', population: 300, populationYear: 2023, populationUnit: 'persons' },
  [thirdState.id]: { value: 40000, year: 2023, sourceId: 'C', population: 100, populationYear: 2023, populationUnit: 'persons' },
} };
const combined = { id: 'combo:test', kind: 'combo', members: [state, otherState] };

test('a compatible combination uses source-year population weights rather than an arithmetic mean', () => {
  const result = GDP.lookup(weightedDataset, combined, false);
  assert.equal(result.value, 50000);
  assert.equal(result.year, 2023);
  assert.equal(result.population, 400);
  assert.equal(result.method, 'population-weighted aggregate of source regions');
  assert.equal(result.inherited, false);
  assert.deepEqual(result.sourceIds, ['A', 'B']);
  assert.equal(weightedDataset.values[state.id].method, undefined);
});

test('mixed observation years, incompatible units and mismatched population years prevent aggregation', () => {
  for (const patch of [{ year: 2022 }, { populationYear: 2022 }, { unit: '2011 international dollars' }, { populationUnit: 'thousands of persons' }]) {
    const changed = structuredClone(weightedDataset);
    Object.assign(changed.values[otherState.id], patch);
    assert.equal(GDP.lookup(changed, combined, true), null);
  }
});

test('missing, invalid and inherited member populations cannot manufacture a combination value', () => {
  for (const patch of [{ population: undefined }, { population: 0 }, { population: -1 }, { population: NaN }, { population: Infinity }, { inherited: true }]) {
    const changed = structuredClone(weightedDataset);
    Object.assign(changed.values[otherState.id], patch);
    assert.equal(GDP.lookup(changed, combined, true), null);
  }
  assert.equal(GDP.lookup(weightedDataset, { ...combined, members: [state, county] }, true), null);
});

test('overlapping parent/child areas and duplicated members are rejected', () => {
  const changed = structuredClone(weightedDataset);
  changed.values[county.id] = { ...changed.values[state.id], sourceId: 'county' };
  assert.equal(GDP.lookup(changed, { ...combined, members: [state, county] }, false), null);
  assert.equal(GDP.lookup(changed, { ...combined, members: [state, state] }, false), null);
  assert.equal(GDP.lookup(changed, { ...combined, members: [state, { ...state }] }, false), null);
});

test('nested disjoint combinations preserve direct leaves and cyclic combinations are rejected', () => {
  const nested = { id: 'combo:outer', kind: 'combo', members: [combined, thirdState] };
  const result = GDP.lookup(weightedDataset, nested, false);
  assert.equal(result.value, 48000);
  assert.equal(result.sourceRegionCount, 3);
  const cyclic = { id: 'combo:cycle', kind: 'combo', members: [] };
  cyclic.members.push(cyclic, state);
  assert.equal(GDP.lookup(weightedDataset, cyclic, false), null);
});
