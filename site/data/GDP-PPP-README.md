# GDP PPP per capita layer

LayerMap keeps each selectable GDP source separate, retaining its observation year, unit, PPP price basis and geographic scope. Values from different sources are not merged onto one scale. These layers measure GDP per person, not household income or an HDI/GNI proxy. The global and OECD layers use their stated PPP series. The BEA layer uses current U.S. dollars, equivalent to current international dollars for the U.S. national PPP reference economy; it applies no regional price adjustment.

The **global-estimate layer** uses estimates for **2024**, expressed in **2021 international dollars per person**. The **OECD layer** uses a separate constant-2020-price PPP series, normally for **2023**, with its source year retained on every observation. The **U.S. BEA layer** uses only **2024**, in **current 2024 international dollars with U.S. national PPP = 1**.

## Global estimates: source and attribution

Matti Kummu, Maria Kosonen and Sina Masoumzadeh Sayyar, *Downscaled gridded global dataset for Gross Domestic Product (GDP) per capita at purchasing power parity*, version 4, March 2026. Dataset: [Zenodo record 18429133](https://zenodo.org/records/18429133), [DOI](https://doi.org/10.5281/zenodo.18429133). Reused under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

Data descriptor: Kummu, Kosonen & Masoumzadeh Sayyar (2025), *Scientific Data* 12, 178, [doi:10.1038/s41597-025-04487-x](https://doi.org/10.1038/s41597-025-04487-x). [Authors' processing code](https://github.com/mattikummu/griddedGDPpc).

The source's final tables are harmonized, gap-filled annual series through 2024. Historical regional reports do not imply a directly observed regional value in 2024. Original report-year ranges are retained when available. Model-downscaled values are estimates, not additional regional measurements.

## Global geographic matching

`scripts/build_gdp_data.py` joins GDP geographies to LayerMap IDs. Matching uses country codes, normalized proper names and geographic boundary-envelope intersection-over-union of at least 0.90. It requires a clear margin over competing geography matches and validates the app's country ancestry. For documented reporting geographies, a country-specific LayerMap level filter distinguishes identically named provinces, municipalities and statistical regions. The source's "ADM1" table is the reporting geography and can contain provinces, departments, districts or statistical areas.

Normalization removes accents/punctuation and administrative label affixes such as `County`, `Province` and `Prefecture`. Spanish bilingual slash labels can match either listed name. It does not use fuzzy proper-name matching. Source names containing replacement characters are skipped. The explicit country-code aliases are LayerMap `PSX` to source `PSE`, and `SDS` to `SSD`.

Bounding-box agreement is a conservative filter, not a polygon-overlap proof or proof of exact boundary identity. Historical source boundaries and LayerMap boundaries may differ. Ambiguous matches and appreciable extent changes remain uncoloured rather than receiving a guessed value.

The output distinguishes `national estimate`, `harmonized regional series` and `modeled downscaling`. National fallback rows are never relabelled as local data. This dataset does not give smaller subdivisions their parent's GDP per capita. An optional app feature can display explicitly labelled parent-region context separately; it does not increase this dataset's direct coverage. This dataset does not calculate values for combined or larger geographies using unrelated current-census population weights.

`gdp-global-2024-audit-summary.json` records matched coverage, the matching rules, skip-reason counts and input file hashes. The full unresolved-unit and skipped-source-row audit is kept locally as `crosswalk-audit.json` in the source cache. The `coverage` object in the main data file records the current build's counts, including separate country and subdivision counts. Source-table counts differ from the older counts in the dataset's landing-page description; coverage is computed from actual downloaded records and successful joins.

## Rebuild the global layer

Use the frozen v4 CSVs and GeoPackages named in `FILES` within the builder. `--download` retrieves missing source files. Supply LayerMap region metadata with `id`, `country`, `level`, `name`, `parent`, `type` and decoded `[west,south,east,north]` bounding boxes.

```powershell
python scripts/build_gdp_data.py --source-dir PATH_TO_SOURCE_CACHE --regions PATH_TO_REGION_METADATA --download
```

The normal rebuild does not download large global rasters or the 1.2 GB research-input archive. It consumes the final ADM0, reporting-region and ADM2 tables and the two matching GeoPackages.

## OECD regional statistics

`gdp-oecd.json` is a separate source built from the OECD *Gross domestic product – Regions*, version 2.4. The selection is GDP per capita at constant prices (`PRICES=Q`), reference price year 2020, in PPP US dollars (`USD_PPP_PS`). It prefers a 2023 observation for a geography; where unavailable it uses the latest available observation from 2022–2024. Every record retains its actual year. This series must remain separate from the global layer's 2021-international-dollar estimates.

Sources: [OECD per-capita data API](https://sdmx.oecd.org/public/rest/data/OECD.CFE.EDS,DSD_REG_ECO@DF_GDP,2.4/A....GDP...USD_PPP_PS?startPeriod=2022&endPeriod=2024&dimensionAtObservation=AllDimensions), [matching GDP totals](https://sdmx.oecd.org/public/rest/data/OECD.CFE.EDS,DSD_REG_ECO@DF_GDP,2.4/A....GDP...USD_PPP?startPeriod=2022&endPeriod=2024&dimensionAtObservation=AllDimensions), [OECD territorial-grid documentation](https://www.oecd.org/en/publications/oecd-regions-and-cities-at-a-glance-2026_1fc64125-en/full-report/description-of-regions-and-functional-geographies_b6a41752.html), [official NUTS-2024 name crosswalk](https://gisco-services.ec.europa.eu/distribution/v2/nuts/csv/NUTS_AT_2024.csv). Reuse follows the [OECD Data Terms](https://www.oecd.org/en/about/terms-conditions.html), with attribution and any underlying-source restrictions retained.

Matching requires a unique country, compatible administrative type and level, and a normalized OECD or official NUTS name. A reviewed type/level crosswalk prevents metropolitan or other statistical aggregates from being mistaken for counties. US TL3 metropolitan regions and other incompatible reporting geographies are excluded. Missing and ambiguous units remain without direct values. Boundary vintages and national statistical coverage can differ from the map, including dependencies grouped into a country. National PPP conversion also does not measure differences in living costs within a country.

Where matching source-year total GDP is available in the same price/PPP series, the builder derives an implied population as total GDP divided by GDP per capita. These weights retain their source year and are subject to source rounding. A combination can receive a population-weighted GDP-per-capita value only when every disjoint member has a direct value and a compatible positive source-year population, year and unit. Missing members, mixed years, invalid weights, duplicate members and parent/descendant overlaps prevent aggregation. The model never substitutes map census populations or parent estimates for missing member data.

Rebuild with `scripts/build_oecd_gdp_data.py --regions PATH_TO_REGION_METADATA --cache PATH_TO_OECD_SOURCE_CACHE`. Coverage and year counts are recorded in the dataset's `coverage` object; the builder's full crosswalk audit is retained outside public assets.

## U.S. BEA county GDP and population, 2024

`gdp-us-bea-2024.json` is a third, separate source. It uses the U.S. Bureau of Economic Analysis [county GDP dataset](https://www.bea.gov/data/gdp/gdp-by-county). Current-dollar GDP is read from **CAGDP1 line 3**, in **thousands of dollars**, and multiplied by 1,000. Population is read from **CAINC1 line 2**, in **persons**. Both must refer to the same FIPS geography and **2024**. GDP per capita is the resulting GDP total divided by this source-year population. Per-capita personal income and chained-2017-dollar GDP are not used.

The [World Bank GDP PPP conversion factor for the United States in 2024](https://api.worldbank.org/v2/country/USA/indicator/PA.NUS.PPP?date=2024&format=json) is **1 U.S. dollar per international dollar**. An [international dollar](https://datahelpdesk.worldbank.org/knowledgebase/articles/114944-what-is-an-international-dollar) uses U.S. purchasing power as its reference. The layer is therefore labelled **2024 international dollars (US PPP = 1)**. This equivalence is at the national reference level. It does not correct county values for local prices or living costs. Its raw values must not be blended with either the constant-2020 OECD series or the constant-2021 global estimates.

Primary downloads: [CAGDP1 bulk CSV archive](https://apps.bea.gov/regional/zip/CAGDP1.zip), [CAINC1 bulk CSV archive](https://apps.bea.gov/regional/zip/CAINC1.zip). Source: U.S. Bureau of Economic Analysis. [BEA information is public domain unless stated otherwise](https://www.bea.gov/help/faq/147).

The current build matches **3,080 counties**, **51 state/DC units** and **one national observation**, all for 2024. County matching requires the app's `County` type, level 4, unique county name and exact state ancestry. Ordinary `County` and `Parish` label suffixes are normalized. Independent cities retain their city identity. BEA combined county/city reporting areas are not assigned to any one constituent county. Missing or changed-boundary geographies remain without direct values. Connecticut planning regions, for example, are not treated as the old counties merely because a name looks similar.

Every matched row retains its FIPS code, GDP total and direct source-year population, allowing the same strict, disjoint-member aggregation rules as the OECD layer. GDP per resident measures production. It is not residents' personal income, and commuting or the location of industry can produce high county values.

Rebuild with `scripts/build_bea_gdp_data.py --regions PATH_TO_REGION_METADATA --cache PATH_TO_BEA_SOURCE_CACHE`. The source CSV filenames and PPP query are recorded in the public dataset. Coverage and year counts are in `coverage`; the detailed crosswalk audit stays outside the public assets.
