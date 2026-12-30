export const SITE = {
  name: "Merak",
  homeUrl: import.meta.env.PUBLIC_HOME_URL || "https://buptmerak.cn",
  image: "/favicon.png",
  blog: {
    title: "Merak Blog",
    windowTitle: "C:\\MERAK\\BLOG.EXE",
    description:
      "Notes on web interfaces, graphics programming, and retro-inspired craft — presented in a clean, distraction-free Win 3.1 reading window.",
    rssLanguage: "zh-CN",
    rsscatNamespace: "https://rsscat.buptmerak.cn/ns",
  },
} as const;
