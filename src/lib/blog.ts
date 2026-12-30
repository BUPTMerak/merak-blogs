import { getCollection, type CollectionEntry } from "astro:content";

export type BlogPost = CollectionEntry<"blog">;

export function getPostSlug(post: BlogPost): string {
  const custom = post.data.slug?.trim().replace(/^\/+|\/+$/g, "");
  if (custom) return custom;
  return post.id.replace(/\/index$/i, "");
}

export async function getPublishedPosts(options: { includeDrafts?: boolean } = {}): Promise<
  BlogPost[]
> {
  const includeDrafts = options.includeDrafts ?? !import.meta.env.PROD;
  const posts = await getCollection("blog", ({ data }) => includeDrafts || !data.draft);
  return posts.sort((a, b) => {
    if (a.data.pinned !== b.data.pinned) return a.data.pinned ? -1 : 1;
    return b.data.pubDate.valueOf() - a.data.pubDate.valueOf();
  });
}

export async function getAllTags(): Promise<{ tag: string; count: number }[]> {
  const posts = await getPublishedPosts();
  const counts = new Map<string, number>();
  for (const post of posts) {
    for (const tag of post.data.tags) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function estimateReadingTime(body: string | undefined): { minutes: number; words: number } {
  if (!body) return { minutes: 1, words: 0 };
  const stripped = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[#>*_[\]()!-]/g, " ");
  const cjkCount = (stripped.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length;
  const latinWords = stripped
    .replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const totalUnits = cjkCount + latinWords;
  // ~300 CJK chars/min, ~220 Latin words/min
  const minutes = Math.max(1, Math.round(cjkCount / 300 + latinWords / 220));
  return { minutes, words: totalUnits };
}

export function slugToDosName(slug: string): string {
  const leaf = slug.split("/").pop() ?? slug;
  const clean = leaf
    .replace(/\.mdx?$/i, "")
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .toUpperCase();
  return `${clean}.MD`;
}
