import { glob } from "astro/loaders";
import { defineCollection } from "astro:content";
import { z } from "astro/zod";

const blog = defineCollection({
  loader: glob({
    // Exclude README files, hidden folders (e.g. .obsidian), and underscore-prefixed folders (e.g. _templates)
    pattern: ["**/*.{md,mdx}", "!**/README.{md,mdx}", "!**/_*/**", "!**/.*"],
    base: "./posts",
  }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    author: z.string().optional(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    slug: z.string().optional(),
    tags: z.array(z.string()).default([]),
    draft: z.boolean().default(false),
    pinned: z.boolean().default(false),
    "skip-push": z.boolean().default(false),
  }),
});

export const collections = { blog };
