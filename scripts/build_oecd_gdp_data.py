"""Build the separate OECD PPP layer using conservative geographic joins.

Example:
  python scripts/build_oecd_gdp_data.py --regions ../layermap-regions.json \
    --cache ../gdp-source-research-official

The optional region inventory is produced from LayerMap's geometry metadata.
This builder never treats a metropolitan aggregate as a county or substitutes
GNI, income, a nominal-dollar series, or a national value for missing local GDP.
"""
from __future__ import annotations

import argparse
from collections import Counter, defaultdict
import csv
import json
import math
from pathlib import Path
import re
import subprocess
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
DATA_URL = 'https://sdmx.oecd.org/public/rest/data/OECD.CFE.EDS,DSD_REG_ECO@DF_GDP,2.4/A....GDP...USD_PPP_PS?startPeriod=2022&endPeriod=2024&dimensionAtObservation=AllDimensions'
TOTAL_URL = 'https://sdmx.oecd.org/public/rest/data/OECD.CFE.EDS,DSD_REG_ECO@DF_GDP,2.4/A....GDP...USD_PPP?startPeriod=2022&endPeriod=2024&dimensionAtObservation=AllDimensions'
STRUCTURE_URL = 'https://sdmx.oecd.org/public/rest/dataflow/OECD.CFE.EDS/DSD_REG_ECO@DF_GDP/2.4?references=all'
GRID_URL = 'https://www.oecd.org/en/publications/oecd-regions-and-cities-at-a-glance-2026_1fc64125-en/full-report/description-of-regions-and-functional-geographies_b6a41752.html'
TERMS_URL = 'https://www.oecd.org/en/about/terms-conditions.html'
NUTS_URL = 'https://gisco-services.ec.europa.eu/distribution/v2/nuts/csv/NUTS_AT_2024.csv'
NUTS_COUNTRIES = {'AUT': 'AT', 'BEL': 'BE', 'BGR': 'BG', 'CHE': 'CH', 'CYP': 'CY',
                  'CZE': 'CZ', 'DEU': 'DE', 'DNK': 'DK', 'ESP': 'ES', 'EST': 'EE',
                  'FIN': 'FI', 'FRA': 'FR', 'GBR': 'UK', 'GRC': 'EL', 'HRV': 'HR',
                  'HUN': 'HU', 'IRL': 'IE', 'ISL': 'IS', 'ITA': 'IT', 'LTU': 'LT',
                  'LUX': 'LU', 'LVA': 'LV', 'MKD': 'MK', 'MLT': 'MT', 'MNE': 'ME',
                  'NLD': 'NL', 'NOR': 'NO', 'POL': 'PL', 'PRT': 'PT', 'ROU': 'RO',
                  'SRB': 'RS', 'SVK': 'SK', 'SVN': 'SI', 'SWE': 'SE', 'TUR': 'TR'}
NS = {'s': 'http://www.sdmx.org/resources/sdmxml/schemas/v2_1/structure',
      'c': 'http://www.sdmx.org/resources/sdmxml/schemas/v2_1/common'}

