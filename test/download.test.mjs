import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { downloadFile, fetchJson, hashFile } from "../dist/source/Download.js";
import { Decompiler } from "../dist/source/Decompiler.js";
import { VersionDownloader } from "../dist/source/VersionDownloader.js";

function mockHttps(t, route) {
  t.mock.method(https, "get", (url, onResponse) => {
    const request = new EventEmitter();
    queueMicrotask(() => {
      try {
        const { status = 200, headers = {}, body = [] } = route(String(url));
        const response = Readable.from(body);
        response.statusCode = status;
        response.statusMessage = "fixture";
        response.headers = headers;
        onResponse(response);
      } catch (error) {
        request.emit("error", error);
      }
    });
    return request;
  });
}

test("shared HTTPS transfers follow redirects, hash complete files, and reject failed streams", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "source-rag-download-"));
  const destination = path.join(root, "download.bin");
  mockHttps(t, url => {
    switch (new URL(url).pathname) {
      case "/redirect": return { status: 302, headers: { location: "/file" } };
      case "/file": return { body: ["a", "bc"] };
      case "/json": return { body: ['{"version":', '"fixture"}'] };
      case "/loop": return { status: 302, headers: { location: "/loop" } };
      case "/broken": return { body: (async function* () { yield "partial"; throw new Error("response interrupted"); })() };
      default: return { status: 404 };
    }
  });
  try {
    await downloadFile("https://fixture/redirect", destination);
    assert.equal(await readFile(destination, "utf8"), "abc");
    assert.equal(await hashFile(destination, "sha1"), "a9993e364706816aba3e25717850c26c9cd0d89d");
    assert.equal(await hashFile(destination, "sha256"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.deepEqual(await fetchJson("https://fixture/json"), { version: "fixture" });
    await assert.rejects(fetchJson("https://fixture/loop"), /Too many redirects/);
    await assert.rejects(downloadFile("https://fixture/missing", destination), /404/);
    await assert.rejects(downloadFile("https://fixture/broken", destination), /response interrupted/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Minecraft downloads verify cache, size and SHA-1 before replacing a jar", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "source-rag-mojang-"));
  let jarRequests = 0;
  const download = { size: 3, sha1: "a9993e364706816aba3e25717850c26c9cd0d89d", url: "https://fixture/client.jar" };
  mockHttps(t, url => {
    if (url.endsWith("version_manifest_v2.json")) return { body: [JSON.stringify({ latest: { release: "fixture" }, versions: [{ id: "fixture", url: "https://fixture/version" }] })] };
    if (url.endsWith("/version")) return { body: [JSON.stringify({ id: "fixture", downloads: { client: download } })] };
    assert.equal(url, download.url);
    jarRequests++;
    return { body: ["abc"] };
  });
  try {
    const downloader = new VersionDownloader(root);
    const first = await downloader.downloadVersion("latest_release", "client");
    assert.equal(await readFile(first.jarPath, "utf8"), "abc");
    await downloader.downloadVersion("fixture", "client");
    assert.equal(jarRequests, 1);
    download.size = 4;
    await assert.rejects(downloader.downloadVersion("fixture", "client"), /size mismatch/);
    download.size = 3;
    download.sha1 = "0".repeat(40);
    await assert.rejects(downloader.downloadVersion("fixture", "client"), /SHA-1 mismatch/);
    assert.equal(await readFile(first.jarPath, "utf8"), "abc");
    assert.ok((await readdir(path.dirname(first.jarPath))).every(name => !name.includes(".tmp-")));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Vineflower rejects a jar with the wrong SHA-256 and removes its temporary download", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "source-rag-vineflower-"));
  const input = path.join(root, "input.jar");
  await writeFile(input, "fixture");
  mockHttps(t, () => ({ body: ["abc"] }));
  try {
    await assert.rejects(new Decompiler(root).decompile(input, path.join(root, "output")), /SHA-256 mismatch/);
    assert.deepEqual(await readdir(path.join(root, "tools")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
