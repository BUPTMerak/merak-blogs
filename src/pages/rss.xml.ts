import type { APIRoute } from "astro";
import { SITE } from "@/config/site";
import { getPostSlug, getPublishedPosts } from "@/lib/blog";

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export const GET: APIRoute = async ({ site, url }) => {
  const origin = site?.origin ?? url.origin;
  const posts = await getPublishedPosts({ includeDrafts: false });

  const items = posts
    .map((post) => {
      const link = new URL(`/${getPostSlug(post)}`, origin).href;
      const itemOpenTag = post.data["skip-push"]
        ? '    <item rsscat:skip-push="true">'
        : "    <item>";
      const authorXml = post.data.author?.trim()
        ? `\n      <author>${escapeXml(post.data.author.trim())}</author>`
        : "";
      const categories = post.data.tags
        .map((tag) => `\n      <category>${escapeXml(tag)}</category>`)
        .join("");

      return `${itemOpenTag}
      <title>${escapeXml(post.data.title)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <pubDate>${post.data.pubDate.toUTCString()}</pubDate>${authorXml}
      <description>${escapeXml(post.data.description)}</description>${categories}
    </item>`;
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:rsscat="${escapeXml(SITE.blog.rsscatNamespace)}">
  <channel>
    <title>${escapeXml(SITE.blog.title)}</title>
    <link>${escapeXml(new URL("/", origin).href)}</link>
    <description>${escapeXml(SITE.blog.description)}</description>
    <language>${escapeXml(SITE.blog.rssLanguage)}</language>
${items}
  </channel>
</rss>
`;

  return new Response(xml, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
    },
  });
};
