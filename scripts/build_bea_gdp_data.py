"""Build a separate 2024 U.S. county GDP-per-capita layer from BEA data.

GDP: CAGDP1 line 3, thousands of current dollars.
Population: CAINC1 line 2, number of persons, same FIPS and year.
The U.S. national GDP PPP conversion factor is verified separately, not inferred
from regional living costs. County names must match uniquely within the exact
state ancestry. Combined BEA county/city areas are not split across map counties.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import csv
import io
import json
import math
from pathlib import Path
import re
import subprocess
import unicodedata
import urllib.request
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
YEAR = 2024
GDP_URL = 'https://apps.bea.gov/regional/zip/CAGDP1.zip'
POP_URL = 'https://apps.bea.gov/regional/zip/CAINC1.zip'
PPP_URL = 'https://api.worldbank.org/v2/country/USA/indicator/PA.NUS.PPP?date=2024&format=json'
LICENSE_URL = 'https://www.bea.gov/help/faq/147'


def normalize(text):
    text = unicodedata.normalize('NFKD', text).casefold()
    text = ''.join(c for c in text if not unicodedata.combining(c))
    return re.sub(r'[^a-z0-9]+', '', text)


def county_key(text):
    text = text.strip().rstrip('*').strip()
    text = re.sub(r'\s*\(Independent City\)$', ' city', text, flags=re.I)
    # County/parish are labels, but city/borough distinctions are substantive.
    text = re.sub(r' (?:County|Parish)$', '', text, flags=re.I)
    return normalize(text)


def download(url, path):
    if path.exists() and path.stat().st_size > 100:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=90) as response:
            path.write_bytes(response.read())
    except Exception:
        subprocess.run(['curl', '--fail', '--silent', '--show-error', '--location', '--output', str(path), url], check=True)


def table(path, table_name, line, description, unit):
    with ZipFile(path) as archive:
        name = next(n for n in archive.namelist() if n.startswith(table_name + '__ALL_AREAS_') and n.endswith('.csv'))
        # BEA regional CSVs use Windows-1252, including accented county names.
        rows = csv.DictReader(io.StringIO(archive.read(name).decode('cp1252')), skipinitialspace=True)
        output = {}
        for row in rows:
            if row.get('TableName') != table_name or row.get('LineCode') != str(line):
                continue
            assert row['Description'].strip().startswith(description), row['Description']
            assert row['Unit'].strip() == unit, row['Unit']
            fips = row['GeoFIPS'].strip().strip('"')
            try:
                value = float(row[str(YEAR)])
            except (ValueError, TypeError):
                continue
            if math.isfinite(value) and value > 0:
                output[fips] = {'value': value, 'name': row['GeoName'].strip()}
    return output, name


def build(regions_path, cache, output, audit_path):
    paths = {'gdp': cache / 'CAGDP1.zip', 'pop': cache / 'CAINC1.zip', 'ppp': cache / 'worldbank-usa-ppp-2024.json'}
    for key, url in [('gdp', GDP_URL), ('pop', POP_URL), ('ppp', PPP_URL)]:
        download(url, paths[key])
    gdp, gdp_filename = table(paths['gdp'], 'CAGDP1', 3, 'Current-dollar GDP', 'Thousands of dollars')
    pop, pop_filename = table(paths['pop'], 'CAINC1', 2, 'Population (persons)', 'Number of persons')
    ppp_response = json.loads(paths['ppp'].read_text(encoding='utf8'))
    ppp_row = next(r for r in ppp_response[1] if r['date'] == str(YEAR) and r['countryiso3code'] == 'USA')
    ppp = ppp_row['value']
    assert ppp_row['indicator']['id'] == 'PA.NUS.PPP' and ppp == 1, 'U.S. national PPP numeraire must be verified as one'

    regions = json.loads(regions_path.read_text(encoding='utf8'))
    by_id = {r['id']: r for r in regions}
    states = defaultdict(list)
    county_index = defaultdict(list)
    for region in regions:
        if region['country'] != 'USA':
            continue
        if region['level'] == 2 and region['type'] == 'State':
            states[normalize(region['name'])].append(region)
        if region['level'] == 4 and region['type'] == 'County':
            parent = by_id.get(region['parent'])
            visited = set()
            while parent and parent['id'] not in visited:
                visited.add(parent['id'])
                if parent['level'] == 2 and parent['type'] == 'State':
                    county_index[(parent['id'], county_key(region['name']))].append(region)
                    break
                parent = by_id.get(parent['parent'])
    state_matches = {}
    for fips, record in gdp.items():
        if re.fullmatch(r'\d{5}', fips) and fips.endswith('000') and fips != '00000':
            candidates = states.get(normalize(record['name']), [])
            if len(candidates) == 1:
                state_matches[fips[:2]] = candidates[0]

    values, matched, skipped = {}, [], []
    source_counties = 0
    for fips, record in sorted(gdp.items()):
        if not re.fullmatch(r'\d{5}', fips):
            continue
        population = pop.get(fips)
        if not population:
            skipped.append({'sourceId': fips, 'name': record['name'], 'reason': 'No positive compatible 2024 population'})
            continue
        candidates, scope = [], None
        if fips == '00000':
            candidates, scope = [by_id['USA']], 'national'
        elif fips.endswith('000'):
            state = state_matches.get(fips[:2])
            candidates, scope = ([state] if state else []), 'state'
        else:
            source_counties += 1
            state = state_matches.get(fips[:2])
            county_name = record['name'].rsplit(',', 1)[0]
            if '+' in county_name:
                skipped.append({'sourceId': fips, 'name': record['name'], 'reason': 'BEA combined county/city area is not an individual map county'})
                continue
            if state:
                candidates = county_index.get((state['id'], county_key(county_name)), [])
            scope = 'county'
        if len(candidates) != 1:
            skipped.append({'sourceId': fips, 'name': record['name'], 'reason': 'No unique compatible state/county geography', 'candidateIds': [r['id'] for r in candidates]})
            continue
        region = candidates[0]
        assert region['id'] not in values, 'Ambiguous duplicate source assignment'
        total = record['value'] * 1000 / ppp
        people = population['value']
        values[region['id']] = {
            'value': total / people, 'year': YEAR, 'sourceId': fips,
            'method': 'BEA GDP divided by source-year population; US national PPP = 1',
            'population': people, 'populationYear': YEAR, 'populationUnit': 'persons',
            'populationMethod': 'BEA CAINC1 line 2, same FIPS and year', 'gdpTotal': total,
        }
        matched.append({'appId': region['id'], 'appName': region['name'], 'sourceId': fips,
                        'sourceName': record['name'], 'scope': scope,
                        'stateAppId': state_matches.get(fips[:2], {}).get('id') if scope == 'county' else None,
                        'gdpCurrentDollars': total, 'population': people, 'value': total / people})
    coverage = {
        'matchedValues': len(values), 'matchedCountries': 1,
        'nationalValues': sum(r['scope'] == 'national' for r in matched),
        'stateValues': sum(r['scope'] == 'state' for r in matched),
        'countyValues': sum(r['scope'] == 'county' for r in matched),
        'subdivisionValues': sum(r['scope'] != 'national' for r in matched),
        'sourceCountyObservations': source_counties,
        'unmatchedSourceGeographies': len(skipped), 'inheritedValues': 0,
        'years': {str(YEAR): len(values)},
        'notes': [
            'Separate current-2024-dollar basis. Never blend raw values with constant-2020 OECD or constant-2021 World Bank series.',
            'United States national GDP PPP conversion factor is 1. No county or regional cost-of-living/price correction is applied.',
            'GDP is production per resident, not personal income or median household wealth; commuters and industry location affect it.',
            'BEA combined county/city areas and ambiguous or changed county boundaries are not allocated to individual map counties.',
            'Missing values remain missing. National figures do not cover every dependency folded into the map.',
        ],
    }
    dataset = {
        'version': 1, 'unit': '2024 international dollars (US PPP = 1)',
        'source': {
            'name': 'U.S. Bureau of Economic Analysis county GDP and population, 2024',
            'url': 'https://www.bea.gov/data/gdp/gdp-by-county',
            'gdpUrl': GDP_URL, 'populationUrl': POP_URL, 'pppUrl': PPP_URL,
            'pppConversionFactor': ppp, 'gdpTable': gdp_filename, 'populationTable': pop_filename,
            'license': 'Public domain, U.S. federal data; source attribution requested', 'licenseUrl': LICENSE_URL,
            'method': 'CAGDP1 line 3 current-dollar GDP (thousands) × 1000 / CAINC1 line 2 population (persons), same FIPS and 2024. U.S. national GDP PPP numeraire = 1, verified from World Bank PA.NUS.PPP. No regional price adjustment.',
        },
        'values': values, 'coverage': coverage,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(dataset, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8')
    audit_path.write_text(json.dumps({'coverage': coverage, 'matched': matched, 'unmatched': skipped}, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(json.dumps(coverage, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--regions', type=Path, required=True)
    parser.add_argument('--cache', type=Path, required=True)
    parser.add_argument('--output', type=Path, default=ROOT / 'site/data/gdp-us-bea-2024.json')
    parser.add_argument('--audit', type=Path, default=ROOT.parent / 'gdp-bea-crosswalk-audit.json')
    args = parser.parse_args()
    build(args.regions, args.cache, args.output, args.audit)
