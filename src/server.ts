import { McpServer } from "@modelcontextprotocol/server";
import path from "node:path";
import { z } from "zod";

import { CodeEmbedding } from "./source/CodeEmbedding.js";
import { SourceIndexer } from "./source/SourceIndexer.js";
import { SearchEngine } from "./source/SearchEngine.js";
import { SourceCatalog } from "./source/SourceCatalog.js";

export const PROTOCOL_VERSION = "2026-07-28";

const optionalVersionSchema = z.string().optional().describe("Index label. It may be omitted only when exactly one matching index exists.");
const limitSchema = z.number().int().min(1).max(100).default(20);
const sourceTypeSchema = z.enum(["minecraft", "mod", "custom"]);
const symbolKindSchema = z.enum(["class", "interface", "enum", "record", "annotation", "method", "constructor", "field", "enum_constant"]);
const searchModeSchema = z.enum(["auto", "symbol", "text", "hybrid"]);
const searchFilterSchema = {
  sourceTypes: z.array(sourceTypeSchema).optional().describe("Limit results to Minecraft, mod, or custom source indexes."),
  pathPrefix: z.string().optional().describe("Only return source paths under this normalized prefix."),
  owner: z.string().optional().describe("Only return this class owner and its nested owners."),
  contextLines: z.number().int().min(0).max(20).default(2).describe("Surrounding lines for text and reference previews.")
};

const indexSchema = z.object({
  label: z.string(),
  generationId: z.string(),
  indexFormatVersion: z.number().int(),
  sourceType: sourceTypeSchema,
  minecraftVersion: z.string().optional(),
  side: z.enum(["client", "server"]).optional(),
  modId: z.string().optional(),
  modVersion: z.string().optional(),
  mappingNamespace: z.string().optional(),
  indexedAt: z.string(),
  fileCount: z.number().int(),
  symbolCount: z.number().int(),
  chunkCount: z.number().int(),
  parseErrorCount: z.number().int(),
  embeddingModel: z.string().optional(),
  embeddingDimensions: z.number().int().optional(),
  sourceDir: z.string(),
  databasePath: z.string(),
  vectorPath: z.string()
});
const searchHitSchema = z.object({
  version: z.string(),
  path: z.string(),
  line: z.number().int().optional(),
  endLine: z.number().int().optional(),
  owner: z.string().nullable().optional(),
  kind: z.enum([...symbolKindSchema.options, "file", "initializer"]).optional(),
  name: z.string().optional(),
  signature: z.string().optional(),
  score: z.number().optional(),
  previewStartLine: z.number().int().optional(),
  previewEndLine: z.number().int().optional(),
  preview: z.string()
});
const sourceRangeSchema = z.object({
  version: z.string(), path: z.string(), owner: z.string().nullable(),
  startLine: z.number().int(), endLine: z.number().int(), text: z.string()
});
const decompileSchema = z.object({ input: z.string(), outputDir: z.string(), decompilerJar: z.string() });
const methodInputSchema = {
  owner: z.string().describe("Relative path, simple class name, or fully qualified class name."),
  method: z.string(),
  signature: z.string().optional().describe("Substring of a candidate signature. Required when the method is overloaded.")
};

