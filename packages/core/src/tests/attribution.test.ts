import assert from "node:assert/strict";
import test from "node:test";
import corePackage from "../../package.json" with { type: "json" };
import { APP_IDENTITY, attributionHeaders, userAgent, withAttributionHeaders } from "../common/attribution";

test("application attribution is sourced from the core package version", () => {
  assert.deepEqual(APP_IDENTITY, {
    product: "deepcode-cli",
    version: corePackage.version,
    url: "https://github.com/lessweb/deepcode-cli",
  });
  assert.equal(userAgent(), `deepcode-cli/${corePackage.version} (+https://github.com/lessweb/deepcode-cli)`);
  assert.deepEqual(attributionHeaders(), { "user-agent": userAgent() });
});

test("attribution always replaces a caller supplied User-Agent", () => {
  const headers = withAttributionHeaders({
    Authorization: "Bearer test",
    "User-Agent": "OpenAI/JS test",
  });
  assert.equal(headers["user-agent"], userAgent());
  assert.equal(headers.authorization, "Bearer test");
});
