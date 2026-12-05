#!/usr/bin/env python3
"""Match frozen GDP PPP estimates to LayerMap units without inherited local values.

Inputs are the Kummu et al. Zenodo v4 tables/GeoPackages and LayerMap's
country/subdivision metadata with decoded geographic bounding boxes.
"""
from __future__ import annotations

import argparse
import collections
import csv
import hashlib
import json
import math
import re
from pathlib import Path
import sqlite3
import struct
import unicodedata
import urllib.request

RECORD = 'https://zenodo.org/records/18429133'
FILES = {
    'adm0.csv': 'tabulated_adm0_gdp_perCapita.csv',
    'adm1.csv': 'tabulated_adm1_gdp_perCapita.csv',
    'adm2.csv': 'tabulated_adm2_gdp_perCapita.csv',
    'adm1_metaData.csv': 'adm1_metaData.csv',
    'adm1.gpkg': 'polyg_adm1_gdp_perCapita_1990_2024.gpkg',
    'adm2.gpkg': 'polyg_adm2_gdp_perCapita_1990_2024.gpkg',
}
COUNTRY_ALIASES = {'PSX': 'PSE', 'SDS': 'SSD'}
YEAR = 2024
MIN_IOU = 0.90
MIN_MARGIN = 0.05
# Source reporting geographies confirmed from table contents and LayerMap index.
# These disambiguate identically named city/province/region nodes; they do not
# bypass the boundary-envelope test.
REGIONAL_LEVELS = {'ARG': 1, 'AUS': 1, 'BEL': 2, 'BGR': 2, 'BRA': 2, 'CAN': 1,
                   'CHN': 2, 'DEU': 3, 'ESP': 2, 'FRA': 2, 'IDN': 2, 'IND': 2,
                   'ITA': 3, 'JPN': 2, 'MEX': 2, 'NLD': 2, 'POL': 2, 'ROU': 2,
                   'RUS': 2, 'TUR': 2, 'ZAF': 1}
MODEL_LEVELS = {'USA': 4, 'BRA': 5, 'CHN': 3}


def normal_name(value):
    return ''.join(c for c in unicodedata.normalize('NFKD', value).casefold()
                   if c.isalnum())


def name_keys(value, country):
    """Remove only documented administrative label affixes, never fuzzy names."""
    text = ''.join(c for c in unicodedata.normalize('NFKD', value).casefold()
                   if not unicodedata.combining(c)).strip()
    variants = {text}
    suffix = r'\s+(?:county|district|prefecture|province|region|state|municipality|city|borough|census area|planning region|oblast|krai|republic|rayon)$'
    prefix = r'^(?:city of|province of|region of|prov\.|provincia de|region de(?: la| los| las|l)?|republic of)\s+'
    for _ in range(2):
        variants |= {re.sub(suffix, '', text).strip() for text in list(variants)}
        variants |= {re.sub(prefix, '', text).strip() for text in list(variants)}
    if country == 'ESP':
        # The map uses bilingual labels such as Alicante/Alacant. Source
        # geography and bbox must still match the complete same province.
        variants |= {part.strip() for text in list(variants) for part in text.split('/')}
    return {normal_name(text) for text in variants if text}


def positive(value):
    try:
        result = float(value)
        return result if math.isfinite(result) and result > 0 else None
    except (ValueError, TypeError):
        return None


def iou(a, b):
    if not a or not b or len(a) != 4 or len(b) != 4:
        return 0
    intersection = max(0, min(a[2], b[2]) - max(a[0], b[0])) * max(0, min(a[3], b[3]) - max(a[1], b[1]))
    total = max(0, a[2] - a[0]) * max(0, a[3] - a[1]) + max(0, b[2] - b[0]) * max(0, b[3] - b[1]) - intersection
    return intersection / total if total else 0


