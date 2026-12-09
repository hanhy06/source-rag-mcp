import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

import { quantizeVector, quantizedCosine } from "../dist/source/CodeEmbedding.js";
import { IndexBuilder } from "../dist/source/IndexBuilder.js";
import { SourceCatalog } from "../dist/source/SourceCatalog.js";
import { Decompiler } from "../dist/source/Decompiler.js";
import { VersionDownloader } from "../dist/source/VersionDownloader.js";

test("quantized vectors preserve cosine similarity", () => {
  const vector = quantizeVector([0.1, 0.2, 0.3]);
  assert.equal(quantizedCosine(vector, vector), 1);
});

test("MCP exposes eleven tools with typed results, unified reads, and signature selection", async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "source-rag-mcp-"));
  const previousData = process.env.SOURCE_RAG_DATA;
  const previousEmbeddings = process.env.SOURCE_RAG_EMBEDDINGS;
  process.env.SOURCE_RAG_DATA = dataDir;
  process.env.SOURCE_RAG_EMBEDDINGS = "disabled";
  let client;
  let entry;
  try {
    const sourceDir = path.join(dataDir, "fixture-sources");
    await cp(path.resolve("test/fixtures"), sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, "demo", "Overloaded.java"), "package demo; class Overloaded { void run(int amount) {} void run(String reason) {} }");
    const catalog = new SourceCatalog(dataDir);
    const builder = new IndexBuilder(catalog);
    await builder.indexSources("fixture-v1", sourceDir, { sourceType: "custom" });
    await builder.indexSources("fixture-v2", path.resolve("test/fixtures-v2"), { sourceType: "custom" });
    await builder.indexSources("fixture-errors", path.resolve("test/fixtures-errors"), { sourceType: "custom" });
    const { SearchEngine } = await import("../dist/source/SearchEngine.js");
    const comparison = await new SearchEngine(catalog).compareMethodSource("fixture-v1", "fixture-v2", "demo.DurableItem", "damageAndBreak");
    assert.equal(comparison.changed, true);
    assert.match(comparison.diff, /Math\.max/);
    catalog.close();

    const { createServer } = await import("../dist/server.js");
    const server = createServer();
    client = new Client({ name: "source-rag-test", version: "1.0.0" }, {
      versionNegotiation: { mode: { pin: "2026-07-28" } }
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    entry = serveStdio(() => server, { transport: serverTransport, legacy: "reject" });
    await client.connect(clientTransport);
    assert.equal(client.getProtocolEra(), "modern");
    assert.deepEqual(client.getDiscoverResult().supportedVersions, ["2026-07-28"]);
    const tools = await client.listTools();
    assert.ok(tools.tools.some(tool => tool.name === "search_code" && tool.outputSchema));
    assert.ok(tools.tools.some(tool => tool.name === "list_parse_errors" && tool.outputSchema));
    const parseErrors = await client.callTool({
      name: "list_parse_errors",
      arguments: { version: "fixture-errors", limit: 10 }
    });
    assert.equal(parseErrors.structuredContent.files[0].path, "demo/Broken.java");
    assert.ok(parseErrors.structuredContent.files[0].parseErrorCount > 0);
    const filteredParseErrors = await client.callTool({
      name: "list_parse_errors",
      arguments: { version: "fixture-errors", limit: 10, pathPrefix: "other/" }
    });
    assert.deepEqual(filteredParseErrors.structuredContent.files, []);
    const result = await client.callTool({
      name: "get_source",
      arguments: { version: "fixture-v1", fileOrClass: "demo.DurableItem", startLine: 4, endLine: 9, contextLines: 0 }
    });
    assert.deepEqual(result.content, []);
    assert.equal(result.structuredContent.startLine, 4);
    assert.match(result.structuredContent.text, /damageAndBreak/);
    assert.equal(result.structuredContent.endLine, 9);
    assert.equal(result.structuredContent.text.split("\n").length, 6);

    const call = async (name, args = {}) => {
      const response = await client.callTool({ name, arguments: args });
      assert.notEqual(response.isError, true, JSON.stringify(response));
      assert.deepEqual(response.content, []);
      return response.structuredContent;
    };
    const full = await call("get_source", { version: "fixture-v1", fileOrClass: "demo.DurableItem" });
    assert.equal(full.startLine, 1);
    assert.equal(full.endLine, full.text.split(/\r?\n/).length);
    assert.match(full.text, /private int durability/);
    for (const range of [{ startLine: 4 }, { startLine: 9, endLine: 4 }, { startLine: 999, endLine: 1000 }]) {
      const invalid = await client.callTool({ name: "get_source", arguments: { version: "fixture-v1", fileOrClass: "demo.DurableItem", ...range } });
      assert.equal(invalid.isError, true);
    }
    for (const mode of ["auto", "symbol", "text", "hybrid"]) {
      const { hits } = await call("search_code", { version: "fixture-v1", query: "damageAndBreak", mode });
      assert.ok(hits.some(hit => hit.name === "damageAndBreak"));
    }
    const { hits: references } = await call("find_references", { version: "fixture-v1", symbol: "breakItem", excludeDeclaration: true });
    assert.equal(references.length, 1);
    const method = await call("get_method_source", { version: "fixture-v1", owner: "demo.DurableItem", method: "damageAndBreak" });
    assert.match(method.preview, /this\.durability -= amount/);
    const ambiguous = await client.callTool({ name: "get_method_source", arguments: { version: "fixture-v1", owner: "demo.Overloaded", method: "run" } });
    assert.equal(ambiguous.isError, true);
    const candidates = ambiguous.content.filter(content => content.type === "text").map(content => content.text).join("\n");
    assert.match(candidates, /run\(int amount\)/);
    assert.match(candidates, /run\(String reason\)/);
    const selected = await call("get_method_source", { version: "fixture-v1", owner: "demo.Overloaded", method: "run", signature: "run(String reason)" });
    assert.match(selected.signature, /String reason/);
    const compared = await call("compare_method_source", { fromVersion: "fixture-v1", toVersion: "fixture-v2", owner: "demo.DurableItem", method: "damageAndBreak" });
    assert.equal(compared.changed, true);
    assert.match(compared.diff, /Math\.max/);

    // Exercise preparation-tool schemas without downloading Minecraft, a model, or a decompiler.
    const jarPath = path.join(dataDir, "example.jar");
    await writeFile(jarPath, "fixture jar");
    t.mock.method(Decompiler.prototype, "decompile", async (input, outputDir) => {
      await cp(path.resolve("test/fixtures"), outputDir, { recursive: true });
      return { input, outputDir, decompilerJar: "fixture-vineflower.jar", stdout: "full decompiler log", stderr: "full diagnostics" };
    });
    t.mock.method(VersionDownloader.prototype, "downloadVersion", async (version, side) => ({
      requestedVersion: version, resolvedVersion: "fixture-minecraft", side, jarPath, versionJsonPath: path.join(dataDir, "version.json")
    }));
    const decompiled = await call("decompile_classes", { input: jarPath, outputDir: path.join(dataDir, "decompiled") });
    assert.equal(decompiled.decompilerJar, "fixture-vineflower.jar");
    assert.equal(Object.hasOwn(decompiled, "stdout"), false);
    assert.equal(Object.hasOwn(decompiled, "stderr"), false);
    assert.ok((await call("list_versions")).indexes.every(index => index.label !== "decompiled"));
    const indexed = await call("decompile_classes", { input: jarPath, outputDir: path.join(dataDir, "decompiled"), version: "decompiled" });
    assert.equal(indexed.index.label, "decompiled");
    assert.equal(Object.hasOwn(indexed.decompile, "stdout"), false);
    const minecraft = await call("add_minecraft_version", { version: "latest_release", side: "server" });
    assert.equal(minecraft.index.minecraftVersion, "fixture-minecraft");
    assert.equal(minecraft.index.side, "server");
    const mod = await call("add_mod_jar", { jarPath, modId: "fixture-mod", version: "1.0" });
    assert.equal(mod.index.label, "mod:fixture-mod:1.0");
    assert.equal(mod.index.modVersion, "1.0");
  } finally {
    await client?.close();
    await entry?.close();
    if (previousData === undefined) delete process.env.SOURCE_RAG_DATA;
    else process.env.SOURCE_RAG_DATA = previousData;
    if (previousEmbeddings === undefined) delete process.env.SOURCE_RAG_EMBEDDINGS;
    else process.env.SOURCE_RAG_EMBEDDINGS = previousEmbeddings;
    await rm(dataDir, { recursive: true, force: true });
  }
});
