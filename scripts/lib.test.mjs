import assert from "node:assert/strict";
import { test } from "node:test";
import sourcesConfig from "../sources.json" with { type: "json" };
import {
  assetMatcher,
  buildIconCatalog,
  downloadBytes,
  manifestEntryMatches,
  snapshotManifest,
  versionedFilename,
  withIconKey,
} from "./lib.mjs";

const asset = {
  name: "payloads.json",
  url: "https://api.github.com/repos/owner/private-repo/releases/assets/123",
  browser_download_url: "https://github.com/owner/private-repo/releases/download/mirror-1/payloads.json",
};
const snapshot = { tag_name: "mirror-1", assets: [asset] };

test("snapshot manifest uses the authenticated asset API instead of the private browser URL", async (t) => {
  const manifest = [{ name: "Payload", filename: "payload_v1.elf" }];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, asset.url);
    assert.equal(options.headers.Accept, "application/octet-stream");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(options.redirect, "follow");
    return Response.json(manifest);
  });

  assert.deepEqual(await snapshotManifest(snapshot, "test-token"), manifest);
});

test("asset downloads request binary content and preserve the payload bytes", async (t) => {
  const bytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 255]);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, asset.url);
    assert.equal(options.headers.Accept, "application/octet-stream");
    assert.equal(options.headers.Authorization, "Bearer test-token");
    assert.equal(options.redirect, "follow");
    return new Response(bytes);
  });

  assert.deepEqual(await downloadBytes(asset.url, "test-token"), bytes);
});

test("public asset downloads do not require an authorization header", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    assert.equal(options.headers.Authorization, undefined);
    return new Response("payload");
  });

  assert.equal((await downloadBytes(asset.url)).toString(), "payload");
});

test("snapshot manifest reports a missing manifest asset without downloading", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected download");
  });

  await assert.rejects(
    snapshotManifest({ tag_name: "mirror-1", assets: [] }, "test-token"),
    /mirror-1: snapshot has no payloads.json asset/,
  );
  assert.equal(fetchMock.mock.callCount(), 0);
});

test("snapshot manifest rejects non-array JSON", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: "metadata" }));

  await assert.rejects(snapshotManifest(snapshot, "test-token"), /mirror-1: manifest is not an array/);
});

test("asset download failures remain fatal and include the HTTP status", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("Not Found", { status: 404 }));

  await assert.rejects(downloadBytes(asset.url, "test-token"), /download returned 404/);
  await assert.rejects(snapshotManifest(snapshot, "test-token"), /download returned 404/);
});

test("icon wrapper points at icons.json and keeps entry order", () => {
  const catalog = buildIconCatalog("My Payloads", [
    { name: "A", filename: "a_v1.elf" },
    { name: "B", filename: "b_v1.elf" },
  ]);

  assert.deepEqual(catalog, {
    name: "My Payloads",
    icons_url: "icons.json",
    payloads: [
      { name: "A", filename: "a_v1.elf" },
      { name: "B", filename: "b_v1.elf" },
    ],
  });
});

test("icon keys attach as icon_key and omit cleanly when unresolved", () => {
  const withKey = withIconKey({ name: "A", checksum: "ff" }, "abc123");
  assert.deepEqual(withKey, { name: "A", checksum: "ff", icon_key: "abc123" });

  const withoutKey = withIconKey({ name: "A", checksum: "ff" }, undefined);
  assert.deepEqual(withoutKey, { name: "A", checksum: "ff" });
  assert.equal("icon_key" in withoutKey, false);
});

test("icon keys never mutate the original entry", () => {
  const entry = { name: "A" };
  withIconKey(entry, "abc123");

  assert.deepEqual(entry, { name: "A" });
});

test("PS5 MCP filename uses the stable asset stem, not the versioned release asset", () => {
  const source = sourcesConfig.sources.find((entry) => entry.name === "PS5 MCP");
  assert.ok(source);
  assert.equal(source.asset, "ps5-mcp.elf");
  assert.equal(source.category, "Utilities");

  const matches = assetMatcher(source);
  for (const version of ["1.0.0", "1.0.1", "1.0.2", "1.0.3"]) {
    assert.equal(matches({ name: `ps5-mcp-${version}.elf` }), true);
    assert.equal(versionedFilename(source.asset, `v${version}`), `ps5-mcp_v${version}.elf`);
  }

  assert.equal(matches({ name: "ps5-mcp.elf" }), true);
  assert.equal(matches({ name: "ps5-mcp-1.0.3.txt" }), false);
  assert.equal(matches({ name: "other-ps5-mcp-1.0.3.elf" }), false);
  assert.equal(versionedFilename("ps5-mcp-1.0.3.elf", "v1.0.3"), "ps5-mcp-1.0.3_v1.0.3.elf");
});

const upstreamSource = {
  repo: "owner/payload",
  description: "A payload",
  category: "Utilities",
};
const upstreamAssetUrl = "https://github.com/owner/payload/releases/download/v1.2/payload.elf";
const resolvedUpstream = {
  version: "v1.2",
  upstreamDigest: "ab".repeat(32),
  source: upstreamSource,
  lastUpdate: "2026-12-16",
  sourceDirect: upstreamAssetUrl,
};
const mirroredEntry = {
  name: "Payload",
  filename: "payload_v1.2.elf",
  url: "https://github.com/lucasliet/ps5-custom-payloads/releases/download/mirror-20261216031700/payload_v1.2.elf",
  source: "https://github.com/owner/payload/releases",
  source_direct: upstreamAssetUrl,
  description: "A payload",
  last_update: "2026-12-16",
  version: "v1.2",
  category: "Utilities",
  checksum: "ab".repeat(32),
};

test("manifest comparison rejects source_direct pointing at the mirror instead of upstream", () => {
  const staleEntry = {
    ...mirroredEntry,
    source_direct:
      "https://github.com/lucasliet/ps5-custom-payloads/releases/download/mirror-20261216031700/payload_v1.2.elf",
  };

  assert.equal(manifestEntryMatches(staleEntry, resolvedUpstream), false);
});

test("manifest comparison accepts matching upstream source_direct across snapshot tags", () => {
  const nextSnapshotEntry = {
    ...mirroredEntry,
    url: "https://github.com/lucasliet/ps5-custom-payloads/releases/download/mirror-20261217031700/payload_v1.2.elf",
  };

  assert.equal(manifestEntryMatches(nextSnapshotEntry, resolvedUpstream), true);
});

test("manifest comparison detects upstream tag moves even without a digest change", () => {
  const movedTag = {
    ...resolvedUpstream,
    sourceDirect: "https://github.com/owner/payload/releases/download/release-1.2/payload.elf",
  };

  assert.equal(manifestEntryMatches(mirroredEntry, movedTag), false);
});
