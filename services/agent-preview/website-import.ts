import dns from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const maxBytes = 1024 * 1024;
const maxChars = 30_000;

export class WebsiteImportError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// Reject non-public, special-purpose and documentation networks. For IPv6
// admit global unicast only; this also excludes mapped IPv4 and NAT64.
const excluded = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["192.175.48.0", 24], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) excluded.addSubnet(network, prefix);
excluded.addAddress("168.63.129.16"); // Azure platform endpoint.
const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
excluded.addSubnet("2001::", 23, "ipv6");
excluded.addSubnet("2001:db8::", 32, "ipv6");
excluded.addSubnet("2002::", 16, "ipv6");
excluded.addSubnet("3fff::", 20, "ipv6");

function isPublic(address: string) {
  if (isIP(address) === 4) return !excluded.check(address);
  return isIP(address) === 6 && globalIPv6.check(address, "ipv6") && !excluded.check(address, "ipv6");
}

function parseUrl(raw: string): URL {
  const invalid = new WebsiteImportError(400, "Enter a public HTTPS page URL without credentials or a custom port.");
  if (typeof raw !== "string" || raw.length > 2048 || !/^https:\/\//i.test(raw.trim())) throw invalid;
  let url: URL;
  try { url = new URL(raw); } catch { throw invalid; }
  const host = url.hostname.replace(/\.$/, "");
  if (url.username || url.password || url.port || !host.includes(".") || (isIP(host) && !isPublic(host)) ||
      /(?:^|\.)(?:localhost|local|internal|home|lan|onion)$/i.test(host)) throw invalid;
  url.hash = "";
  return url;
}

async function download(url: URL, signal: AbortSignal) {
  const addresses = await dns.lookup(url.hostname, { all: true });
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(({ address }) => isPublic(address))) {
    throw new WebsiteImportError(400, "Only public websites can be imported.");
  }
  const chosen = addresses.find(entry => entry.family === 4) || addresses[0];
  // Pin the validated address without changing the hostname used for TLS.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    https.get(url, {
      signal,
      agent: false,
      family: chosen.family,
      lookup: (_host, _options, callback) => callback(null, chosen.address, chosen.family),
      headers: { Accept: "text/html, text/plain", "Accept-Encoding": "identity" },
    }, resolve).once("error", reject);
  });
  try {
    const status = response.statusCode || 0;
    if (status >= 300 && status < 400) {
      throw new WebsiteImportError(400, "This page redirects. Paste the final HTTPS URL instead.");
    }
    if (status !== 200) throw new WebsiteImportError(502, "This website did not return a readable page.");
    const type = (response.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    const encoding = response.headers["content-encoding"];
    if (!["text/html", "text/plain"].includes(type) || (encoding && encoding !== "identity")) {
      throw new WebsiteImportError(400, "Only uncompressed HTML or plain text pages can be imported.");
    }
    const tooLarge = new WebsiteImportError(413, "The page exceeds 1 MB. Choose a smaller page or paste the text.");
    if (Number(response.headers["content-length"]) > maxBytes) throw tooLarge;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) throw tooLarge;
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return type === "text/html" ? extractText(text) : text;
  } finally {
    response.destroy();
  }
}

const entities = new Map(Object.entries({
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", copy: "©",
}));

// Read static text only. Skip markup and the full contents of non-visible
// elements. Never execute scripts, follow links, or fetch subresources.
function extractText(html: string) {
  const tags = /<\/?[a-z](?:[^<>"']|"[^"]*"|'[^']*')*>|<!--|<![^<>]*>/gi;
  const pieces: string[] = [];
  let cursor = 0;
  let tag: RegExpExecArray | null;
  while ((tag = tags.exec(html))) {
    pieces.push(html.slice(cursor, tag.index));
    cursor = tags.lastIndex;
    const name = tag[0].match(/^<\/?([\w:-]+)/)?.[1] || "";
    if (tag[0] === "<!--") {
      const end = html.indexOf("-->", cursor);
      cursor = end === -1 ? html.length : end + 3;
    } else if (!tag[0].startsWith("</") && /^(head|script|style|noscript|template|svg|iframe)$/i.test(name)) {
      const closing = new RegExp("</" + name + "\\s*>", "gi");
      closing.lastIndex = cursor;
      cursor = closing.test(html) ? closing.lastIndex : html.length;
    }
    tags.lastIndex = cursor;
    if (/^(p|div|br|h[1-6]|li|tr|section|article|hr)$/i.test(name)) pieces.push("\n");
    if (/^(td|th)$/i.test(name)) pieces.push(" ");
  }
  pieces.push(html.slice(cursor));
  return pieces.join("").replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (raw, key: string) => {
    if (key[0] !== "#") return entities.get(key) ?? raw;
    const code = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

export async function importWebsite(rawUrl: string): Promise<{ url: string; content: string }> {
  const url = parseUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const timeout = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(new WebsiteImportError(504, "The website took too long to respond.")), { once: true });
  });
  try {
    const page = await Promise.race([download(url, controller.signal), timeout]);
    const content = page.split(/\r?\n/).map(line => line.replace(/\s+/g, " ").trim())
      .filter(Boolean).join("\n").slice(0, maxChars).trim();
    if (!content) throw new WebsiteImportError(400, "No text found. For pages that require JavaScript, paste the text instead.");
    return { url: url.href, content };
  } catch (error) {
    if (error instanceof WebsiteImportError) throw error;
    throw new WebsiteImportError(502, "Could not read this website. Check the URL or paste the text instead.");
  } finally {
    clearTimeout(timer);
  }
}
