import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { downloadFile, fetchJson, hashFile } from "./Download.js";

const VERSION_MANIFEST_URL = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";

type VersionManifest = {
  latest: {
    release: string;
    snapshot: string;
  };
  versions: Array<{
    id: string;
    type: string;
    url: string;
  }>;
};

type VersionJson = {
  id: string;
  downloads: {
    client?: DownloadEntry;
    server?: DownloadEntry;
  };
};

type DownloadEntry = {
  sha1: string;
  size: number;
  url: string;
};

export type MinecraftSide = "client" | "server";

export type DownloadVersionResult = {
  requestedVersion: string;
  resolvedVersion: string;
  side: MinecraftSide;
  jarPath: string;
  versionJsonPath: string;
};

export class VersionDownloader {
  private readonly dataDir: string;

  public constructor(dataDir = process.env.SOURCE_RAG_DATA ?? path.resolve(".source-rag")) {
    this.dataDir = path.resolve(dataDir);
  }

  public async downloadVersion(version: string, side: MinecraftSide): Promise<DownloadVersionResult> {
    const manifest = await fetchJson<VersionManifest>(VERSION_MANIFEST_URL);
    const resolvedVersion = this.resolveVersion(manifest, version);
    const versionInfo = manifest.versions.find(candidate => candidate.id === resolvedVersion);
    if (!versionInfo) throw new Error(`Minecraft version not found: ${version}`);

    const versionJson = await fetchJson<VersionJson>(versionInfo.url);
    const download = versionJson.downloads[side];
    if (!download) throw new Error(`${side} download is not available for ${resolvedVersion}`);

    const versionDir = path.join(this.dataDir, "versions", encodeURIComponent(resolvedVersion));
    await mkdir(versionDir, { recursive: true });

    const versionJsonPath = path.join(versionDir, "version.json");
    const jarPath = path.join(versionDir, `${side}.jar`);
    const temporaryVersionJsonPath = `${versionJsonPath}.tmp-${randomUUID()}`;
    await writeFile(temporaryVersionJsonPath, JSON.stringify(versionJson, null, 2), "utf8");
    await rm(versionJsonPath, { force: true });
    await rename(temporaryVersionJsonPath, versionJsonPath);
    await this.downloadFile(download.url, jarPath, download.size, download.sha1);

    return {
      requestedVersion: version,
      resolvedVersion,
      side,
      jarPath,
      versionJsonPath
    };
  }

  private resolveVersion(manifest: VersionManifest, version: string): string {
    if (version === "latest" || version === "latest_release") return manifest.latest.release;
    if (version === "latest_snapshot") return manifest.latest.snapshot;
    return version;
  }

  private async downloadFile(url: string, outputPath: string, expectedSize: number, expectedSha1: string): Promise<void> {
    try {
      const existing = await stat(outputPath);
      if (existing.size === expectedSize && await hashFile(outputPath, "sha1") === expectedSha1.toLowerCase()) return;
    } catch {
      // download below
    }

    const temporaryPath = `${outputPath}.tmp-${randomUUID()}`;
    try {
      await downloadFile(url, temporaryPath);
      const downloaded = await stat(temporaryPath);
      if (downloaded.size !== expectedSize) throw new Error(`Download size mismatch. Expected ${expectedSize}, received ${downloaded.size}.`);
      const actualSha1 = await hashFile(temporaryPath, "sha1");
      if (actualSha1 !== expectedSha1.toLowerCase()) throw new Error(`Download SHA-1 mismatch. Expected ${expectedSha1}, received ${actualSha1}.`);
      await rm(outputPath, { force: true });
      await rename(temporaryPath, outputPath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
  }
}
