<p align="center"><img src="frontend/public/icons/icon.svg" width="72" alt=""></p>

# Z Reader

[![Release](https://img.shields.io/github/v/release/zuoban/z-reader)](https://github.com/zuoban/z-reader/releases/latest)
[![CI](https://github.com/zuoban/z-reader/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/zuoban/z-reader/actions/workflows/ci.yml)
[![Docker](https://img.shields.io/badge/ghcr.io-v0.9.0-2468aa?logo=docker)](https://github.com/zuoban/z-reader/pkgs/container/z-reader)
[![MIT](https://img.shields.io/github/license/zuoban/z-reader)](LICENSE)

**A lightweight, self-hosted ebook reader for your own library.**

Read on your computer, then pick up at the same paragraph on your phone or tablet.

[简体中文](README.md) · English · [Live demo](https://zuoban.github.io/z-reader/?lang=en) · [Docker setup](#run-with-docker) · [Discussions](https://github.com/zuoban/z-reader/discussions)

![English library with categories and a resume shortcut](docs/screenshots/shelf-en.jpg)

## What you can do

- Upload books in batches, extract metadata and covers, organize series and tags, and search inside multiple books.
- Sync reading positions across devices and save books offline over HTTPS or localhost.
- Highlight passages, underline text, add notes and export bookmarks as Markdown.
- Adjust narration speed and voice, set a sleep timer and track reading time by day and book.
- Serve a personal OPDS catalog and schedule verified backups. A single container includes the Go server, web app and embedded database.

## Try it online

[Open the demo](https://zuoban.github.io/z-reader/?lang=en) and search for **Field Notes** in the library. Open it and search for “wall” in the book. Select a passage to add a note.

The six [original sample books](frontend/demo/samples) are read-only. The demo disables uploads, book deletion and external speech services. Reading stats are illustrative. Progress and annotations stay in the current tab and reset when its session ends or on the next visit after UTC midnight.

## Run with Docker

```sh
docker run -d --name z-reader \
  -p 127.0.0.1:8080:8080 \
  -v z-reader-data:/app/data \
  -v z-reader-uploads:/app/uploads \
  ghcr.io/zuoban/z-reader:v0.9.0
```

Open [the local library](http://127.0.0.1:8080) or run `curl -fsS http://127.0.0.1:8080/readyz`. The command binds only to localhost. The stable **v0.9.0** release has a Chinese interface. For the English interface and automatic NAS imports, use the development image `ghcr.io/zuoban/z-reader:main` or build the current source. Choose **EN** at the top of the home page or **English** in the library appearance menu.

### Docker Compose and remote access

From the repository root, copy `.env.example` to `.env` and set `ACCESS_PASSWORD` before sharing access. Run `docker compose up -d` to pull the stable image. To build the development version locally, run `docker build -t z-reader:dev .` and use that tag in the command above. All devices share one library. Anyone with access can modify books when the password is empty.

- For other devices use an HTTPS reverse proxy. Preserve Host, Authorization and the original protocol. Forward the app, `/api` and `/opds`. Keep diagnostic endpoints internal. Sign-in requires secure cookies.
- The standalone command stores the database, caches and automatic snapshots in `/app/data` and the books in `/app/uploads`. Compose mounts `./data` and `./uploads`. Stop the service and copy both volumes before upgrading.
- For automatic imports on a development build, add `-v /path/to/inbox:/inbox:ro -e IMPORT_DIR=/inbox` before the image name. Files must be stable across two scans, five minutes apart by default. Import copies books and skips duplicate content. [NAS setup](docs/nas.md)
- For OPDS 1.2, use the server URL followed by `/opds`. With password protection, use HTTP Basic authentication with username `reader` and the library password.

## Formats and screenshots

| Format | Features |
| --- | --- |
| EPUB, MOBI, AZW3 | Chapter loading, adjustable typography, paged and scrolling views |
| PDF | Page images and zoom. Search, reflow and annotations require selectable text |
| CBZ | Natural image ordering, zoom, continuous scrolling, bookmarks and offline access |

| Contents and reading progress | Night mode |
| --- | --- |
| ![Contents](docs/screenshots/reader.jpg) | ![Night](docs/screenshots/dark.jpg) |
| **Notes and highlights** | **Narration** |
| ![Notes](docs/screenshots/notes.jpg) | ![Voice settings](docs/screenshots/speech.jpg) |
| **Reading stats** | **Comics** |
| ![Stats](docs/screenshots/stats.jpg) | ![Comic](docs/screenshots/comic.jpg) |

<details><summary>Phone reader</summary>
<img src="docs/screenshots/mobile.jpg" width="290" alt="Mobile reading view">
</details>

## Privacy

Online narration is enabled by default. Opening the panel requests voices and warms the connection. Playback sends current and upcoming passages to the configured provider, Microsoft by default. Add `-e TTS_ENABLED=false` before the Docker image name to disable speech or use `TTS_CUSTOM_ENDPOINT` with your own service. Use offline storage only on trusted devices.

## Contribute

Install Go 1.26.12+ and Node.js 22.13+. Run `make doctor`, `make setup`, then `make dev`. The frontend starts on port 3000. Use `make check` for routine checks. English strings live in [en.json](frontend/src/locales/en.json).

[Contributing](CONTRIBUTING.md) · [Good first issues](https://github.com/zuoban/z-reader/labels/good%20first%20issue) · [Roadmap](ROADMAP.md) · [Operations](docs/operations-runbook.md) · [Security](SECURITY.md)

## License

[MIT](LICENSE) · [Third-party notices](docs/guide.md#第三方声明)