export function createServer(): McpServer {
  const dataDir = path.resolve(process.env.SOURCE_RAG_DATA ?? ".source-rag");
  const catalog = new SourceCatalog(dataDir);
  const embedding = new CodeEmbedding(dataDir);
  const indexer = new SourceIndexer(catalog, embedding);
  const search = new SearchEngine(catalog, embedding);
  const server = new McpServer({
    name: "source-rag-mcp",
    version: "0.3.0"
  }, {
    supportedProtocolVersions: [PROTOCOL_VERSION]
  });
  server.server.onclose = () => {
    void search.close();
    void embedding.close().catch(error => process.stderr.write(`[source-rag] failed to close embedding model: ${error instanceof Error ? error.message : String(error)}\n`));
    catalog.close();
  };

  server.registerTool("list_versions", {
    description: "List indexed Minecraft, mod, and custom source indexes with source metadata.",
    inputSchema: z.object({}),
    outputSchema: z.object({ indexes: z.array(indexSchema) })
  }, async () => {
    return structured({ indexes: catalog.listIndexes() });
  });

  server.registerTool("index_sources", {
    description: "Index a local decompiled Minecraft Java source tree.",
    inputSchema: z.object({
      version: z.string().describe("Version label, for example 26.1."),
      sourceDir: z.string().describe("Folder containing decompiled .java sources."),
      sourceType: sourceTypeSchema.default("custom"),
      minecraftVersion: z.string().optional(),
      modId: z.string().optional(),
      modVersion: z.string().optional(),
      mappingNamespace: z.string().optional()
    }),
    outputSchema: indexSchema
  }, async ({ version, sourceDir, sourceType, minecraftVersion, modId, modVersion, mappingNamespace }) => {
    const meta = await indexer.indexSources(version, sourceDir, {
      sourceType, minecraftVersion, modId, modVersion, mappingNamespace
    });
    return structured(meta);
  });

  server.registerTool("decompile_classes", {
    description: "Decompile a jar, class file, or class directory with Vineflower. Supply version to also index the output.",
    inputSchema: z.object({
      input: z.string().describe("Jar, .class file, or directory containing .class files."),
      outputDir: z.string().describe("Directory where decompiled .java files should be written."),
      version: z.string().optional().describe("Version label to index after decompilation. Omit to only decompile.")
    }),
    outputSchema: z.union([decompileSchema, z.object({ decompile: decompileSchema, index: indexSchema })])
  }, async ({ input, outputDir, version }) => {
    return structured(await indexer.decompileClasses(input, outputDir, version));
  });

  server.registerTool("add_minecraft_version", {
    description: "Download a Minecraft jar from Mojang metadata, decompile it, and index the sources.",
    inputSchema: z.object({
      version: z.string().describe("Exact version id, latest_release, latest_snapshot, or latest."),
      side: z.enum(["client", "server"]).default("client"),
      indexAs: z.string().optional().describe("Optional index label. Defaults to the resolved version id.")
    }),
    outputSchema: z.object({
      download: z.object({
        requestedVersion: z.string(), resolvedVersion: z.string(), side: z.enum(["client", "server"]),
        jarPath: z.string(), versionJsonPath: z.string()
      }),
      decompile: decompileSchema,
      index: indexSchema
    })
  }, async ({ version, side, indexAs }) => {
    return structured(await indexer.addMinecraftVersion(version, side, indexAs));
  });

  server.registerTool("add_mod_jar", {
    description: "Decompile and index a local mod jar. This tool does not download mod jars.",
    inputSchema: z.object({
      jarPath: z.string().describe("Local path to a mod jar."),
      modId: z.string().optional().describe("Optional mod id for the index label."),
      version: z.string().optional().describe("Optional mod version for the index label."),
      indexAs: z.string().optional().describe("Optional full index label. Defaults to mod:<jar-name> or mod:<modId>:<version>.")
    }),
    outputSchema: z.object({
      jarPath: z.string(), cachedJarPath: z.string(), indexLabel: z.string(),
      decompile: decompileSchema, index: indexSchema
    })
  }, async ({ jarPath, modId, version, indexAs }) => {
    const result = await indexer.addModJar({
      jarPath,
      modId,
      version,
      indexAs
    });

    return structured(result);
  });

  server.registerTool("search_code", {
    description: "Primary code search tool. Auto mode fuses symbol, exact text, BM25, and code-embedding results.",
    inputSchema: z.object({
      version: optionalVersionSchema,
      query: z.string().describe("A symbol, code fragment, or natural-language question."),
      mode: searchModeSchema.default("auto"),
      limit: limitSchema,
      kinds: z.array(symbolKindSchema).optional(),
      ...searchFilterSchema
    }),
    outputSchema: z.object({ hits: z.array(searchHitSchema) })
  }, async ({ version, query, mode, limit, kinds, sourceTypes, pathPrefix, owner, contextLines }) => {
    const hits = await search.searchCode(version, query, limit, mode, {
      kinds, sourceTypes, pathPrefix, owner, contextLines
    });
    return structured({ hits });
  });

  server.registerTool("get_source", {
    description: "Read a source file by path or class name. Supply both startLine and endLine for an inclusive range; omit both for the full file.",
    inputSchema: z.object({
      version: z.string(),
      fileOrClass: z.string(),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      contextLines: z.number().int().min(0).max(50).default(3).describe("Surrounding context for a line range. Ignored when reading the full file.")
    }),
    outputSchema: sourceRangeSchema
  }, async ({ version, fileOrClass, startLine, endLine, contextLines }) => {
    if (startLine !== undefined || endLine !== undefined) {
      if (startLine === undefined || endLine === undefined) throw new Error("Provide both startLine and endLine, or omit both for the full file.");
      return structured(await search.getSourceRange(version, fileOrClass, startLine, endLine, contextLines));
    }
    const source = await search.getSource(version, fileOrClass);
    return structured({
      version: source.version,
      path: source.path,
      owner: source.fullName,
      startLine: 1,
      endLine: source.text.split(/\r?\n/).length,
      text: source.text
    });
  });

  server.registerTool("list_parse_errors", {
    description: "List indexed source files containing Java parse errors. Returns counts, not exact error locations.",
    inputSchema: z.object({
      version: z.string(),
      limit: limitSchema,
      pathPrefix: z.string().optional().describe("Only return source paths under this normalized prefix.")
    }),
    outputSchema: z.object({ files: z.array(z.object({ version: z.string(), path: z.string(), parseErrorCount: z.number().int() })) })
  }, async ({ version, limit, pathPrefix }) => {
    return structured({ files: search.listParseErrors(version, limit, pathPrefix) });
  });

  server.registerTool("get_method_source", {
    description: "Read a method body from a class. Supports inner class owners and overloaded methods.",
    inputSchema: z.object({
      version: z.string(),
      ...methodInputSchema
    }),
    outputSchema: searchHitSchema
  }, async ({ version, owner, method, signature }) => {
    return structured(await search.getMethodSource(version, owner, method, signature));
  });

  server.registerTool("compare_method_source", {
    description: "Compare the same method across two indexed versions and return both bodies plus a unified diff.",
    inputSchema: z.object({
      fromVersion: z.string(),
      toVersion: z.string(),
      ...methodInputSchema
    }),
    outputSchema: z.object({ owner: z.string(), method: z.string(), from: searchHitSchema, to: searchHitSchema, changed: z.boolean(), diff: z.string() })
  }, async ({ fromVersion, toVersion, owner, method, signature }) => {
    return structured(await search.compareMethodSource(fromVersion, toVersion, owner, method, signature));
  });

  server.registerTool("find_references", {
    description: "Find exact word references to a symbol.",
    inputSchema: z.object({
      version: optionalVersionSchema,
      symbol: z.string(),
      limit: limitSchema,
      excludeDeclaration: z.boolean().default(true),
      ...searchFilterSchema
    }),
    outputSchema: z.object({ hits: z.array(searchHitSchema) })
  }, async ({ version, symbol, limit, excludeDeclaration, sourceTypes, pathPrefix, owner, contextLines }) => {
    const hits = await search.findReferences(version, symbol, limit, {
      excludeDeclaration, sourceTypes, pathPrefix, owner, contextLines
    });
    return structured({ hits });
  });

  return server;
}

function structured<T>(value: T) {
  return {
    content: [],
    structuredContent: value
  };
}
