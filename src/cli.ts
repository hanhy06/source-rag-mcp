#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";

import { CodeEmbedding } from "./source/CodeEmbedding.js";
import { SourceCatalog, type CatalogIndex } from "./source/SourceCatalog.js";
import { SourceIndexer } from "./source/SourceIndexer.js";

const options = {
  "data-dir": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "string" },
  "source-dir": { type: "string" },
  "source-type": { type: "string" },
  "minecraft-version": { type: "string" },
  "mod-id": { type: "string" },
  "mod-version": { type: "string" },
  "mapping-namespace": { type: "string" },
  side: { type: "string" },
  "index-as": { type: "string" },
  "jar-path": { type: "string" },
  input: { type: "string" },
  "output-dir": { type: "string" }
} as const;

const commandOptions: Record<string, readonly (keyof typeof options)[]> = {
  "index-sources": ["version", "source-dir", "source-type", "minecraft-version", "mod-id", "mod-version", "mapping-namespace"],
  "add-minecraft-version": ["version", "side", "index-as"],
  "add-mod-jar": ["jar-path", "mod-id", "version", "index-as"],
  "decompile-classes": ["input", "output-dir", "version"],
  "list-versions": []
};

const usage = `Usage: source-rag <command> [options]

Commands:
  index-sources          --version <label> --source-dir <folder>
                         [--source-type minecraft|mod|custom] [--minecraft-version <id>]
                         [--mod-id <id>] [--mod-version <version>] [--mapping-namespace <name>]
  add-minecraft-version  --version <id|latest_release|latest_snapshot|latest>
                         [--side client|server] [--index-as <label>]
  add-mod-jar            --jar-path <file> [--mod-id <id>] [--version <version>] [--index-as <label>]
  decompile-classes      --input <jar|class|folder> --output-dir <folder> [--version <label>]
  list-versions

Global options (after the command):
  --data-dir <folder>    Overrides SOURCE_RAG_DATA; default: ./.source-rag
  --json                 Write the result as JSON to stdout
  --help, -h             Show this help

decompile-classes also indexes the output when --version is supplied.
Progress and errors go to stderr. Exit code: 0 on success, 1 on failure.
`;

function required(value: unknown, option: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${option} is required.`);
  return value;
}

function indexSummary(index: CatalogIndex): string {
  return `Indexed ${index.label}: ${index.fileCount} files, ${index.symbolCount} symbols, ${index.chunkCount} chunks.`;
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage);
    return;
  }
  if (!Object.hasOwn(commandOptions, command)) throw new Error(`Unknown command: ${command}. Use --help to list commands.`);
  const { values } = parseArgs({ args, options, allowPositionals: false });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  for (const name of Object.keys(values) as (keyof typeof options)[]) {
    if (!["data-dir", "json", "help"].includes(name) && !commandOptions[command].includes(name)) {
      throw new Error(`--${name} is not supported by ${command}.`);
    }
  }
  const sourceType = values["source-type"] ?? "custom";
  if (sourceType !== "minecraft" && sourceType !== "mod" && sourceType !== "custom") throw new Error("--source-type must be minecraft, mod, or custom.");
  const side = values.side ?? "client";
  if (side !== "client" && side !== "server") throw new Error("--side must be client or server.");

  const dataDir = path.resolve(values["data-dir"] ?? process.env.SOURCE_RAG_DATA ?? ".source-rag");
  const catalog = new SourceCatalog(dataDir);
  let embedding: CodeEmbedding | undefined;
  try {
    let result: object;
    let summary: string;
    if (command === "list-versions") {
      const indexes = catalog.listIndexes();
      result = indexes;
      summary = indexes.map(index => `${index.label}: ${index.fileCount} files, ${index.symbolCount} symbols`).join("\n") || "No indexes.";
    } else {
      embedding = new CodeEmbedding(dataDir);
      const indexer = new SourceIndexer(catalog, embedding);
      switch (command) {
        case "index-sources": {
          const index = await indexer.indexSources(required(values.version, "--version"), required(values["source-dir"], "--source-dir"), {
            sourceType, minecraftVersion: values["minecraft-version"], modId: values["mod-id"],
            modVersion: values["mod-version"], mappingNamespace: values["mapping-namespace"]
          });
          result = index;
          summary = indexSummary(index);
          break;
        }
        case "add-minecraft-version": {
          const added = await indexer.addMinecraftVersion(required(values.version, "--version"), side, values["index-as"]);
          result = added;
          summary = indexSummary(added.index);
          break;
        }
        case "add-mod-jar": {
          const added = await indexer.addModJar({
            jarPath: required(values["jar-path"], "--jar-path"), modId: values["mod-id"],
            version: values.version, indexAs: values["index-as"]
          });
          result = added;
          summary = indexSummary(added.index);
          break;
        }
        case "decompile-classes": {
          const decompiled = await indexer.decompileClasses(required(values.input, "--input"), required(values["output-dir"], "--output-dir"), values.version);
          result = decompiled;
          summary = "index" in decompiled ? indexSummary(decompiled.index) : `Decompiled to ${decompiled.outputDir}.`;
          break;
        }
        default: throw new Error(`Unknown command: ${command}`);
      }
    }
    process.stdout.write(`${values.json ? JSON.stringify(result) : summary}\n`);
  } finally {
    try {
      await embedding?.close();
    } finally {
      catalog.close();
    }
  }
}

main().catch(error => {
  process.stderr.write(`[source-rag] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
