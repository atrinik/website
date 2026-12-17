import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";

export const limits = Object.freeze({
  totalBytes: 900_000,
  htmlBytes: 140_000,
  cssBytes: 40_000,
  imageBytes: 700_000,
  javascriptBytes: 20_000,
  // The build's current file count, itemized in docs/ARCHITECTURE.md, with no
  // headroom: a change that adds or removes a generated file updates it.
  requests: 19,
});

const rasterImageExtensions = new Set([
  ".webp",
  ".avif",
  ".png",
  ".jpg",
  ".jpeg",
]);
const sha256Pattern = /^[0-9a-f]{64}$/u;
const revisionPattern = /^[0-9a-f]{40}$/u;
const mediaPathPattern = /^\/media\/[a-z0-9][a-z0-9-]*\.([0-9a-f]{8})\.webp$/u;
const mediaLicenses = new Set([
  "MIT",
  "CC0-1.0",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "GPL-2.0-only",
  "GPL-2.0-or-later",
]);
const establishedRedirects = new Map([
  ["/page/installing_atrinik_client*", "/play/"],
  ["/page/how_to_play*", "/play/"],
  ["/page/starter_guide*", "/downloads/"],
  ["/page/player_guide*", "/downloads/"],
  ["/page/servers_list*", "/downloads/"],
  ["/page/development_join*", "/about/"],
  ["/page/development*", "/about/"],
  ["/page/team*", "/about/"],
]);

