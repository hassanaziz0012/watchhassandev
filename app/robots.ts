import type { MetadataRoute } from "next";

// Every page is noindex (next.config.ts and layout.tsx), but a search engine only sees that if it may crawl the page:
// blocked outright, Google indexed a video URL it found elsewhere. So search engines may crawl; everyone else stays out.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: ["Googlebot", "Bingbot"], allow: "/" },
      { userAgent: "*", disallow: "/" },
    ],
  };
}
