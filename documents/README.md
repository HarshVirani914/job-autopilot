# Curated documents

Copies of the documents that go with applications, and nothing else. This folder is
mounted read-only into the agent container; `stage_documents` copies from it into each
job's staging folder, the only files the browser container ever receives. Never put
originals from `MSc/`, `Bsc/`, `Germany/` or `Certificates/` here, and nothing with a
passport, ID, residence permit, token or recovery code in it. Git ignores everything
here except this file.

The file names `documents.yml` expects:

| File | What |
| --- | --- |
| `transcript.pdf` | The latest transcript of records |
| `enrollment-certificate.pdf` | The current enrollment certificate (Immatrikulationsbescheinigung), sent for Werkstudent and internship roles |
| `deans-list-certificate.pdf` | The dean's list certificate |
| `techstaunch-experience-letter.pdf` | The TechStaunch experience letter |
| `school-leaving-certificate.pdf` | The Schulzeugnis: the GSEB Higher Secondary (12th) certificate and its marksheet, merged |

Each is one file for every application, whatever the posting's language: it is either
bilingual (German and English in the same document) or English only. Only the upload
name changes with the language. Each must be an unencrypted PDF, so it can be merged
into the Anlagen PDF. The Oracle and
Anthropic certificates do not belong here: they are already on the CV.