function isSafeRelativePath(path) {
  if (
    typeof path !== "string" ||
    path.length === 0 ||
    path.startsWith("/") ||
    path.includes("\\")
  )
    return false;
  return path
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export const latestClassicReleaseUrl =
  "https://github.com/atrinik/classic/releases/latest";
export const moduleScriptPattern =
  /^type="module" src="(\/assets\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.js)"$/u;
const allowedApiPaths = new Set(["/api/downloads/classic", "/api/status"]);
const forbiddenScriptSinks =
  /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval|Function|setTimeout\(\s*["'`]|localStorage|sessionStorage|indexedDB|cookie|sendBeacon|XMLHttpRequest|WebSocket|EventSource|postMessage|importScripts|serviceWorker)\b|import\s*\(/u;

export const expectedRoutes = Object.freeze({
  version: 1,
  include: ["/api/*"],
  exclude: [],
});

export const functionRoutes = Object.freeze([
  "functions/api/downloads/classic.js",
  "functions/api/github/release.js",
  "functions/api/status.js",
]);

export function validateRoutes(source) {
  let routes;
  try {
    routes = JSON.parse(source);
  } catch {
    throw new Error("Pages routes are not valid JSON");
  }
  if (JSON.stringify(routes) !== JSON.stringify(expectedRoutes))
    throw new Error("Pages Functions must be limited to /api/*");
}

export async function validateFunctionsTree(root) {
  const directory = resolve(root, "functions");
  const files = (await filesBelow(directory)).map(
    (path) => `functions/${relative(directory, path).replaceAll(sep, "/")}`,
  );
  if (files.join("\n") !== [...functionRoutes].sort().join("\n"))
    throw new Error(
      `Pages Functions differ from the reviewed /api routes: ${files.join(", ")}`,
    );
}

export function validateClientScript(source, name = "script") {
  if (typeof source !== "string" || forbiddenScriptSinks.test(source))
    throw new Error(`client script uses a forbidden capability: ${name}`);
  for (const match of source.matchAll(/[a-z][a-z0-9+.-]*:\/\/[^\s"'`)]*/giu))
    if (!match[0].startsWith("https://github.com/atrinik/classic/releases"))
      throw new Error(`client script names an unreviewed origin: ${name}`);
  for (const match of source.matchAll(/\/api\/[A-Za-z0-9/_-]*/gu))
    if (!allowedApiPaths.has(match[0]))
      throw new Error(`client script calls an unreviewed API: ${name}`);
}

export function validateDownloadsPresentation(html) {
  const scripts = parsePageScripts(html);
  if (
    !html.includes(`href="${latestClassicReleaseUrl}"`) ||
    !html.includes("Download from GitHub") ||
    !html.includes("windows-x86_64.zip") ||
    !html.includes("linux-x86_64.AppImage") ||
    !html.includes("glibc 2.39") ||
    !/<div data-classic-release><\/div>/u.test(html) ||
    !/<p class="server-status" data-server-status aria-live="polite"><\/p>/u.test(
      html,
    ) ||
    scripts.modules.length !== 1 ||
    html.includes("/releases/download/") ||
    html.includes("/releases/tag/")
  )
    throw new Error("downloads page lacks its static Classic fallback");
}

export function validateMedia(record) {
  const required = [
    "id",
    "publicPath",
    "sourceRepository",
    "sourcePath",
    "sourceRevision",
    "sourceSha256",
    "publishedSha256",
    "width",
    "height",
    "author",
    "license",
    "transformations",
    "alt",
    "notice",
  ];
  if (Object.keys(record).sort().join("\n") !== required.sort().join("\n"))
    throw new Error("media fields differ from the closed contract");
  const mediaPath = mediaPathPattern.exec(record.publicPath);
  if (!/^[a-z][a-z0-9-]*$/u.test(record.id) || !mediaPath)
    throw new Error("invalid media identity/path");
  if (
    !isSafeRelativePath(record.sourcePath) ||
    record.sourceRepository !== "atrinik/website"
  )
    throw new Error("unsafe media source");
  if (
    !revisionPattern.test(record.sourceRevision) ||
    !sha256Pattern.test(record.sourceSha256) ||
    !sha256Pattern.test(record.publishedSha256)
  )
    throw new Error("invalid media digest");
  if (!record.publishedSha256.startsWith(mediaPath[1]))
    throw new Error("media path does not match its published digest");
  if (
    !Number.isSafeInteger(record.width) ||
    record.width < 1 ||
    record.width > 16_384 ||
    !Number.isSafeInteger(record.height) ||
    record.height < 1 ||
    record.height > 16_384
  )
    throw new Error("invalid media dimensions");
  const stringBounds = {
    sourcePath: 500,
    author: 200,
    alt: 500,
    notice: 500,
  };
  for (const [field, maximum] of Object.entries(stringBounds))
    if (
      typeof record[field] !== "string" ||
      record[field].trim() !== record[field] ||
      record[field].length === 0 ||
      record[field].length > maximum
    )
      throw new Error(`invalid media ${field}`);
  if (!mediaLicenses.has(record.license))
    throw new Error("unsupported media license");
  if (
    !Array.isArray(record.transformations) ||
    record.transformations.length < 1 ||
    record.transformations.length > 20 ||
    record.transformations.some(
      (item) =>
        typeof item !== "string" ||
        item.trim() !== item ||
        item.length === 0 ||
        item.length > 300,
    )
  )
    throw new Error("invalid media transformations");
}

export function validateIcon(record) {
  const required = [
    "id",
    "publicPath",
    "sourceRepository",
    "sourcePath",
    "sourceRevision",
    "sourceSha256",
    "publishedSha256",
    "width",
    "height",
    "author",
    "license",
    "transformations",
    "purpose",
    "notice",
  ];
  if (Object.keys(record).sort().join("\n") !== required.sort().join("\n"))
    throw new Error("icon fields differ from the closed contract");
  if (
    !/^[a-z][a-z0-9-]*$/u.test(record.id) ||
    !new Set(["/favicon.svg", "/mask-icon.svg"]).has(record.publicPath) ||
    record.sourcePath !== `public${record.publicPath}` ||
    record.sourceRepository !== "atrinik/website"
  )
    throw new Error("invalid icon identity/path");
  if (
    !revisionPattern.test(record.sourceRevision) ||
    !sha256Pattern.test(record.sourceSha256) ||
    !sha256Pattern.test(record.publishedSha256) ||
    record.sourceSha256 !== record.publishedSha256
  )
    throw new Error("invalid icon digest");
  if (record.width !== 64 || record.height !== 64)
    throw new Error("invalid icon dimensions");
  const stringBounds = { author: 200, purpose: 300, notice: 500 };
  for (const [field, maximum] of Object.entries(stringBounds))
    if (
      typeof record[field] !== "string" ||
      record[field].trim() !== record[field] ||
      record[field].length === 0 ||
      record[field].length > maximum
    )
      throw new Error(`invalid icon ${field}`);
  if (
    record.license !== "MIT" ||
    !Array.isArray(record.transformations) ||
    record.transformations.length < 1 ||
    record.transformations.length > 10 ||
    record.transformations.some(
      (item) =>
        typeof item !== "string" ||
        item.trim() !== item ||
        item.length === 0 ||
        item.length > 300,
    )
  )
    throw new Error("invalid icon license or transformations");
}

export function validateIconCatalog(entries) {
  if (!Array.isArray(entries) || entries.length !== 2)
    throw new Error("invalid icon catalog envelope");
  entries.forEach(validateIcon);
  const ids = new Set(entries.map(({ id }) => id));
  const paths = new Set(entries.map(({ publicPath }) => publicPath));
  if (
    ids.size !== entries.length ||
    paths.size !== entries.length ||
    [...paths].sort().join("\n") !==
      ["/favicon.svg", "/mask-icon.svg"].sort().join("\n")
  )
    throw new Error(
      "icon catalog identities and paths must be unique and complete",
    );
}

export function validateSvgIconSource(source, id = "icon") {
  if (
    typeof source !== "string" ||
    !source.startsWith("<svg ") ||
    !source.includes('viewBox="0 0 64 64"') ||
    /<script|<style|(?:\s|\/|["'])on[a-z][a-z0-9_-]*\s*=|(?:\s|\/)style\s*=|(?:href|src)\s*=|@import|url\s*\(/iu.test(
      source,
    )
  )
    throw new Error(`unsafe icon source: ${id}`);
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

export async function filesBelow(root) {
  const absoluteRoot = resolve(root);
  const pending = [absoluteRoot];
  const files = [];
  while (pending.length > 0) {
    const directory = pending.pop();
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const resolved = resolve(path);
      if (!resolved.startsWith(`${absoluteRoot}${sep}`))
        throw new Error("path escaped validation root");
      if (entry.isSymbolicLink())
        throw new Error(
          `generated output contains symlink: ${relative(absoluteRoot, path)}`,
        );
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.push(path);
      else
        throw new Error(
          `generated output contains special file: ${relative(absoluteRoot, path)}`,
        );
    }
  }
  return files.sort();
}

export async function digest(path) {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

export function gitBlobObjectId(content) {
  return createHash("sha1")
    .update(`blob ${content.byteLength}\0`)
    .update(content)
    .digest("hex");
}

export async function validateLocalMediaSource(root, record) {
  if (
    !isSafeRelativePath(record.sourcePath) ||
    record.sourceRepository !== "atrinik/website"
  )
    throw new Error(`unsafe media source: ${record.id}`);
  const absoluteRoot = await realpath(resolve(root));
  let path = absoluteRoot;
  const segments = record.sourcePath.split("/");
  for (const [index, segment] of segments.entries()) {
    const candidate = join(path, segment);
    const information = await lstat(candidate);
    if (information.isSymbolicLink())
      throw new Error(`media source contains a symbolic link: ${record.id}`);
    path = await realpath(candidate);
    if (!path.startsWith(`${absoluteRoot}${sep}`))
      throw new Error(`media source escaped repository: ${record.id}`);
    if (index < segments.length - 1 && !information.isDirectory())
      throw new Error(`media source parent is not a directory: ${record.id}`);
    if (index === segments.length - 1 && !information.isFile())
      throw new Error(`media source is not a regular file: ${record.id}`);
  }
  const content = await readFile(path);
  if (
    createHash("sha256").update(content).digest("hex") !== record.sourceSha256
  )
    throw new Error(`media source digest mismatch: ${record.id}`);
  if (gitBlobObjectId(content) !== record.sourceRevision)
    throw new Error(`media source object mismatch: ${record.id}`);
}

export function readWebpDimensions(content) {
  if (
    !Buffer.isBuffer(content) ||
    content.length < 20 ||
    content.toString("ascii", 0, 4) !== "RIFF" ||
    content.toString("ascii", 8, 12) !== "WEBP" ||
    content.readUInt32LE(4) + 8 > content.length
  )
    throw new Error("invalid WebP container");

  const containerEnd = content.readUInt32LE(4) + 8;
  let offset = 12;
  while (offset + 8 <= containerEnd) {
    const chunk = content.toString("ascii", offset, offset + 4);
    const chunkSize = content.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;
    const chunkEnd = dataOffset + chunkSize;
    if (chunkEnd > containerEnd) throw new Error("invalid WebP chunk bounds");

    if (chunk === "VP8X") {
      if (chunkSize < 10) throw new Error("invalid VP8X dimensions");
      return {
        width: content.readUIntLE(dataOffset + 4, 3) + 1,
        height: content.readUIntLE(dataOffset + 7, 3) + 1,
      };
    }
    if (chunk === "VP8L") {
      if (chunkSize < 5 || content[dataOffset] !== 0x2f)
        throw new Error("invalid VP8L dimensions");
      const packed = content.readUInt32LE(dataOffset + 1);
      return {
        width: (packed & 0x3fff) + 1,
        height: ((packed >>> 14) & 0x3fff) + 1,
      };
    }
    if (chunk === "VP8 ") {
      if (
        chunkSize < 10 ||
        content[dataOffset + 3] !== 0x9d ||
        content[dataOffset + 4] !== 0x01 ||
        content[dataOffset + 5] !== 0x2a
      )
        throw new Error("invalid VP8 dimensions");
      const width = content.readUInt16LE(dataOffset + 6) & 0x3fff;
      const height = content.readUInt16LE(dataOffset + 8) & 0x3fff;
      if (width === 0 || height === 0)
        throw new Error("invalid VP8 dimensions");
      return { width, height };
    }
    offset = chunkEnd + (chunkSize % 2);
  }
  throw new Error("WebP dimensions are unavailable");
}

export function validatePresentationCss(css) {
  const imageRule = css.match(/(?:^|\})\s*img\s*\{([^}]*)\}/u);
  if (
    !imageRule ||
    !/(?:^|;)\s*height\s*:\s*auto\s*(?:;|$)/u.test(imageRule[1])
  )
    throw new Error("responsive image baseline must set img height: auto");
  if (/object-fit\s*:\s*cover/iu.test(css))
    throw new Error("artwork cropping effect is forbidden");
  if (/backdrop-filter\s*:/iu.test(css) || /filter\s*:\s*blur\s*\(/iu.test(css))
    throw new Error("costly scrolling paint effect is forbidden");
  if (/body::?before[^\{]*\{[^}]*position\s*:\s*fixed/isu.test(css))
    throw new Error("fixed viewport decoration is forbidden");
}

export function validateRedirects(source) {
  const redirects = new Map();
  for (const rawLine of source.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const fields = line.split(/\s+/u);
    if (
      fields.length !== 3 ||
      !fields[0].startsWith("/page/") ||
      !fields[0].endsWith("*") ||
      !new Set(["/about/", "/downloads/", "/play/"]).has(fields[1]) ||
      fields[2] !== "301" ||
      redirects.has(fields[0])
    )
      throw new Error(`invalid established redirect: ${line}`);
    redirects.set(fields[0], fields[1]);
  }
  if (
    redirects.size !== establishedRedirects.size ||
    [...establishedRedirects].some(([from, to]) => redirects.get(from) !== to)
  )
    throw new Error("established redirect set is incomplete or changed");
}

function decodeHtmlAttribute(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function metadataContent(html, attribute, key) {
  const pattern = new RegExp(
    `<meta ${attribute}="${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}" content="([^"]+)"\\s*/?>`,
    "gu",
  );
  const values = [...html.matchAll(pattern)].map((match) =>
    decodeHtmlAttribute(match[1]),
  );
  if (values.length !== 1)
    throw new Error(`metadata must contain exactly one ${key}`);
  return values[0];
}

export function parsePageScripts(html) {
  const lower = html.toLowerCase();
  const scripts = [];
  let cursor = 0;
  while (cursor < html.length) {
    let opening = lower.indexOf("<script", cursor);
    const strayClosing = lower.indexOf("</script", cursor);
    while (
      opening !== -1 &&
      !/[\s/>]/u.test(lower[opening + "<script".length] ?? "")
    )
      opening = lower.indexOf("<script", opening + "<script".length);
    if (strayClosing !== -1 && (opening === -1 || strayClosing < opening))
      throw new Error("malformed or unclosed script block");
    if (opening === -1) break;
    const openingEnd = lower.indexOf(">", opening + "<script".length);
    if (openingEnd === -1)
      throw new Error("malformed or unclosed script block");
    const closing = lower.indexOf("</script", openingEnd + 1);
    if (closing === -1) throw new Error("malformed or unclosed script block");
    const nested = lower.indexOf("<script", openingEnd + 1);
    if (nested !== -1 && nested < closing)
      throw new Error("nested script block forbidden");
    const closingNameEnd = closing + "</script".length;
    const closingEnd = lower.indexOf(">", closingNameEnd);
    if (
      closingEnd === -1 ||
      lower.slice(closingNameEnd, closingEnd).trim() !== ""
    )
      throw new Error("malformed or unclosed script block");
    scripts.push({
      rawAttributes: html.slice(opening + "<script".length, openingEnd),
      body: html.slice(openingEnd + 1, closing),
    });
    cursor = closingEnd + 1;
  }
  const jsonLd = [];
  const modules = [];
  for (const { rawAttributes, body } of scripts) {
    const moduleMatch = moduleScriptPattern.exec(rawAttributes.trim());
    if (moduleMatch) {
      if (body !== "") throw new Error("module script must not be inline");
      modules.push(moduleMatch[1]);
      continue;
    }
    if (rawAttributes.trim() !== 'type="application/ld+json"')
      throw new Error("executable or attributed script block forbidden");
    if (/[<>&\u2028\u2029]/u.test(body))
      throw new Error("JSON-LD is not safely serialized");
    try {
      jsonLd.push(JSON.parse(body));
    } catch {
      throw new Error("JSON-LD is not valid JSON");
    }
  }
  if (new Set(modules).size !== modules.length)
    throw new Error("module script is repeated");
  return { jsonLd, modules };
}

export function parseInertJsonLd(html) {
  return parsePageScripts(html).jsonLd;
}

export function validatePageMetadata(
  html,
  { canonicalUrl = null, websiteIdentity = false, allowedMedia = null } = {},
) {
  const titleMatches = [...html.matchAll(/<title>([^<]+)<\/title>/gu)];
  if (titleMatches.length !== 1)
    throw new Error("metadata must contain exactly one title");
  const title = decodeHtmlAttribute(titleMatches[0][1]);
  const description = metadataContent(html, "name", "description");
  const robots = metadataContent(html, "name", "robots");
  const jsonLd = parseInertJsonLd(html);
  const canonicalMatches = [
    ...html.matchAll(/<link rel="canonical" href="([^"]+)"\s*\/?>/gu),
  ];

  if (canonicalUrl === null) {
    if (
      robots !== "noindex, nofollow" ||
      canonicalMatches.length !== 0 ||
      /<meta (?:property="og:|name="twitter:)/u.test(html) ||
      jsonLd.length !== 0
    )
      throw new Error(
        "noindex page acquired canonical, preview, or structured identity",
      );
    return { title, description, canonicalUrl: null };
  }

  if (robots !== "index, follow")
    throw new Error("indexable page has the wrong robots policy");
  if (
    canonicalMatches.length !== 1 ||
    decodeHtmlAttribute(canonicalMatches[0][1]) !== canonicalUrl
  )
    throw new Error("page canonical differs from its route contract");
  const ogType = metadataContent(html, "property", "og:type");
  const ogTitle = metadataContent(html, "property", "og:title");
  const ogDescription = metadataContent(html, "property", "og:description");
  const ogUrl = metadataContent(html, "property", "og:url");
  const ogImage = metadataContent(html, "property", "og:image");
  const ogImageAlt = metadataContent(html, "property", "og:image:alt");
  const ogWidth = metadataContent(html, "property", "og:image:width");
  const ogHeight = metadataContent(html, "property", "og:image:height");
  const twitterCard = metadataContent(html, "name", "twitter:card");
  const twitterTitle = metadataContent(html, "name", "twitter:title");
  const twitterDescription = metadataContent(
    html,
    "name",
    "twitter:description",
  );
  const twitterImage = metadataContent(html, "name", "twitter:image");
  const twitterImageAlt = metadataContent(html, "name", "twitter:image:alt");
  const imageUrl = new URL(ogImage);
  const expectedImage = allowedMedia?.get(imageUrl.pathname);
  const expectedImageAlt = expectedImage ? expectedImage.alt : null;
  if (
    ogType !== "website" ||
    ogTitle !== title ||
    ogDescription !== description ||
    ogUrl !== canonicalUrl ||
    imageUrl.origin !== "https://atrinik.org" ||
    imageUrl.search !== "" ||
    imageUrl.hash !== "" ||
    !imageUrl.pathname.startsWith("/media/") ||
    !/^[1-9][0-9]*$/u.test(ogWidth) ||
    !/^[1-9][0-9]*$/u.test(ogHeight) ||
    ogImageAlt.length < 20 ||
    twitterCard !== "summary_large_image" ||
    twitterTitle !== title ||
    twitterDescription !== description ||
    twitterImage !== ogImage ||
    twitterImageAlt !== ogImageAlt ||
    (allowedMedia !== null &&
      (!expectedImage ||
        Number(ogWidth) !== expectedImage.width ||
        Number(ogHeight) !== expectedImage.height ||
        ogImageAlt !== expectedImageAlt))
  )
    throw new Error("Open Graph and Twitter metadata are inconsistent");

  if (websiteIdentity) {
    if (jsonLd.length !== 1)
      throw new Error("homepage must contain one WebSite identity");
    const identity = jsonLd[0];
    if (
      identity === null ||
      typeof identity !== "object" ||
      Array.isArray(identity) ||
      identity["@context"] !== "https://schema.org" ||
      identity["@type"] !== "WebSite" ||
      identity["@id"] !== "https://atrinik.org/#website" ||
      identity.url !== "https://atrinik.org/" ||
      identity.name !== "Atrinik" ||
      identity.description !== description ||
      JSON.stringify(identity.sameAs) !==
        JSON.stringify([
          "https://github.com/atrinik",
          "https://github.com/atrinik/website",
        ])
    )
      throw new Error(
        "homepage WebSite identity differs from its verified contract",
      );
  } else if (jsonLd.length !== 0)
    throw new Error("route emitted unowned structured identity");

  return { title, description, canonicalUrl };
}

function normalizedText(fragment) {
  return decodeHtmlAttribute(fragment.replaceAll(/<[^>]+>/gu, " "))
    .replaceAll(/\s+/gu, " ")
    .trim();
}

export function validateHomepagePhraseSet(homepage) {
  const fields = [
    "description",
    "eyebrow",
    "heading",
    "introduction",
    "primaryAction",
    "title",
  ];
  if (
    homepage === null ||
    typeof homepage !== "object" ||
    Object.keys(homepage).sort().join("\n") !== fields.join("\n") ||
    fields.some(
      (field) =>
        typeof homepage[field] !== "string" ||
        homepage[field].trim() !== homepage[field] ||
        homepage[field].length < 10 ||
        homepage[field].length > 300,
    ) ||
    homepage.title.length > 70 ||
    homepage.description.length > 160
  )
    throw new Error("invalid homepage phrase set");
}

export function validateHomepagePresentation(html, homepage, siteTitle) {
  validateHomepagePhraseSet(homepage);
  if (typeof html !== "string" || typeof siteTitle !== "string")
    throw new Error("invalid homepage presentation input");

  const elementText = (pattern, label) => {
    const match = pattern.exec(html);
    if (!match) throw new Error(`homepage omits ${label}`);
    return normalizedText(match[1]);
  };
  const expectedTitle = `${homepage.title} · ${siteTitle}`;
  const titles = [
    elementText(/<title>([^<]*)<\/title>/u, "title"),
    elementText(
      /<meta property="og:title" content="([^"]*)"\s*\/?>/u,
      "Open Graph title",
    ),
    elementText(
      /<meta name="twitter:title" content="([^"]*)"\s*\/?>/u,
      "Twitter title",
    ),
  ];
  if (titles.some((title) => title !== expectedTitle))
    throw new Error("homepage title metadata drifts from phrase set");

  const descriptions = [
    elementText(
      /<meta name="description" content="([^"]*)"\s*\/?>/u,
      "search description",
    ),
    elementText(
      /<meta property="og:description" content="([^"]*)"\s*\/?>/u,
      "Open Graph description",
    ),
    elementText(
      /<meta name="twitter:description" content="([^"]*)"\s*\/?>/u,
      "Twitter description",
    ),
  ];
  if (descriptions.some((description) => description !== homepage.description))
    throw new Error("homepage description metadata drifts from phrase set");

  if (
    elementText(/<h1 id="hero-title">([\s\S]*?)<\/h1>/u, "hero H1") !==
      homepage.heading ||
    elementText(/<p class="eyebrow">([\s\S]*?)<\/p>/u, "hero eyebrow") !==
      homepage.eyebrow ||
    elementText(
      /<p class="hero-lede">([\s\S]*?)<\/p>/u,
      "hero introduction",
    ) !== homepage.introduction
  )
    throw new Error("homepage visible proposition drifts from phrase set");

  const primaryAction = elementText(
    /<a class="button button--primary" href="\/downloads\/">([\s\S]*?)<\/a>/u,
    "canonical primary action",
  );
  if (primaryAction !== `${homepage.primaryAction} →`)
    throw new Error("homepage primary action drifts from phrase set");
}

