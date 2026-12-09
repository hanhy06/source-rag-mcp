import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { IndexBuilder } from "../dist/source/IndexBuilder.js";
import { SearchEngine } from "../dist/source/SearchEngine.js";
import { SourceCatalog } from "../dist/source/SourceCatalog.js";

test("SearchEngine queries v3 symbols, lexical chunks, methods, and references", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "source-rag-search-"));
  const sourceDir = path.join(root, "sources");
  await cp(path.resolve("test/fixtures"), sourceDir, { recursive: true });
  await writeFile(path.join(sourceDir, "demo", "OtherItem.java"), "package demo; class OtherItem { void damageAndBreak(String reason) {} }");
  await writeFile(path.join(sourceDir, "demo", "Overloaded.java"), "package demo; class Overloaded { void run(int amount) {} void run(String reason) {} }");
  await writeFile(path.join(sourceDir, "demo", "Noise.java"), "package demo; class Noise { String text = \"player held item rendered model player held item rendered model\"; }");
  await writeFile(path.join(sourceDir, "demo", "PlayerHeldItemRenderer.java"), "package demo; class PlayerHeldItemRenderer {}");
  await writeFile(path.join(sourceDir, "demo", "ArmorLayer.java"), "package demo; class ArmorLayer {}");
  await writeFile(path.join(sourceDir, "demo", "HeldItemLayer.java"), "package demo; class HeldItemLayer {}");
  await writeFile(path.join(sourceDir, "demo", "PlayerRenderer.java"), `package demo;
class PlayerRenderer {
  PlayerRenderer() {
    addLayer(new ArmorLayer());
    addLayer(new HeldItemLayer());
  }
  void addLayer(Object layer) {}
}`);
  const catalog = new SourceCatalog(path.join(root, "data"));
  try {
    await new IndexBuilder(catalog, undefined, { enabled: false }).indexSources("fixture", sourceDir, { sourceType: "custom" });
    const search = new SearchEngine(catalog);

    const fields = await search.searchCode("fixture", "false", 10, "symbol", { kinds: ["field"] });
    assert.deepEqual(fields, []);

    const methods = await search.searchCode("fixture", "damageAndBreak", 10, "symbol", { kinds: ["method"] });
    assert.equal(methods[0].owner, "demo.DurableItem");

    const lexical = await search.searchCode("fixture", "where item durability decreases until it breaks", 5, "auto");
    assert.equal(lexical[0].name, "damageAndBreak");

    const reranked = await search.searchCode("fixture", "Where is a held item rendered on the player model?", 5, "auto");
    assert.ok(reranked.slice(0, 3).some(hit => hit.owner === "demo.PlayerHeldItemRenderer"));

    const relationship = await search.searchCode("fixture", "PlayerRenderer addLayer ArmorLayer HeldItemLayer", 5, "auto");
    assert.equal(relationship[0].kind, "constructor");
    assert.equal(relationship[0].owner, "demo.PlayerRenderer");

    const naturalRelationship = await search.searchCode("fixture", "Where does the player renderer register armor and held item layers?", 5, "auto");
    assert.ok(naturalRelationship.some(hit => hit.kind === "constructor" && hit.owner === "demo.PlayerRenderer"));

    const method = await search.getMethodSource("fixture", "demo.DurableItem", "damageAndBreak", "damageAndBreak(int amount)");
    assert.match(method.preview, /this\.durability -= amount/);

    const simpleOwnerMethod = await search.getMethodSource("fixture", "DurableItem", "damageAndBreak", "damageAndBreak(int amount)");
    assert.equal(simpleOwnerMethod.owner, "demo.DurableItem");

    await assert.rejects(
      search.getMethodSource("fixture", "MissingOwner", "damageAndBreak"),
      /Did you mean: .*demo\.DurableItem#.*damageAndBreak/
    );

    await assert.rejects(
      search.getMethodSource("fixture", "DurableItem", "damageAndBreak", "MissingParameter"),
      error => {
        assert.match(error.message, /Did you mean: demo\.DurableItem#.*damageAndBreak/);
        assert.doesNotMatch(error.message, /OtherItem/);
        return true;
      }
    );

    await assert.rejects(search.getMethodSource("fixture", "demo.Overloaded", "run"), error => {
      assert.match(error.message, /Ambiguous method/);
      assert.match(error.message, /run\(int amount\)/);
      assert.match(error.message, /run\(String reason\)/);
      return true;
    });
    await assert.rejects(search.getMethodSource("fixture", "demo.Overloaded", "run", "run("), /Ambiguous method/);
    const selected = await search.getMethodSource("fixture", "demo.Overloaded", "run", "run(String reason)");
    assert.match(selected.signature, /String reason/);

    const references = await search.findReferences("fixture", "breakItem", 10, { excludeDeclaration: true });
    assert.equal(references.length, 1);
    assert.match(references[0].preview, /this\.breakItem/);
    await search.close();
  } finally {
    catalog.close();
    await rm(root, { recursive: true, force: true });
  }
});
