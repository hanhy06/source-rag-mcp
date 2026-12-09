import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const protocolVersion = "2026-07-28";

test("stdio serves modern requests without initialization and validates each request's version", { timeout: 30_000 }, async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "source-rag-protocol-"));
  const child = spawn(process.execPath, [path.resolve("dist/index.js")], {
    env: { ...process.env, SOURCE_RAG_DATA: dataDir, SOURCE_RAG_EMBEDDINGS: "disabled" },
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, timeout: 25_000
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", text => { diagnostics += text; });
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  let nextId = 0;
  const request = async (method, params = {}, version = protocolVersion) => {
    const id = ++nextId;
    if (version !== null) {
      params = { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {}
      } };
    }
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const { value, done } = await responses.next();
    assert.equal(done, false, diagnostics);
    const response = JSON.parse(value);
    assert.equal(response.jsonrpc, "2.0");
    assert.equal(response.id, id);
    return response;
  };
  let exit;
  try {
    const unsupported = await request("server/discover", {}, "2099-01-01");
    assert.equal(unsupported.error.code, -32022);
    assert.deepEqual(unsupported.error.data, { requested: "2099-01-01", supported: [protocolVersion] });

    // Neither initialize nor server/discover is needed before listing or using tools.
    const listed = await request("tools/list");
    assert.equal(listed.result.resultType, "complete");
    assert.equal(listed.result.ttlMs, 0);
    assert.equal(listed.result.cacheScope, "private");
    assert.equal(listed.result._meta["io.modelcontextprotocol/serverInfo"].name, "source-rag-mcp");
    assert.equal(listed.result.tools.length, 11);
    assert.deepEqual(listed.result.tools.map(tool => tool.name).sort(), [
      "add_minecraft_version", "add_mod_jar", "compare_method_source", "decompile_classes", "find_references",
      "get_method_source", "get_source", "index_sources", "list_parse_errors", "list_versions", "search_code"
    ]);
    const searchTool = listed.result.tools.find(tool => tool.name === "search_code");
    assert.equal(searchTool.inputSchema.type, "object");
    assert.match(searchTool.inputSchema.properties.query.description, /natural-language/);
    assert.equal(searchTool.inputSchema.properties.mode.default, "auto");
    assert.equal(searchTool.outputSchema.type, "object");
    assert.equal(searchTool.outputSchema.properties.hits.items.properties.preview.type, "string");
    const methodTool = listed.result.tools.find(tool => tool.name === "get_method_source");
    assert.deepEqual(Object.keys(methodTool.inputSchema.properties).sort(), ["method", "owner", "signature", "version"]);
    const decompileTool = listed.result.tools.find(tool => tool.name === "decompile_classes");
    assert.equal(Object.hasOwn(decompileTool.inputSchema.properties, "indexAfter"), false);
    const listedAgain = await request("tools/list");
    assert.deepEqual(listedAgain.result.tools, listed.result.tools);

    const discover = await request("server/discover");
    assert.equal(discover.result.resultType, "complete");
    assert.deepEqual(discover.result.supportedVersions, [protocolVersion]);
    assert.ok(discover.result.capabilities.tools);
    assert.equal(discover.result.ttlMs, 0);
    assert.equal(discover.result.cacheScope, "private");

    const indexed = await request("tools/call", {
      name: "index_sources", arguments: { version: "fixture", sourceDir: path.resolve("test/fixtures") }
    });
    assert.equal(indexed.result.resultType, "complete");
    assert.equal(indexed.result.structuredContent.label, "fixture");
    assert.ok(indexed.result.structuredContent.fileCount > 0);
    const source = await request("tools/call", {
      name: "get_source", arguments: { version: "fixture", fileOrClass: "demo.DurableItem", startLine: 1, endLine: 9 }
    });
    assert.equal(source.result.resultType, "complete");
    assert.match(source.result.structuredContent.text, /damageAndBreak/);

    const missingSource = await request("tools/call", {
      name: "get_source", arguments: { version: "fixture", fileOrClass: "MissingClass" }
    });
    assert.equal(missingSource.result.resultType, "complete");
    assert.equal(missingSource.result.isError, true);
    assert.ok(missingSource.result.content.some(content => content.type === "text"));

    const missingMeta = await request("tools/list", {}, null);
    assert.equal(missingMeta.error.code, -32602);
    const wrongVersion = await request("tools/list", {}, "2025-11-25");
    assert.equal(wrongVersion.error.code, -32022);
    assert.deepEqual(wrongVersion.error.data.supported, [protocolVersion]);
    const afterErrors = await request("tools/call", { name: "list_versions", arguments: {} });
    assert.equal(afterErrors.result.structuredContent.indexes[0].label, "fixture");
  } finally {
    child.stdin.end();
    const forceClose = setTimeout(() => child.kill(), 3_000);
    try {
      exit = await closed;
    } finally {
      clearTimeout(forceClose);
      lines.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  }
  assert.equal(exit.code, 0, diagnostics);
  assert.equal(exit.signal, null);
});
