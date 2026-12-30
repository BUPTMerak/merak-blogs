# merak-blogs

Standalone classic Windows 3.1 style blog built with Astro 6 and Tailwind CSS v4, deployed independently at `https://blog.buptmerak.cn`.

## Directory Layout

- `posts/` — Markdown articles (supports `YYYY/slug/index.md` page bundles with co-located images or single `.md` files). `README.md`, `.obsidian/`, and `_*/` directories are ignored.
- `src/` — Win 3.1 window layout, styles, routes (`/`, `/[...slug]`, `/tags`, `/tags/[tag]`, `/rss.xml`).

## Writing & Local Preview

```bash
pnpm install
pnpm new "Post Title" --slug my-post [--publish] [--skip-push]
pnpm dev
```

### Frontmatter

```yaml
---
title: "Post Title"
description: "One-line summary"
author: "Merak"           # optional author name shown in list, article header & RSS
pubDate: 2026-12-30
updatedDate: 2026-12-31   # optional
slug: "my-post"           # optional custom URL path (/my-post)
tags: ["notes"]
draft: false              # visible in pnpm dev, excluded from pnpm build & /rss.xml
pinned: false
skip-push: false          # true emits rsscat:skip-push="true" in /rss.xml
---
```

## Build & Deployment

```bash
pnpm install --frozen-lockfile
pnpm build
```

Static output is written to `dist/`. Optional environment variables: `SITE_URL` (default `https://blog.buptmerak.cn`), `PUBLIC_HOME_URL` (default `https://buptmerak.cn`), and `PUBLIC_ICP`.