export async function validateDist(
  root,
  { allowedMedia = new Map(), allowedReleaseUrls = new Set() } = {},
) {
  const referencedScripts = new Set();
  const scriptFiles = [];
  const files = await filesBelow(root);
  if (files.length === 0 || files.length > limits.requests)
    throw new Error(`static request budget exceeded: ${files.length}`);
  const totals = { total: 0, html: 0, css: 0, images: 0, javascript: 0 };
  const publicPaths = new Set(
    files.map((path) => `/${relative(root, path).replaceAll(sep, "/")}`),
  );
  const styles = [];
  const rasterFiles = [];
  let containsImages = false;
  for (const path of files) {
    const size = (await stat(path)).size;
    const extension = extname(path).toLowerCase();
    totals.total += size;
    if (extension === ".html") {
      totals.html += size;
      const html = await readFile(path, "utf8");
      const relativePath = relative(root, path).replaceAll(sep, "/");
      const is404 = relativePath === "404.html";
      for (const pattern of [
        /<html lang="en">/u,
        /<main[ >]/u,
        /href="#content"/u,
        /aria-label="Primary navigation"/u,
        /<title>[^<]+<\/title>/u,
        /<meta name="description" content="[^"]+"\s*\/?>/u,
      ])
        if (!pattern.test(html))
          throw new Error(`accessibility shell missing in ${path}`);
      if (
        !is404 &&
        [
          /<link rel="canonical" href="https:\/\/atrinik\.org\/[^"]*"\s*\/?>/u,
          /<meta property="og:title" content="[^"]+"\s*\/?>/u,
          /<meta property="og:description" content="[^"]+"\s*\/?>/u,
          /<meta property="og:image" content="https:\/\/atrinik\.org\/media\/[^"]+"\s*\/?>/u,
          /<meta name="twitter:card" content="summary_large_image"\s*\/?>/u,
        ].some((pattern) => !pattern.test(html))
      )
        throw new Error(`social metadata shell missing in ${path}`);
      if ([...html.matchAll(/<h1[ >]/gu)].length !== 1)
        throw new Error(`page must have exactly one h1 in ${path}`);
      if (
        is404 &&
        !/<meta name="robots" content="noindex, nofollow"\s*\/?>/u.test(html)
      )
        throw new Error("404 page must be excluded from indexing");
      for (const source of parsePageScripts(html).modules)
        referencedScripts.add(source);
      if (/(?:\s|\/|["'])on[a-z][a-z0-9_-]*\s*=/iu.test(html))
        throw new Error(`client script/event handler forbidden in ${path}`);
      for (const match of html.matchAll(/<img\b[^>]*>/giu)) {
        containsImages = true;
        const source = /\ssrc="([^"]+)"/iu.exec(match[0]);
        const alt = /\salt="([^"]+)"/iu.exec(match[0]);
        const width = /\swidth="([1-9][0-9]*)"/iu.exec(match[0]);
        const height = /\sheight="([1-9][0-9]*)"/iu.exec(match[0]);
        if (!alt) throw new Error(`image lacks useful alt text in ${path}`);
        if (!source || !width || !height)
          throw new Error(`image lacks intrinsic dimensions in ${path}`);
        const url = new URL(source[1], "https://atrinik.org/");
        const expected = allowedMedia.get(url.pathname);
        if (
          url.origin !== "https://atrinik.org" ||
          url.search !== "" ||
          url.hash !== "" ||
          !publicPaths.has(url.pathname) ||
          !expected ||
          decodeHtmlAttribute(alt[1]) !== expected.alt ||
          Number(width[1]) !== expected.width ||
          Number(height[1]) !== expected.height
        )
          throw new Error(`image is not bound to its media record in ${path}`);
      }
      for (const match of html.matchAll(/href="([^"]+)"/gu)) {
        const raw = match[1];
        if (raw.startsWith("#")) continue;
        const url = new URL(raw, "https://atrinik.org/");
        if (url.protocol !== "https:")
          throw new Error(`unsafe link protocol ${raw} in ${path}`);
        if (url.hostname === "atrinik.org") {
          const target = url.pathname;
          if (target === "/" || target.endsWith("/")) {
            const index =
              target === "/" ? "/index.html" : `${target}index.html`;
            if (!publicPaths.has(index))
              throw new Error(`broken internal link ${target} in ${path}`);
          } else if (!publicPaths.has(target))
            throw new Error(`broken internal link ${target} in ${path}`);
        } else if (
          url.hostname === "github.com" &&
          (url.pathname === "/atrinik" || url.pathname.startsWith("/atrinik/"))
        ) {
          if (
            (url.pathname.includes("/releases/download/") ||
              url.pathname.includes("/releases/tag/")) &&
            !allowedReleaseUrls.has(url.href)
          )
            throw new Error(`unrecorded release link ${raw} in ${path}`);
        } else if (url.href === "https://zoeysr.com/") {
          // The founder's canonical personal site is an approved About-page link.
        } else {
          throw new Error(`external link origin is not allowlisted: ${raw}`);
        }
      }
    } else if (extension === ".css") {
      totals.css += size;
      styles.push(await readFile(path, "utf8"));
    } else if (path.endsWith(`${sep}_redirects`)) {
      validateRedirects(await readFile(path, "utf8"));
    } else if (path.endsWith(`${sep}_routes.json`)) {
      validateRoutes(await readFile(path, "utf8"));
    } else if (rasterImageExtensions.has(extension)) {
      totals.images += size;
      rasterFiles.push({
        path,
        publicPath: `/${relative(root, path).replaceAll(sep, "/")}`,
      });
    } else if (new Set([".js", ".mjs", ".cjs"]).has(extension)) {
      totals.javascript += size;
      scriptFiles.push(path);
    }
  }
  for (const path of scriptFiles) {
    const publicPath = `/${relative(root, path).replaceAll(sep, "/")}`;
    if (extname(path) !== ".js" || !referencedScripts.has(publicPath))
      throw new Error(`unreferenced or unexpected script asset: ${publicPath}`);
    validateClientScript(await readFile(path, "utf8"), publicPath);
  }
  for (const source of referencedScripts)
    if (!publicPaths.has(source))
      throw new Error(`module script source is missing: ${source}`);
  if (
    totals.total > limits.totalBytes ||
    totals.html > limits.htmlBytes ||
    totals.css > limits.cssBytes ||
    totals.images > limits.imageBytes ||
    totals.javascript > limits.javascriptBytes
  )
    throw new Error(`performance budget exceeded: ${JSON.stringify(totals)}`);
  const rasterPaths = new Set(rasterFiles.map(({ publicPath }) => publicPath));
  if (
    rasterPaths.size !== allowedMedia.size ||
    [...rasterPaths].some((path) => !allowedMedia.has(path)) ||
    [...allowedMedia.keys()].some((path) => !rasterPaths.has(path))
  )
    throw new Error("built raster files and proven media records differ");
  for (const { path, publicPath } of rasterFiles) {
    if (extname(path).toLowerCase() !== ".webp")
      throw new Error(`catalogued media is not WebP: ${publicPath}`);
    const dimensions = readWebpDimensions(await readFile(path));
    const expected = allowedMedia.get(publicPath);
    if (
      dimensions.width !== expected.width ||
      dimensions.height !== expected.height
    )
      throw new Error(`published media dimensions mismatch: ${publicPath}`);
  }
  if (containsImages) validatePresentationCss(styles.join("\n"));
  return { files: files.length, ...totals };
}

