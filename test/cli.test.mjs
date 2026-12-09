import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { SearchEngine } from "../dist/source/SearchEngine.js";
import { SourceCatalog } from "../dist/source/SourceCatalog.js";
import { SourceIndexer } from "../dist/source/SourceIndexer.js";

const run = promisify(execFile);
const cliPath = path.resolve("dist/cli.js");

test("CLI publishes indexes to a running stdio MCP server and preserves them on failure", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "source-rag-cli-"));
  const dataDir = path.join(root, "data");
  const env = { ...process.env, SOURCE_RAG_DATA: dataDir, SOURCE_RAG_EMBEDDINGS: "disabled" };
  const cli = args => run(process.execPath, [cliPath, ...args], { env, timeout: 30_000, windowsHide: true });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.resolve("dist/index.js")], env, stderr: "pipe"
  });
  const client = new Client({ name: "cli-integration-test", version: "1.0.0" }, {
    versionNegotiation: { mode: { pin: "2026-07-28" } }
  });
  const call = async (name, args = {}) => {
    const response = await client.callTool({ name, arguments: args });
    assert.notEqual(response.isError, true, JSON.stringify(response));
    return response.structuredContent;
  };
  try {
    await client.connect(transport);
    assert.deepEqual(await call("list_versions"), { indexes: [] });

    const first = await cli(["index-sources", "--version", "fixture", "--source-dir", path.resolve("test/fixtures"), "--json"]);
    const original = JSON.parse(first.stdout);
    assert.equal(original.label, "fixture");
    assert.ok(original.fileCount > 0);
    assert.match(first.stderr, /indexed/);
    assert.equal((await call("list_versions")).indexes[0].generationId, original.generationId);
    assert.match((await call("get_source", { version: "fixture", fileOrClass: "demo.DurableItem" })).text, /this\.durability -= amount/);

    const next = await cli(["index-sources", "--version", "fixture", "--source-dir", path.resolve("test/fixtures-v2"), "--json"]);
    const replacement = JSON.parse(next.stdout);
    assert.notEqual(replacement.generationId, original.generationId);
    assert.match((await call("get_source", { version: "fixture", fileOrClass: "demo.DurableItem" })).text, /Math\.max/);
    const { hits } = await call("search_code", { version: "fixture", query: "damageAndBreak" });
    assert.ok(hits.some(hit => hit.name === "damageAndBreak"));

    await assert.rejects(cli(["index-sources", "--version", "fixture", "--source-dir", path.join(root, "missing")]), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /ENOENT/);
      return true;
    });
    assert.equal((await call("list_versions")).indexes[0].generationId, replacement.generationId);
    assert.match((await call("get_source", { version: "fixture", fileOrClass: "demo.DurableItem" })).text, /Math\.max/);

    const explicitDir = path.join(root, "explicit-data");
    assert.deepEqual(JSON.parse((await cli(["list-versions", "--data-dir", explicitDir, "--json"])).stdout), []);
    assert.equal(JSON.parse((await cli(["list-versions", "--json"])).stdout)[0].label, "fixture");
    assert.match((await cli(["list-versions"])).stdout, /fixture: \d+ files/);
    await assert.rejects(cli(["list-versions", "--side", "client"]), error => error.code === 1 && /not supported/.test(error.stderr));
  } finally {
    await client.close();
    await transport.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an in-flight hybrid search keeps its original generation while CLI replaces the index", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "source-rag-generation-"));
  const dataDir = path.join(root, "data");
  const oldSources = path.join(root, "old");
  const newSources = path.join(root, "new");
  await mkdir(oldSources);
  await mkdir(newSources);
  await writeFile(path.join(oldSources, "Example.java"), "class Example { void generationMarker() {} }");
  await writeFile(path.join(newSources, "Replacement.java"), "class Replacement { void generationMarker() {} }");
  const catalog = new SourceCatalog(dataDir);
  const queryStarted = Promise.withResolvers();
  const resumeQuery = Promise.withResolvers();
  let pauseQuery = false;
  const embedding = {
    enabled: true, dimensions: 2, modelName: "test-vectors",
    embedDocuments: async documents => documents.map(() => new Int8Array([127, 0])),
    embedQuery: async () => {
      if (pauseQuery) {
        queryStarted.resolve();
        await resumeQuery.promise;
      }
      return new Int8Array([127, 0]);
    }
  };
  const search = new SearchEngine(catalog, embedding);
  let inFlight;
  try {
    const original = await new SourceIndexer(catalog, embedding).indexSources("fixture", oldSources, { sourceType: "custom" });
    // Simulate a long-lived active index: its age must not make it eligible for immediate cleanup after replacement.
    const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1_000);
    await utimes(catalog.generationDir(original.generationId), oldDate, oldDate);
    const baseline = await search.searchCode("fixture", "generationMarker", 10);
    assert.ok(baseline.some(hit => hit.path === "Example.java"));
    pauseQuery = true;
    inFlight = search.searchCode("fixture", "generationMarker", 10);
    await queryStarted.promise;

    const env = { ...process.env, SOURCE_RAG_DATA: dataDir, SOURCE_RAG_EMBEDDINGS: "disabled" };
    await run(process.execPath, [cliPath, "index-sources", "--version", "fixture", "--source-dir", newSources], { env, timeout: 30_000, windowsHide: true });
    // Another build runs maintenance while the original query is still waiting.
    await assert.rejects(run(process.execPath, [cliPath, "index-sources", "--version", "fixture", "--source-dir", path.join(root, "missing")], { env, timeout: 30_000, windowsHide: true }));
    resumeQuery.resolve();
    assert.deepEqual(await inFlight, baseline);
    const next = await search.searchCode("fixture", "generationMarker", 10);
    assert.ok(next.some(hit => hit.path === "Replacement.java"));
    assert.ok(next.every(hit => hit.path !== "Example.java"));
  } finally {
    resumeQuery.resolve();
    await inFlight?.catch(() => {});
    await search.close();
    catalog.close();
    await rm(root, { recursive: true, force: true });
  }
});