def rows(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        return list(csv.DictReader(stream))


def gid(value):
    return str(int(float(value)))


def envelopes(path, field):
    """Use GeoPackage's geographic XY envelope, without geometry libraries."""
    result = {}
    with sqlite3.connect(path) as database:
        table = database.execute('SELECT table_name FROM gpkg_contents').fetchone()[0]
        for key, blob in database.execute(f'SELECT "{field}", geom FROM "{table}"'):
            if key is None or not blob or blob[:2] != b'GP' or not ((blob[3] >> 1) & 7):
                continue
            endian = '<' if blob[3] & 1 else '>'
            west, east, south, north = struct.unpack(endian + '4d', blob[8:40])
            result[gid(key)] = [west, south, east, north]
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source-dir', type=Path, required=True)
    parser.add_argument('--regions', type=Path, required=True)
    parser.add_argument('--output', type=Path, default=Path('site/data/gdp-global-2024.json'))
    parser.add_argument('--audit', type=Path, help='Full unresolved-record audit; defaults to the source cache, outside public assets.')
    parser.add_argument('--audit-summary', type=Path, default=Path('site/data/gdp-global-2024-audit-summary.json'))
    parser.add_argument('--download', action='store_true')
    args = parser.parse_args()
    if args.audit is None:
        args.audit = args.source_dir / 'crosswalk-audit.json'
    args.source_dir.mkdir(parents=True, exist_ok=True)
    for local, remote in FILES.items():
        target = args.source_dir / local
        if args.download and not target.exists():
            urllib.request.urlretrieve(f'{RECORD}/files/{remote}?download=1', target)
        if not target.is_file():
            parser.error(f'Missing {target}. Supply --download or an existing source cache.')

    units = json.loads(args.regions.read_text(encoding='utf8'))
    unit_by_id = {r['id']: r for r in units}
    app_by_country_name = collections.defaultdict(list)
    for unit in units:
        if unit['level'] > 0:
            country = COUNTRY_ALIASES.get(unit['country'], unit['country'])
            for key in name_keys(unit['name'], country):
                app_by_country_name[(country, key)].append(unit)

    country_rows, regional_rows, model_rows = [rows(args.source_dir / name) for name in ('adm0.csv', 'adm1.csv', 'adm2.csv')]
    national_by_iso = {r['iso3']: r for r in country_rows}
    metadata = {r['iso3']: r for r in rows(args.source_dir / 'adm1_metaData.csv')}
    regional_envelopes = envelopes(args.source_dir / 'adm1.gpkg', 'GID_nmbr')
    model_envelopes = envelopes(args.source_dir / 'adm2.gpkg', 'adm2ID')
    regional_ids = {r['GID_nmbr'] for r in regional_rows}
    values = {}
    audit = {'sourceRowsSkipped': [], 'appUnitsUnmatched': [], 'ambiguousAppUnits': [], 'countryAliases': COUNTRY_ALIASES}
    proposals = collections.defaultdict(list)

    for unit in units:
        if unit['level'] != 0:
            continue
        iso = COUNTRY_ALIASES.get(unit['country'], unit['country'])
        source = national_by_iso.get(iso)
        value = positive(source[str(YEAR)]) if source else None
        if value:
            values[unit['id']] = {'value': value, 'sourceId': f'adm0:{iso}', 'method': 'national estimate', 'year': YEAR,
                                  'sourceCountry': iso, 'sourceName': source['Country'], 'match': 'country code',
                                  'reportedYears': metadata.get(iso, {}).get('YearRanges0', 'not specified')}

    def consider(row, name, source_id, method, bbox, priority):
        iso = row['iso3']
        base = {'sourceId': source_id, 'country': iso, 'name': name, 'method': method}
        value = positive(row.get(str(YEAR)))
        reason = None
        if '\ufffd' in name:
            reason = 'corrupt source name; no guessed alias'
        elif not value:
            reason = 'no positive finite value for requested year'
        elif not bbox:
            reason = 'missing source envelope'
        candidates = {unit['id']: unit for key in name_keys(name, iso)
                      for unit in app_by_country_name.get((iso, key), [])}
        candidates = list(candidates.values())
        expected = REGIONAL_LEVELS.get(iso) if method == 'harmonized regional series' else MODEL_LEVELS.get(iso)
        if expected is not None:
            candidates = [unit for unit in candidates if unit['level'] == expected]
        ranked = sorted([(iou(unit.get('bbox'), bbox), unit) for unit in candidates], key=lambda item: item[0], reverse=True) if not reason else []
        if not reason and not ranked:
            reason = 'no exact normalized country/name match'
        elif not reason and ranked[0][0] < MIN_IOU:
            reason = 'boundary envelope mismatch'
        elif not reason and len(ranked) > 1 and ranked[1][0] >= MIN_IOU and ranked[0][0] - ranked[1][0] < MIN_MARGIN:
            reason = 'multiple equally strong app geography matches'
        if reason:
            audit['sourceRowsSkipped'].append(dict(base, reason=reason))
            return
        score, unit = ranked[0]
        # Parent chain must exist and remain in this same source country.
        current, seen = unit, set()
        while current['level'] > 0:
            if current['id'] in seen or current['parent'] not in unit_by_id:
                reason = 'incomplete or cyclic app ancestry'
                break
            seen.add(current['id'])
            current = unit_by_id[current['parent']]
            if COUNTRY_ALIASES.get(current['country'], current['country']) != iso:
                reason = 'app ancestry crosses country'
                break
        if reason:
            audit['sourceRowsSkipped'].append(dict(base, reason=reason))
            return
        result = {'value': value, 'sourceId': source_id, 'method': method, 'year': YEAR,
                  'sourceCountry': iso, 'sourceName': name, 'match': 'normalized name/administrative label and boundary envelope',
                  'bboxIoU': round(score, 6)}
        if method == 'harmonized regional series':
            result['reportedYears'] = metadata.get(iso, {}).get('YearRanges', 'not specified')
        proposals[unit['id']].append((priority, score, result))

    for row in regional_rows:
        if row['Subnat'] in ('NA', ''):
            # National fallback rows must never be labelled as local GDP.
            continue
        consider(row, row['Subnat'], 'adm1:' + row['GID_nmbr'], 'harmonized regional series', regional_envelopes.get(row['GID_nmbr']), 2)
    for row in model_rows:
        if row['adm2ID'] in regional_ids or '.' not in row['GID_2']:
            # Retained reporting units are processed above; whole-country rows
            # are national observations, not newly measured subdivision values.
            continue
        consider(row, row['NAME_2'], 'adm2:' + row['adm2ID'], 'modeled downscaling', model_envelopes.get(row['adm2ID']), 1)

    for unit_id, candidates in proposals.items():
        ranked = sorted(candidates, key=lambda c: (c[0], c[1]), reverse=True)
        if len(ranked) > 1 and ranked[0][0] == ranked[1][0] and ranked[0][1] - ranked[1][1] < MIN_MARGIN:
            audit['ambiguousAppUnits'].append({'id': unit_id, 'sourceIds': [r[2]['sourceId'] for r in ranked]})
            continue
        values[unit_id] = ranked[0][2]

    for unit in units:
        if unit['id'] not in values:
            audit['appUnitsUnmatched'].append({key: unit[key] for key in ('id', 'country', 'level', 'name', 'type')})

    methods = collections.Counter(r['method'] for r in values.values())
    countries = collections.Counter(unit_by_id[key]['country'] for key in values)
    subdivision_countries = {unit_by_id[key]['country'] for key, row in values.items() if row['method'] != 'national estimate'}
    country_methods = collections.defaultdict(collections.Counter)
    for key, row in values.items():
        country_methods[unit_by_id[key]['country']][row['method']] += 1
    coverage = {'matchedUnits': len(values), 'national': methods['national estimate'],
                'regional': methods['harmonized regional series'], 'modeled': methods['modeled downscaling'],
                'matchedCountries': len(countries), 'appUnitsConsidered': len(units),
                'subdivisionUnits': methods['harmonized regional series'] + methods['modeled downscaling'],
                'subdivisionCountries': len(subdivision_countries),
                'unmatchedUnits': len(audit['appUnitsUnmatched']), 'byCountry': dict(sorted(countries.items())),
                'byCountryAndMethod': {key: dict(value) for key, value in sorted(country_methods.items())},
                'scope': 'Direct matched geographies only. No parent-country or parent-region values inherited by smaller units.'}
    output = {'version': 1, 'year': YEAR, 'unit': '2021 international dollars',
              'source': {'name': 'Kummu, Kosonen & Masoumzadeh Sayyar GDP PPP per capita, v4',
                         'url': RECORD, 'doi': '10.5281/zenodo.18429133',
                         'paper': 'https://doi.org/10.1038/s41597-025-04487-x',
                         'license': 'CC BY 4.0',
                         'method': 'Harmonized, gap-filled national and regional series plus modeled ADM2 downscaling. Values are estimates for 2024. Regional input report years vary. Spatial matches use exact normalized names and geographic boundary-envelope agreement, not a claim of official boundary identity.'},
              'values': dict(sorted(values.items())), 'coverage': coverage}
    audit['coverage'] = coverage
    audit['matching'] = {'nameNormalization': 'Unicode NFKD/casefold; letters/numbers; listed administrative English/Spanish label affixes removed; Spanish bilingual slash labels split. No fuzzy matching or guessed proper-name aliases.',
                         'reportingGeographyLevels': REGIONAL_LEVELS, 'modeledGeographyLevels': MODEL_LEVELS,
                         'minimumBoundaryEnvelopeIoU': MIN_IOU, 'minimumAmbiguityScoreMargin': MIN_MARGIN,
                         'limitations': 'Bounding-box agreement is a conservative geography filter, not a polygon-overlap proof. No values for combinations or larger parents are derived with unrelated census population weights.'}
    audit['inputFiles'] = {name: hashlib.sha256((args.source_dir / name).read_bytes()).hexdigest() for name in FILES}
    audit['skipReasons'] = dict(collections.Counter(row['reason'] for row in audit['sourceRowsSkipped']))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(output, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8')
    args.audit.parent.mkdir(parents=True, exist_ok=True)
    args.audit.write_text(json.dumps(audit, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8')
    summary = {key: audit[key] for key in ('coverage', 'matching', 'inputFiles', 'skipReasons', 'countryAliases')}
    summary['source'] = output['source']
    args.audit_summary.parent.mkdir(parents=True, exist_ok=True)
    args.audit_summary.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(json.dumps({'coverage': {key: value for key, value in coverage.items() if key not in ('byCountry', 'byCountryAndMethod')}, 'skipReasons': audit['skipReasons'], 'output': str(args.output), 'audit': str(args.audit)}, indent=2))


if __name__ == '__main__':
    main()
