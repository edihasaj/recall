import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

const BLOCKED_SYNC_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
]);

const BLOCKED_SYNC_SUFFIXES = [
  ".internal",
  ".local",
  ".localhost",
  ".home.arpa",
];

interface NormalizeOptions {
  allowPath?: boolean;
  allowedHostSuffixes?: string[];
  blockPrivateNames?: boolean;
}

export function normalizeHttpsBaseUrl(
  raw: string,
  label: string,
  options: NormalizeOptions = {},
): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`${label} must be a valid HTTPS URL`);
  }

  if (url.protocol !== "https:") {
    throw new Error(`${label} must use HTTPS`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not contain credentials`);
  }
  if (url.search || url.hash) {
    throw new Error(`${label} must not contain a query or fragment`);
  }
  if (url.port && url.port !== "443") {
    throw new Error(`${label} must use the default HTTPS port`);
  }

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (options.allowedHostSuffixes?.length) {
    const allowed = options.allowedHostSuffixes.some(
      (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`),
    );
    if (!allowed) {
      throw new Error(`${label} host is not supported`);
    }
  }

  if (options.blockPrivateNames) {
    const ipCandidate = hostname.replace(/^\[|\]$/g, "");
    if (
      isIP(ipCandidate) !== 0 ||
      BLOCKED_SYNC_HOSTS.has(hostname) ||
      BLOCKED_SYNC_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
    ) {
      throw new Error(`${label} must use a public DNS hostname`);
    }
  }

  if (!options.allowPath && url.pathname !== "/") {
    throw new Error(`${label} must not contain a path`);
  }

  url.hostname = hostname;
  url.pathname = options.allowPath
    ? url.pathname.replace(/\/+$/, "")
    : "";
  return url.toString().replace(/\/$/, "");
}

export function normalizeOwnLlmBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("The own model address must be a valid HTTP or HTTPS URL ending in /v1.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("The own model address must use HTTP or HTTPS.");
  }
  if (url.username || url.password) {
    throw new Error("The own model address must not contain a user name or password.");
  }
  if (url.search || url.hash) {
    throw new Error("The own model address must not contain a query or fragment.");
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path !== "/v1" && !path.endsWith("/v1")) {
    throw new Error("The own model address must end in /v1.");
  }
  url.pathname = path;
  return url.toString().replace(/\/$/, "");
}

export function isLoopbackOrPrivateIp(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return false;
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts as [number, number, number, number];
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 169.254/16 (link-local, cloud metadata) is deliberately not private here.
  return false;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase();
  if (normalized === "::1") return true;
  const dottedMapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (dottedMapped) return isPrivateIpv4(dottedMapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (hexMapped) {
    const first = Number.parseInt(hexMapped[1], 16);
    const second = Number.parseInt(hexMapped[2], 16);
    return isPrivateIpv4(`${first >> 8}.${first & 0xff}.${second >> 8}.${second & 0xff}`);
  }
  const firstGroup = Number.parseInt(normalized.split(":")[0], 16);
  // fc00::/7 is first group 0xfc00-0xfdff; fe80::/10 is deliberately excluded.
  return Number.isInteger(firstGroup) && firstGroup >= 0xfc00 && firstGroup <= 0xfdff;
}

export type AddressLookup = (hostname: string) => Promise<Array<{ address: string }>>;

export async function assertOwnLlmUrlAllowed(
  raw: string,
  lookupAddresses: AddressLookup = (hostname) => lookup(hostname, { all: true, verbatim: true }),
  signal?: AbortSignal,
): Promise<void> {
  const normalized = normalizeOwnLlmBaseUrl(raw);
  const hostname = new URL(normalized).hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (new URL(normalized).protocol === "https:") return;
  if (isIP(hostname) !== 0) {
    if (!isLoopbackOrPrivateIp(hostname)) {
      throw new Error("Plain HTTP is allowed only for this computer or a private network.");
    }
    return;
  }
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupWithSignal(hostname, lookupAddresses, signal);
  } catch {
    throw new Error("The own model address could not be checked, so plain HTTP was refused.");
  }
  if (addresses.length === 0 || addresses.some((entry) => !isLoopbackOrPrivateIp(entry.address))) {
    throw new Error("Plain HTTP is allowed only for this computer or a private network.");
  }
}

/** The lookup of a name knows no signal, so it runs against the time limit of the call. */
async function lookupWithSignal(
  hostname: string,
  lookupAddresses: AddressLookup,
  signal?: AbortSignal,
): Promise<Array<{ address: string }>> {
  if (!signal) return lookupAddresses(hostname);
  if (signal.aborted) throw new Error("timed out");
  return Promise.race([
    lookupAddresses(hostname),
    new Promise<Array<{ address: string }>>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
    }),
  ]);
}

export function normalizeAzureOpenAiEndpoint(raw: string): string {
  return normalizeHttpsBaseUrl(raw, "Azure endpoint", {
    allowedHostSuffixes: ["openai.azure.com"],
  });
}

export function normalizeSyncRemoteUrl(raw: string): string {
  return normalizeHttpsBaseUrl(raw, "Sync URL", {
    allowPath: true,
    blockPrivateNames: true,
  });
}
