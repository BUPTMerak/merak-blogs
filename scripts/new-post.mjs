#!/usr/bin/env node
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function slugify(input) {
  return input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

const args = process.argv.slice(2);
let title = "";
let customSlug = "";
let author = "Merak";
let publish = false;
let skipPush = false;

for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--slug" && args[i + 1]) {
    customSlug = args[++i];
  } else if (arg === "--author" && args[i + 1]) {
    author = args[++i];
  } else if (arg === "--publish") {
    publish = true;
  } else if (arg === "--skip-push") {
    skipPush = true;
  } else if (!arg.startsWith("--") && !title) {
    title = arg;
  }
}

if (!title) {
  console.error(
    'Usage: pnpm new "Post Title" [--slug custom-url-slug] [--author "Name"] [--publish] [--skip-push]',
  );
  process.exit(1);
}

const now = new Date();
const yyyy = String(now.getFullYear());
const mm = String(now.getMonth() + 1).padStart(2, "0");
const dd = String(now.getDate()).padStart(2, "0");
const today = `${yyyy}-${mm}-${dd}`;

const slug = slugify(customSlug || title) || `post-${yyyy}${mm}${dd}`;
const postDir = resolve(process.cwd(), "posts", yyyy, slug);
const postFile = resolve(postDir, "index.md");

if (existsSync(postFile)) {
  console.error(`Post already exists: ${postFile}`);
  process.exit(1);
}

mkdirSync(postDir, { recursive: true });

const safeTitle = title.replace(/"/g, '\\"');
const safeAuthor = author.replace(/"/g, '\\"');
const template = `---
title: "${safeTitle}"
description: ""
author: "${safeAuthor}"
pubDate: ${today}
slug: "${slug}"
tags: ["notes"]
draft: ${!publish}
skip-push: ${skipPush}
---

在这里开始写正文……
`;

writeFileSync(postFile, template, "utf8");
console.log(`Created: ${postFile}`);
console.log(`Preview URL: /${slug}`);