export function validateDependencyPolicy(packageManifest, dependencyPolicy) {
  const policyDependencies = dependencyPolicy.developmentDependencies
    .map(({ name }) => name)
    .sort();
  const manifestDependencies = Object.keys(
    packageManifest.devDependencies,
  ).sort();
  if (
    JSON.stringify(policyDependencies) !== JSON.stringify(manifestDependencies)
  )
    throw new Error("direct dependency policy and package manifest differ");
  const policyInstallScripts = [
    ...dependencyPolicy.approvedInstallScripts.map(({ name }) => [name, true]),
    ...dependencyPolicy.deniedInstallScripts.map(({ name }) => [name, false]),
  ].sort(([left], [right]) => left.localeCompare(right));
  const manifestInstallScripts = Object.entries(
    packageManifest.allowScripts,
  ).sort(([left], [right]) => left.localeCompare(right));
  if (
    JSON.stringify(policyInstallScripts) !==
    JSON.stringify(manifestInstallScripts)
  )
    throw new Error("install-script allow/deny policy drifted");
}

// Public copy, captions, alt text, credits, and metadata never describe the
// tools used to make the software or media; those records stay internal.
const toolingTermPattern =
  /\b(?:codex|claude|anthropic|openai|chatgpt|copilot|midjourney|stable[\s-]+diffusion|dall[\s·.-]*e|gpt(?:-?\d[\w.]*)?|llms?|large[\s-]+language[\s-]+models?|gen[\s-]?ai|artificial[\s-]+intelligence|image[\s-]+generation|agentic|agents?|agent-(?:driven|written|assisted)|generative|ai-(?:generated|assisted))\b/iu;
