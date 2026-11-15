# Registry seed lists

Snapshots of the public company lists the registry is seeded from. `import_registry`
reads them; nothing fetches them at run time. To refresh, download the same files at
a newer commit, update the commits below and run `import_registry` again.

## ats-scrapers

`ats-scrapers/*.csv`: the `ats-companies` CSVs of
[kalil0321/ats-scrapers](https://github.com/kalil0321/ats-scrapers) for the systems
discovery can read (`greenhouse`, `lever`, `ashby`, `smartrecruiters`, `workday`,
`personio`, `recruitee`, `join_com`, `workable`, `softgarden`), unchanged, at commit
`608780c29956fd19de086c720a7aa0d68e9472be` (2026-11-14), read on 2026-11-15.
MIT License, Copyright (c) 2026 Kalil Bouzigues (`ats-scrapers/LICENSE`).

Provenance, checked 2026-11-15 (`ats-scrapers/SOURCES.md`): rows come from the
project's own scrapers and from candidate lists that were kept only after the
provider's live job list answered: the
[latmay/ats-career-page-urls](https://huggingface.co/datasets/latmay/ats-career-page-urls)
dataset (CC BY 4.0, attribution given here), the Common Crawl URL index (URLs and
status only, under the Common Crawl terms of use) and web search. The project states
that no data under a non-commercial licence is used.

## work-in-germany

`work-in-germany/config.yml`: the `config.yml` of
[ashishtiwari03/work-in-germany](https://github.com/ashishtiwari03/work-in-germany),
unchanged, at commit `b5d3bc1a5195d03f3a32a483bddc9e9ea8882865` (2026-11-15).
MIT License, Copyright (c) 2026 Ashish Tiwari (`work-in-germany/LICENSE`). The
company lists are hand-written by the project. Its `greenhouse`, `lever`,
`personio`, `smartrecruiters` and `workday` sections are read; Workday sites not on
`myworkdayjobs.com` (SAP, Siemens, BMW) are reported as rejected.

## Not used

Non-commercial data sets, for example the `data/` of
Riley-Dorrington/job-board-aggregator (CC BY-NC), are not used.
