(function (root) {
  'use strict';
  function directValue(dataset, node) {
    const own = dataset.values[node.id];
    return own && Number.isFinite(own.value) && own.value > 0 ? own : null;
  }
  function combinedValue(dataset, node) {
    if (typeof dataset.unit !== 'string' || !dataset.unit.trim()) return null;
    const leaves = [], seenNodes = new Set(), seenIds = new Set();
    function collect(member) {
      if (!member || seenNodes.has(member)) return false;
      seenNodes.add(member);
      if (member.kind === 'combo') {
        return Array.isArray(member.members) && member.members.length > 0 && member.members.every(collect);
      }
      if (!member.id || member.kind === 'earth' || member.kind === 'region' || seenIds.has(member.id)) return false;
      seenIds.add(member.id);
      leaves.push(member);
      return true;
    }
    if (!collect(node) || leaves.length < 2) return null;
    // A parent and one of its descendants overlap even if both have observations.
    for (const member of leaves) {
      const ancestors = new Set();
      for (let parent = member.parent; parent; parent = parent.parent) {
        if (ancestors.has(parent) || seenIds.has(parent.id)) return null;
        ancestors.add(parent);
      }
    }
    let year = null, population = 0, weighted = 0;
    const sourceIds = [];
    for (const member of leaves) {
      // Never use a parent estimate to manufacture a subdivision's weight/value.
      const value = directValue(dataset, member);
      if (!value || !Number.isInteger(value.year) || value.year <= 0 || value.inherited === true
          || !Number.isFinite(value.population) || value.population <= 0
          || value.populationYear !== value.year || value.populationUnit !== 'persons'
          || (value.unit && value.unit !== dataset.unit)) return null;
      if (year !== null && year !== value.year) return null;
      year = value.year;
      population += value.population;
      weighted += value.value * value.population;
      sourceIds.push(value.sourceId || member.id);
    }
    const result = weighted / population;
    if (!Number.isFinite(result) || !Number.isFinite(population) || !(result > 0)) return null;
    return { value: result, year, unit: dataset.unit, population, populationYear: year,
      populationUnit: 'persons', areaId: node.id, inherited: false,
      sourceIds, sourceRegionCount: leaves.length,
      method: 'population-weighted aggregate of source regions' };
  }
  function lookup(dataset, node, allowParent) {
    if (!dataset || !node || !dataset.values) return null;
    if (node.kind === 'combo') return combinedValue(dataset, node);
    if (node.kind === 'earth' || node.kind === 'region') return null;
    const own = directValue(dataset, node);
    if (own) return Object.assign({}, own, { areaId: node.id, inherited: false });
    if (!allowParent) return null;
    for (let parent = node.parent; parent; parent = parent.parent) {
      const value = dataset.values[parent.id];
      if (value && Number.isFinite(value.value) && value.value > 0) {
        return Object.assign({}, value, { areaId: parent.id, areaName: parent.name, inherited: true });
      }
    }
    return null;
  }
  const api = { lookup };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LayerMapGDP = api;
})(typeof window !== 'undefined' ? window : globalThis);