const aiAbbreviationPattern = /\bA\.?Is?\b|\ba\.i\./u;

// Decode HTML character references so entity-split words cannot evade the
// guard.
const codePoint = (value) => {
  if (value > 0x10ffff) throw new Error("invalid character reference");
  return String.fromCodePoint(value);
};
const decodeCharacterReferences = (text) =>
  text
    .replace(/&#x([0-9a-f]+);?/giu, (_, hex) =>
      codePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);?/gu, (_, decimal) =>
      codePoint(Number.parseInt(decimal, 10)),
    )
    .replace(/&(?:nbsp|shy);/giu, (entity) =>
      entity.toLowerCase() === "&shy;" ? "" : " ",
    )
    .replace(/&amp;/giu, "&");

export function validatePublicCopy(text, label = "public output") {
  if (typeof text !== "string") throw new Error("invalid public copy input");
  const decoded = decodeCharacterReferences(text);
  const match =
    toolingTermPattern.exec(decoded) ?? aiAbbreviationPattern.exec(decoded);
  if (match)
    throw new Error(
      `${label} mentions development tooling in public copy: ${match[0]}`,
    );
}

// HTML text-level elements, without line breaks and ruby annotations. Astro
// drops a source line break between text and a tag, so a word that ends one
// line and an element that starts the next run together unless the source
// adds {" "}. The rule is strict: markup inside a word, such as 1<sup>st</sup>,
// fails too. Form controls and embedded content (button, label, img, svg) are
// deliberately left out.
const inlineTextTags =
  "a|abbr|b|bdi|bdo|cite|code|data|del|dfn|em|i|ins|kbd|mark|q|s|samp|small|span|strong|sub|sup|time|u|var";
