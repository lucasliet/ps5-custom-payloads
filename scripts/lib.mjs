/* Shared catalog logic for the mirror architecture.

`sources.json` tracks upstream repositories. A snapshot release in this
repository (`mirror-<UTC timestamp>` tag) holds one ELF per payload plus a
`payloads.json` manifest asset. The catalog served to Payload Manager points
`url` at the mirrored asset and keeps `source_direct` on the upstream asset
URL (so Payload Manager fetches the original release notes); every other
field keeps the upstream metadata (name, version, description, category,
last_update).

Kept dependency-free (global fetch only) so `mirror.mjs`, `generate.mjs`
and tests can all import it.
*/

import { createHash } from "node:crypto";

export const MIRROR_OWNER = "lucasliet";
export const MIRROR_REPO = "ps5-custom-payloads";
export const MIRROR_PREFIX = "mirror-";
export const MANIFEST_ASSET = "payloads.json";
export const GITHUB_API = "https://api.github.com";
export const UPLOAD_API = "https://uploads.github.com";
export const RELEASES_PER_PAGE = 30;
export const SNAPSHOTS_TO_KEEP = 5;

export function headers(token) {
  const h = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ps5-custom-payloads-mirror",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

export function assetTimestamp(release, asset) {
  return asset.updated_at || release.published_at || release.created_at;
}

export function normalizeVersion(release, asset) {
  const tag = release.tag_name || "unknown";
  if (/\d/.test(tag)) return tag;
  const timestamp = assetTimestamp(release, asset);
  if (!timestamp) return tag;
  return `${tag}-${timestamp.replace(/[-:TZ.]/g, "").slice(0, 14)}`;
}

export function checksumFromDigest(digest) {
  const match = /^sha256:([a-f0-9]{64})$/i.exec(digest || "");
  return match?.[1]?.toLowerCase();
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function lastUpdateDate(release, asset) {
  const timestamp = assetTimestamp(release, asset);
  return timestamp ? timestamp.slice(0, 10) : undefined;
}

export function versionedFilename(assetName, version) {
  const dot = assetName.lastIndexOf(".");
  const stem = dot > 0 ? assetName.slice(0, dot) : assetName;
  const extension = dot > 0 ? assetName.slice(dot) : "";
  const firstDigit = version.search(/\d/);
  const suffix =
    firstDigit < 0 ? version : `v${firstDigit === 0 ? version : version.slice(firstDigit)}`;
  return `${stem}_${suffix}${extension}`;
}

export function assetMatcher(source) {
  if (source.asset_pattern) {
    const pattern = new RegExp(source.asset_pattern);
    return (asset) => pattern.test(asset.name);
  }
  return (asset) => asset.name === source.asset;
}

export function findReleaseAsset(releases, matchesAsset) {
  for (const release of releases) {
    if (release.draft) continue;
    const asset = release.assets?.find(matchesAsset);
    if (asset) return { release, asset };
  }
  return null;
}

export async function fetchJson(url, token, options = {}) {
  const response = await fetch(url, { ...options, headers: headers(token) });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`${url}: GitHub API returned ${response.status}${detail ? ` (${detail.slice(0, 200)})` : ""}`);
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

export async function resolveUpstream(source, token) {
  const releases = await fetchJson(
    `${GITHUB_API}/repos/${source.repo}/releases?per_page=${RELEASES_PER_PAGE}`,
    token,
  );
  const match = findReleaseAsset(releases, assetMatcher(source));
  if (!match) throw new Error(`${source.repo}: no non-draft release contains ${source.asset}`);
  const { release, asset } = match;
  return { release, asset, version: normalizeVersion(release, asset) };
}

export async function downloadBytes(url, token) {
  // The asset API requires octet-stream to return bytes instead of metadata;
  // browser download URLs cannot authenticate access to private releases.
  const response = await fetch(url, {
    headers: { ...headers(token), Accept: "application/octet-stream" },
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`${url}: download returned ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Newest non-draft `mirror-*` release, or null when no snapshot exists yet. */
export async function latestSnapshot(token) {
  const releases = await fetchJson(
    `${GITHUB_API}/repos/${MIRROR_OWNER}/${MIRROR_REPO}/releases?per_page=${RELEASES_PER_PAGE}`,
    token,
  );
  return (
    releases.find((r) => !r.draft && (r.tag_name || "").startsWith(MIRROR_PREFIX)) ?? null
  );
}

/** The manifest (catalog array) attached to a snapshot release. */
export async function snapshotManifest(snapshotRelease, token) {
  const manifestAsset = snapshotRelease.assets?.find((a) => a.name === MANIFEST_ASSET);
  if (!manifestAsset) {
    throw new Error(`${snapshotRelease.tag_name}: snapshot has no ${MANIFEST_ASSET} asset`);
  }
  const bytes = await downloadBytes(manifestAsset.url, token);
  const manifest = JSON.parse(bytes.toString("utf8"));
  if (!Array.isArray(manifest)) throw new Error(`${snapshotRelease.tag_name}: manifest is not an array`);
  return manifest;
}

/**
 * Compare a freshly resolved upstream entry against a manifest entry.
 * `url` is intentionally ignored: it carries the snapshot tag, which changes
 * on every snapshot even when the payload is identical. `source_direct` must
 * keep the upstream asset URL so Payload Manager resolves the upstream
 * release notes rather than the mirror snapshot's. `upstreamDigest` is
 * GitHub's digest of the upstream bytes; when the upstream provides none,
 * version + date + metadata decide.
 *
 * @param {Record<string, unknown>} entry - Entry from the previous snapshot manifest.
 * @param {{ version: string, upstreamDigest?: string, source: Record<string, unknown>, lastUpdate?: string, sourceDirect?: string }} resolved - Freshly resolved upstream metadata.
 * @returns {boolean} Whether the previous manifest entry is already up to date.
 */
export function manifestEntryMatches(
  entry,
  { version, upstreamDigest, source, lastUpdate, sourceDirect },
) {
  return (
    entry.version === version &&
    (!upstreamDigest || entry.checksum === upstreamDigest) &&
    entry.source === `https://github.com/${source.repo}/releases` &&
    (sourceDirect === undefined || entry.source_direct === sourceDirect) &&
    entry.last_update === lastUpdate &&
    entry.description === source.description &&
    entry.category === source.category
  );
}

/** Oldest-first list of snapshot releases beyond the retention window. */
export function snapshotsToPrune(allReleases, keep = SNAPSHOTS_TO_KEEP) {
  const snapshots = allReleases.filter(
    (r) => !r.draft && (r.tag_name || "").startsWith(MIRROR_PREFIX),
  );
  if (snapshots.length <= keep) return [];
  const byNewest = [...snapshots].sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
  return byNewest.slice(keep).sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
}

export function snapshotTag(now = new Date()) {
  return `${MIRROR_PREFIX}${now.toISOString().replace(/\D/g, "").slice(0, 14)}`;
}

/** Entry copy with the icon catalog key attached when one was resolved. */
export function withIconKey(entry, iconKey) {
  return iconKey ? { ...entry, icon_key: iconKey } : { ...entry };
}

/** The object-wrapper catalog pldmgr v0.6+ parses for `icons_url`. */
export function buildIconCatalog(name, payloads) {
  return { name, icons_url: "icons.json", payloads };
}