# Reviewed against the OECD territorial grid and LayerMap's inventory. Missing
# pairs are intentionally skipped. In particular, US TL3 is metropolitan, not
# county-level; Austrian TL3 groups districts; Irish NUTS regions are not counties.
# Each tuple states the app level AND type that must agree, in addition to country.
TYPES = {
    'AUS': {'TL2': (1, 'State / territory')},
    'AUT': {'TL2': (1, 'State')},
    'BEL': {'TL2': (1, 'Region'), 'TL3': (3, 'Arrondissement')},
    'BGR': {'TL2': (1, 'Planning region'), 'TL3': (2, 'Province')},
    'BRA': {'TL2': (2, 'State')},
    'CAN': {'TL2': (1, 'Province / territory'), 'TL3': (3, 'Census division')},
    'CHE': {'TL2': (1, 'Greater region'), 'TL3': (2, 'Canton')},
    'CHL': {'TL2': (1, 'Region'), 'TL3': (2, 'Province')},
    'CHN': {'TL2': (2, 'Province')},
    'COL': {'TL2': (2, 'Department')},
    'CZE': {'TL3': (1, 'Region (kraj)')},
    'DEU': {'TL2': (1, 'State'), 'TL3': (3, 'District (Kreis)')},
    'DNK': {'TL2': (1, 'Region'), 'TL3': (2, 'Province')},
    'ESP': {'TL2': (1, 'Autonomous community'), 'TL3': (2, 'Province / island')},
    'EST': {'TL2': (1, 'Statistical region'), 'TL3': (1, 'Statistical region')},
    'FIN': {'TL2': (1, 'Major region'), 'TL3': (2, 'Region')},
    'FRA': {'TL2': (1, 'Region'), 'TL3': (2, 'Department')},
    'GBR': {'TL2': (2, 'Region (ITL 1)')},
    'GRC': {'TL2': (1, 'Region'), 'TL3': (2, 'Regional unit')},
    'HRV': {'TL2': (1, 'Region'), 'TL3': (2, 'County')},
    'HUN': {'TL2': (1, 'Region'), 'TL3': (2, 'County')},
    'IDN': {'TL2': (2, 'Province')},
    'IND': {'TL2': (2, 'State / UT')},
    'ITA': {'TL2': (2, 'Region'), 'TL3': (3, 'Province')},
    'JPN': {'TL2': (1, 'Region'), 'TL3': (2, 'Prefecture')},
    'KOR': {'TL3': (1, 'Province')},
    'LTU': {'TL3': (1, 'County')},
    'LVA': {'TL2': (1, 'Statistical region'), 'TL3': (1, 'Statistical region')},
    'MEX': {'TL2': (2, 'State')},
    'MKD': {'TL3': (1, 'Statistical region')},
    'NLD': {'TL2': (1, 'Province'), 'TL3': (2, 'COROP region')},
    'NOR': {'TL2': (1, 'Region'), 'TL3': (2, 'County')},
    'NZL': {'TL2': (1, 'Region'), 'TL3': (1, 'Region')},
    'PER': {'TL2': (1, 'Region')},
    'POL': {'TL2': (1, 'Voivodeship'), 'TL3': (2, 'Subregion')},
    'PRT': {'TL2': (1, 'Region'), 'TL3': (2, 'Intermunicipal entity')},
    'ROU': {'TL2': (1, 'Development region'), 'TL3': (2, 'County')},
    'SRB': {'TL2': (1, 'Region'), 'TL3': (2, 'District')},
    'SVK': {'TL3': (1, 'Region (kraj)')},
    'SVN': {'TL3': (1, 'Statistical region')},
    'SWE': {'TL2': (1, 'National area'), 'TL3': (2, 'County (län)')},
    'TUR': {'TL3': (2, 'Province')},
    'USA': {'TL2': (2, 'State')},
}


def normalize(text):
    text = unicodedata.normalize('NFKD', text).casefold()
    text = ''.join(c for c in text if not unicodedata.combining(c))
    return re.sub(r'[^a-z0-9]+', '', text)


def variants(text):
    """Only remove explicit administrative descriptors; never fuzzy-match names."""
    out = {normalize(text)}
    stripped = re.sub(r'^(?:Arr\. |Prov\. |Province of |Region of |County of |National Capital Territory of )', '', text, flags=re.I)
    stripped = re.sub(r' (?:Province|Region|County|Prefecture|Municipality)$', '', stripped, flags=re.I)
    stripped = re.sub(r' (?:Zhuang |Hui |Uygur )?Autonomous$', '', stripped, flags=re.I)
    if stripped != text:
        out.add(normalize(stripped))
    return out - {''}


def download(url, path, accept):
    if path.exists() and path.stat().st_size > 1000:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={'Accept': accept, 'User-Agent': 'Mozilla/5.0'})
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            path.write_bytes(response.read())
    except Exception:
        # The OECD gateway can reject Python's TLS client while allowing curl.
        subprocess.run(['curl', '--fail', '--silent', '--show-error', '--location',
                        '--header', 'Accept: ' + accept, '--header', 'User-Agent: Mozilla/5.0',
                        '--output', str(path), url], check=True)


