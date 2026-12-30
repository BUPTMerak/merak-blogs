export const SITE = {
  name: "Merak",
  homeUrl: import.meta.env.PUBLIC_HOME_URL || "https://buptmerak.cn",
  image: "/favicon.png",
  blog: {
    title: "Merak Blog",
    windowTitle: "C:\\MERAK\\BLOG.EXE",
    description: "Articles and notes by Merak.",
    rssLanguage: "zh-CN",
    rsscatNamespace: "https://rsscat.buptmerak.cn/ns",
  },
} as const;
