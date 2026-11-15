# Place names

`places.tsv` is the place list the location filter reads (`src/discovery/places.ts`):
one place name per line with its ISO 3166 country code. It holds every German place of
500 or more inhabitants and every foreign city of 15,000 or more (for cities of 100,000
or more also their Latin-script alternate names, such as Warszawa or Roma). A name that
is both German and foreign is listed as German only.

It is built from GeoNames `cities500.txt`
(https://download.geonames.org/export/dump/cities500.zip, downloaded 2026-11-15):

```bash
node scripts/build-places.ts path/to/cities500.txt
```

GeoNames data is licensed under Creative Commons Attribution 4.0
(https://creativecommons.org/licenses/by/4.0/), © GeoNames, https://www.geonames.org.