def build(regions_path, cache, output, audit_path):
    csv_path = cache / 'oecd-gdp-2.4-2022-2025.csv'
    xml_path = cache / 'oecd-structure-2.4.xml'
    nuts_path = cache / 'NUTS_AT_2024.csv'
    total_path = cache / 'oecd-totalgdp-2.4-2022-2024.csv'
    download(DATA_URL, csv_path, 'text/csv')
    download(STRUCTURE_URL, xml_path, 'application/vnd.sdmx.structure+xml;version=2.1')
    download(NUTS_URL, nuts_path, 'text/csv')
    download(TOTAL_URL, total_path, 'text/csv')
    regions = json.loads(regions_path.read_text(encoding='utf8'))
    by_id = {r['id']: r for r in regions}
    index = defaultdict(list)
    for region in regions:
        for name in variants(region['name']):
            index[(region['country'], region['level'], region['type'], name)].append(region)

    tree = ET.fromstring(xml_path.read_bytes())
    codelist = tree.find(".//s:Codelist[@id='CL_REGIONAL']", NS)
    labels = {}
    for code in codelist.findall('s:Code', NS):
        labels[code.get('id')] = [n.text for n in code.findall('c:Name', NS)
                                 if n.get('{http://www.w3.org/XML/1998/namespace}lang') in ('en', 'fr')]
    with nuts_path.open(encoding='utf-8-sig', newline='') as handle:
        nuts_names = {r['NUTS_ID']: r for r in csv.DictReader(handle)}
    totals = {}
    with total_path.open(encoding='utf-8-sig', newline='') as handle:
        for r in csv.DictReader(handle):
            if (r['MEASURE'] == 'GDP' and r['PRICES'] == 'Q' and r['REF_YEAR_PRICE'] == '2020'
                    and r['UNIT_MEASURE'] == 'USD_PPP' and r['TERRITORIAL_TYPE'] == '_Z'
                    and r['ACTIVITY'] == '_T'):
                totals[(r['TERRITORIAL_LEVEL'], r['REF_AREA'], r['TIME_PERIOD'], r['COUNTRY'])] = float(r['OBS_VALUE']) * 10 ** int(r['UNIT_MULT'])
    series = defaultdict(list)
    with csv_path.open(encoding='utf-8-sig', newline='') as handle:
        for row in csv.DictReader(handle):
            if not (row['MEASURE'] == 'GDP' and row['PRICES'] == 'Q'
                    and row['REF_YEAR_PRICE'] == '2020' and row['UNIT_MEASURE'] == 'USD_PPP_PS'
                    and row['TERRITORIAL_TYPE'] == '_Z' and row['ACTIVITY'] == '_T'
                    and 2022 <= int(row['TIME_PERIOD']) <= 2024):
                continue
            number = float(row['OBS_VALUE']) * 10 ** int(row['UNIT_MULT'])
            if math.isfinite(number) and number > 0:
                series[(row['TERRITORIAL_LEVEL'], row['REF_AREA'])].append(row)

    values, audit, skipped, duplicate_sources = {}, [], [], 0
    for (level, code), rows in sorted(series.items()):
        # Common 2023 observations cover 97% of available source geographies.
        row = max(rows, key=lambda r: (r['TIME_PERIOD'] == '2023', int(r['TIME_PERIOD'])))
        country = row['COUNTRY']
        source_labels = list(labels.get(code, []))
        nuts_row = nuts_names.get(code)
        if nuts_row and NUTS_COUNTRIES.get(country) == nuts_row['CNTR_CODE']:
            source_labels.extend([nuts_row['NAME_LATN'], nuts_row['NUTS_NAME']])
        source_labels = sorted(set(source_labels))
        candidates = {}
        if level == 'CTRY':
            if code == country and code in by_id and by_id[code]['level'] == 0:
                candidates[code] = by_id[code]
        elif level in TYPES.get(country, {}):
            app_level, app_type = TYPES[country][level]
            for label in source_labels:
                for name in variants(label):
                    for candidate in index.get((country, app_level, app_type, name), []):
                        candidates[candidate['id']] = candidate
        if len(candidates) != 1:
            skipped.append({'sourceId': code, 'territorialLevel': level, 'country': country,
                            'names': source_labels, 'reason': 'no unique compatible geography',
                            'candidateIds': sorted(candidates)})
            continue
        app_id, region = next(iter(candidates.items()))
        value = {'value': float(row['OBS_VALUE']) * 10 ** int(row['UNIT_MULT']),
                 'year': int(row['TIME_PERIOD']), 'sourceId': code,
                 'method': 'OECD regional statistics'}
        total = totals.get((level, code, row['TIME_PERIOD'], country))
        if total is not None and math.isfinite(total) and total > 0:
            value.update({'population': total / value['value'], 'populationYear': value['year'],
                          'populationUnit': 'persons', 'gdpTotal': total,
                          'populationMethod': 'Implied source-year population from matched OECD total GDP / GDP per capita; source rounding applies'})
        if app_id in values:
            # Estonia/Latvia/NZ can duplicate the same geography at TL2 and TL3.
            # Retain only numerical agreement; inconsistent duplicate assignments
            # are excluded, rather than silently preferring one of them.
            if values[app_id]['year'] != value['year'] or abs(values[app_id]['value'] - value['value']) > .11:
                raise ValueError(f'Conflicting OECD assignments for {app_id}: {values[app_id]} / {value}')
            duplicate_sources += 1
            continue
        values[app_id] = value
        audit.append({'appId': app_id, 'appName': region['name'], 'appLevel': region['level'],
                      'appType': region['type'], 'parent': region['parent'], 'country': country,
                      'sourceId': code, 'sourceNames': source_labels,
                      'territorialLevel': level, 'year': value['year'], 'value': value['value'],
                      'join': 'country + compatible administrative type/level + unique normalized OECD or official NUTS-2024 native name'})
    coverage = {
        'matchedValues': len(values),
        'matchedCountries': len({by_id[k]['country'] for k in values}),
        'nationalValues': sum(by_id[k]['level'] == 0 for k in values),
        'subdivisionValues': sum(by_id[k]['level'] > 0 for k in values),
        'years': dict(sorted(Counter(str(v['year']) for v in values.values()).items())),
        'byCountry': dict(sorted(Counter(by_id[k]['country'] for k in values).items())),
        'sourceGeographies': len(series),
        'unmatchedSourceGeographies': len(skipped),
        'agreeingDuplicateSourceGeographies': duplicate_sources,
        'inheritedValues': 0,
        'sourceYearPopulationWeights': sum('population' in v for v in values.values()),
        'selection': '2023 where available; otherwise latest available 2022–2024 observation',
        'notes': [
            'Constant 2020 prices and PPP US dollars. Keep separate from datasets using a different PPP/price base.',
            'National PPP conversion does not measure within-country regional living costs.',
            'No population-based propagation to missing children and no fuzzy name matching.',
            'US TL3 metropolitan regions and other aggregates that do not match map units are excluded.',
            'National statistical coverage may exclude dependencies folded into a country by the map.',
            'Boundary vintages can differ. Missing or ambiguous matches remain uncoloured.',
            'Population weights are implied from matched source-year GDP totals and per-capita values; rounding applies.',
        ],
    }
    dataset = {
        'version': 1, 'unit': '2020 PPP US dollars',
        'source': {'name': 'OECD Gross domestic product – Regions, version 2.4',
                   'url': DATA_URL, 'structureUrl': STRUCTURE_URL, 'geographyUrl': GRID_URL,
                   'nameCrosswalkUrl': NUTS_URL,
                   'totalGdpUrl': TOTAL_URL,
                   'license': 'OECD Data Terms, attribution required; underlying source restrictions may apply',
                   'licenseUrl': TERMS_URL,
                   'method': 'GDP per capita, constant prices (Q), reference year 2020, USD_PPP_PS. Direct source observations matched to compatible map units.'},
        'values': values, 'coverage': coverage,
    }
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(dataset, ensure_ascii=False, separators=(',', ':')) + '\n', encoding='utf8')
    audit_path.parent.mkdir(parents=True, exist_ok=True)
    audit_path.write_text(json.dumps({'coverage': coverage, 'matched': audit, 'unmatched': skipped}, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    print(json.dumps(coverage, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--regions', type=Path, required=True)
    parser.add_argument('--cache', type=Path, required=True)
    parser.add_argument('--output', type=Path, default=ROOT / 'site/data/gdp-oecd.json')
    parser.add_argument('--audit', type=Path, default=ROOT.parent / 'gdp-oecd-crosswalk-audit.json')
    args = parser.parse_args()
    build(args.regions, args.cache, args.output, args.audit)