const runOnInlinePattern = new RegExp(
  // Lookarounds keep matches from consuming the shared letter, so
  // "<code>x</code>y<span>" reports both run-ons.
  `(?<=[\\p{L}\\p{N}])<(?:${inlineTextTags})(?=[\\s/>])|<\\/(?:${inlineTextTags})\\s*>(?=[\\p{L}\\p{N}])`,
  "giu",
);

export function validateInlineSpacing(html, label = "page") {
  if (typeof html !== "string") throw new Error("invalid inline spacing input");
  // Comments, scripts, and styles render nothing, so text on either side of
  // them still meets. Repeat until stable so that removing one cannot join
  // the pieces of another. The result is only scanned, never emitted.
  let rendered = html;
  for (let previous; previous !== rendered;) {
    previous = rendered;
    rendered = rendered.replaceAll(
      /<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1\s*>/giu,
      "",
    );
  }
  const runOn = [...rendered.matchAll(runOnInlinePattern)].map(
    ({ 0: match, index }) =>
      rendered
        .slice(Math.max(0, index - 20), index + match.length + 20)
        .replaceAll(/\s+/gu, " "),
  );
  if (runOn.length > 0)
    throw new Error(
      `${label} runs text into an inline element: ${runOn.join(" | ")}`,
    );
}
