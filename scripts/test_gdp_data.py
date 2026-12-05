"""Focused checks for geographic matching and GDP-layer provenance."""
import collections
import json
import math
from pathlib import Path
import unittest

from build_gdp_data import iou, name_keys, positive


class GDPGeographyChecks(unittest.TestCase):
    def test_county_label_matches_without_fuzzy_proper_names(self):
        self.assertTrue(name_keys('Santa Cruz County', 'USA') & name_keys('Santa Cruz', 'USA'))
        self.assertFalse(name_keys('York County', 'USA') & name_keys('New York', 'USA'))

    def test_same_name_small_city_does_not_match_province_extent(self):
        province = [0, 0, 10, 10]
        city = [2, 2, 3, 3]
        self.assertEqual(iou(province, province), 1)
        self.assertLess(iou(province, city), .90)

    def test_missing_or_invalid_economic_values_remain_missing(self):
        for value in ('NA', '', '-1', '0', 'nan', 'inf'):
            self.assertIsNone(positive(value))
        self.assertEqual(positive('12345'), 12345)

    def test_published_data_has_consistent_coverage_and_no_national_inheritance(self):
        data = json.loads((Path(__file__).resolve().parents[1] / 'site/data/gdp-global-2024.json').read_text(encoding='utf8'))
        counts = collections.Counter()
        for key, row in data['values'].items():
            self.assertTrue(math.isfinite(row['value']) and row['value'] > 0)
            self.assertEqual(row['year'], 2024)
            counts[row['method']] += 1
            if row['method'] == 'national estimate':
                self.assertNotIn(':', key)
            else:
                self.assertIn(':', key)
                self.assertGreaterEqual(row['bboxIoU'], .90)
        self.assertEqual(data['coverage']['matchedUnits'], len(data['values']))
        self.assertEqual(data['coverage']['national'], counts['national estimate'])
        self.assertEqual(data['coverage']['regional'], counts['harmonized regional series'])
        self.assertEqual(data['coverage']['modeled'], counts['modeled downscaling'])
        self.assertEqual(data['unit'], '2021 international dollars')


if __name__ == '__main__':
    unittest.main()
