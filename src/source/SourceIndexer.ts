import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";

import { Decompiler, type DecompileResult } from "./Decompiler.js";
import { CodeEmbedding } from "./CodeEmbedding.js";
import { IndexBuilder, type BuildIndexMetadata } from "./IndexBuilder.js";
import { SourceCatalog, type CatalogIndex } from "./SourceCatalog.js";
import { VersionDownloader, type MinecraftSide } from "./VersionDownloader.js";

export type DecompileSummary = Omit<DecompileResult, "stdout" | "stderr">;

export type AddModJarParameter = {
  jarPath: string;
  modId?: string;
  version?: string;
  indexAs?: string;
};

export type AddModJarResult = {
  jarPath: string;
  cachedJarPath: string;
  indexLabel: string;
  decompile: DecompileSummary;
  index: CatalogIndex;
};

export class SourceIndexer {
  private readonly dataDir: string;
  private readonly decompiler: Decompiler;
  private readonly indexBuilder: IndexBuilder;
  private readonly downloader: VersionDownloader;

  public constructor(catalog: SourceCatalog, embedding = new CodeEmbedding(catalog.rootDir)) {
    this.dataDir = catalog.rootDir;
    this.decompiler = new Decompiler(this.dataDir);
    this.indexBuilder = new IndexBuilder(catalog, undefined, embedding);
    this.downloader = new VersionDownloader(this.dataDir);
  }

  public async indexSources(version: string, sourceDir: string, metadata: BuildIndexMetadata): Promise<CatalogIndex> {
    return await this.indexBuilder.indexSources(version, sourceDir, metadata);
  }

  public async decompileClasses(input: string, outputDir: string, version?: string) {
    const decompile = await this.decompile(input, outputDir);
    if (version === undefined) return decompile;
    const index = await this.indexSources(version, outputDir, { sourceType: "custom" });
    return { decompile, index };
  }

  public async addMinecraftVersion(version: string, side: MinecraftSide = "client", indexAs?: string) {
    const download = await this.downloader.downloadVersion(version, side);
    const sourceDir = path.join(this.dataDir, "work", randomUUID());
    try {
      const decompile = await this.decompile(download.jarPath, sourceDir);
      const index = await this.indexSources(indexAs ?? download.resolvedVersion, sourceDir, {
        sourceType: "minecraft", minecraftVersion: download.resolvedVersion, side
      });
      return { download, decompile, index };
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }
  }

  public async addModJar(parameter: AddModJarParameter): Promise<AddModJarResult> {
    const jarPath = path.resolve(parameter.jarPath);
    const jarStat = await stat(jarPath);
    if (!jarStat.isFile()) throw new Error(`jarPath is not a file: ${jarPath}`);
    if (path.extname(jarPath).toLowerCase() !== ".jar") throw new Error(`jarPath is not a jar file: ${jarPath}`);

    const indexLabel = parameter.indexAs ?? this.createIndexLabel(jarPath, parameter.modId, parameter.version);
    const cacheKey = createHash("sha256").update(indexLabel).digest("hex").slice(0, 24);
    const cacheDir = path.join(this.dataDir, "mods", cacheKey);
    await mkdir(cacheDir, { recursive: true });

    const cachedJarPath = path.join(cacheDir, "mod.jar");
    const temporaryJarPath = `${cachedJarPath}.tmp-${randomUUID()}`;
    try {
      await copyFile(jarPath, temporaryJarPath);
      await rm(cachedJarPath, { force: true });
      await rename(temporaryJarPath, cachedJarPath);
    } catch (error) {
      await rm(temporaryJarPath, { force: true });
      throw error;
    }

    const sourceDir = path.join(this.dataDir, "work", randomUUID());
    let decompile: DecompileSummary;
    let index: CatalogIndex;
    try {
      decompile = await this.decompile(cachedJarPath, sourceDir);
      index = await this.indexBuilder.indexSources(indexLabel, sourceDir, {
        sourceType: "mod",
        modId: parameter.modId ?? this.safeLabelPart(path.basename(jarPath, ".jar")),
        modVersion: parameter.version
      });
    } finally {
      await rm(sourceDir, { recursive: true, force: true });
    }

    return {
      jarPath,
      cachedJarPath,
      indexLabel,
      decompile,
      index
    };
  }

  private async decompile(input: string, outputDir: string): Promise<DecompileSummary> {
    const result = await this.decompiler.decompile(input, outputDir);
    return { input: result.input, outputDir: result.outputDir, decompilerJar: result.decompilerJar };
  }

  private createIndexLabel(jarPath: string, modId: string | undefined, version: string | undefined): string {
    const id = this.safeLabelPart(modId ?? path.basename(jarPath, ".jar"));
    if (!version) return `mod:${id}`;

    return `mod:${id}:${this.safeLabelPart(version)}`;
  }

  private safeLabelPart(value: string): string {
    return value.trim()
      .replace(/\.jar$/i, "")
      .replace(/[^A-Za-z0-9_.+-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "unknown";
  }
}
