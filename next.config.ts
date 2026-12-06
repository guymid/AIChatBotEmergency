import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  // Lets another device on the LAN load the dev server (HMR, dev resources).
  allowedDevOrigins: ["192.168.1.102", "192.168.56.1"],
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
