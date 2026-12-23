import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

// node --test runs this file in its own process. Install the loader before importing any CLI modules.
test("CLI startup and image placeholders survive a sharp load failure", { timeout: 30_000 }, async () => {
  const brokenSharp = `
    globalThis.sharpLoadAttempts = (globalThis.sharpLoadAttempts ?? 0) + 1;
    throw new Error("Simulated sharp native module load failure");
    export default function sharp() {}
  `;
  const loader = `
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === "sharp") {
        return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(brokenSharp)}`)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `;
  register(`data:text/javascript,${encodeURIComponent(loader)}`);

  // Both interactive and --exec modes load this entry before choosing their mode.
  await import("../cli-app");
  const { prepareImagePreview, imagePlaceholder, DEFAULT_CELL_SIZE } = await import("../ui/core/image-preview");
  assert.equal(Reflect.get(globalThis, "sharpLoadAttempts"), undefined);

  // A valid 1x1 PNG without relying on sharp to generate the fixture.
  const url =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC";
  for (const graphics of [true, false]) {
    const preview = await prepareImagePreview(url, DEFAULT_CELL_SIZE, graphics);
    assert.deepEqual(preview, { columns: 0, rows: 1 });
    assert.equal(imagePlaceholder(0, preview), "[image #1]");
  }
  assert.equal(Reflect.get(globalThis, "sharpLoadAttempts"), 1);
  await assert.rejects(import("sharp"), /Simulated sharp native module load failure/);
});
