import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /**
   * Built inside a container (DOCKER_BUILD=1) this emits .next/standalone —
   * the server plus only the dependencies it actually reaches, which is the
   * difference between a lean image and shipping the whole of node_modules.
   *
   * Left unset everywhere else, so Vercel's own build is untouched by it.
   */
  output: process.env.DOCKER_BUILD ? "standalone" : undefined,
  images: {
    remotePatterns: [
      {
        protocol: "https",
        hostname: "amaranth-casual-coral-990.mypinata.cloud",
      },
      {
        protocol: "https",
        hostname: "cdn.roninchain.com",
      },
    ],
  },
};

export default nextConfig;
