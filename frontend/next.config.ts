import { networkInterfaces } from "node:os";
import type { NextConfig } from "next";

function parseCSV(value?: string): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeDevOriginHost(entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return "";
  if (trimmed.includes("://")) {
    try {
      return new URL(trimmed).hostname.replace(/^\[|\]$/g, "");
    } catch {
      return "";
    }
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    return closeIdx > 1 ? trimmed.slice(1, closeIdx) : "";
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1 && trimmed.indexOf(":", colonIdx + 1) === -1) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function getLocalDevHosts(): string[] {
  const hosts: string[] = [];
  try {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === "IPv4" && !entry.internal && entry.address) {
          hosts.push(entry.address);
        }
      }
    }
  } catch {
    return [];
  }
  return hosts;
}

const SERVER_API_BASE =
  process.env.NEXT_SERVER_API_URL ||
  process.env.NEXT_PUBLIC_API_URL ||
  "http://127.0.0.1:8080";

const envDevOrigins = [
  ...parseCSV(process.env.NEXT_DEV_ALLOWED_ORIGINS),
  ...parseCSV(process.env.ALLOWED_ORIGINS),
]
  .map(normalizeDevOriginHost)
  .filter(Boolean);

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  experimental: {
    agentUpgrade: "security",
    optimizePackageImports: ["@mantine/core", "@mantine/hooks"],
    proxyTimeout: 120_000,
  },
  allowedDevOrigins: Array.from(
    new Set(["127.0.0.1", "localhost", ...getLocalDevHosts(), ...envDevOrigins])
  ),
  output: "standalone",
  turbopack: {
    root: import.meta.dirname,
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${SERVER_API_BASE}/api/:path*`,
      },
    ];
  },
};

export default nextConfig;
