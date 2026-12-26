import { lookup as dnsLookup, LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

// Agents call URLs that users type in (HTTP functions, MCP servers). Without
// a check, an agent could be pointed at this server's own network — the
// database, cloud metadata (169.254.169.254), internal services. Only public
// http(s) addresses are allowed unless AGENT_ALLOW_PRIVATE_URLS=true (handy
// for a local MCP server during development).

const allowPrivate = () => process.env.AGENT_ALLOW_PRIVATE_URLS === "true";

function isPrivateIPv4(ip: string): boolean {
    const parts = ip.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b, c] = parts;
    return (
        a === 0 || a === 10 || a === 127 ||
        (a === 100 && b >= 64 && b <= 127) ||   // carrier-grade NAT
        (a === 169 && b === 254) ||             // link-local / cloud metadata
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF / documentation
        (a === 192 && b === 168) ||
        (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) || // documentation
        (a === 198 && (b === 18 || b === 19)) ||
        a >= 224                                 // multicast / reserved
    );
}

// Eight 16-bit groups, or null if it isn't IPv6. Handles "::" and a
// trailing dotted IPv4 ("::ffff:1.2.3.4"), which the URL parser rewrites
// as hex ("::ffff:102:304"), so both spellings must be understood.
function ipv6Groups(ip: string): number[] | null {
    let v = ip.toLowerCase().replace(/%.*$/, "");
    const dotted = v.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted) {
        const o = dotted[2].split(".").map(Number);
        if (o.some((n) => n > 255)) return null;
        v = `${dotted[1]}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
    }
    const halves = v.split("::");
    if (halves.length > 2) return null;
    const parse = (s: string) => (s ? s.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
    const head = parse(halves[0]);
    const tail = halves.length === 2 ? parse(halves[1]) : [];
    const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill(0), ...tail] : head;
    return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0) ? groups : null;
}

const v4From = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

function isPrivateIPv6(ip: string): boolean {
    const g = ipv6Groups(ip);
    if (!g) return true; // can't tell what it is: refuse
    const [a, b, c, d, e, f, h, i] = g;
    const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
    if (zeroTo(8)) return true;                                   // ::
    if (zeroTo(7) && i === 1) return true;                        // ::1
    // Forms that carry an IPv4 address: judge that address instead.
    if (zeroTo(5) && f === 0xffff) return isPrivateIPv4(v4From(h, i));          // ::ffff:a.b.c.d (mapped)
    if (zeroTo(6)) return isPrivateIPv4(v4From(h, i));                          // ::a.b.c.d (compatible, deprecated)
    if (zeroTo(4) && e === 0xffff && f === 0) return isPrivateIPv4(v4From(h, i)); // ::ffff:0:a.b.c.d (translated)
    if (a === 0x64 && b === 0xff9b) return isPrivateIPv4(v4From(h, i));         // 64:ff9b::/96 and /48 (NAT64)
    if (a === 0x2002) return isPrivateIPv4(v4From(b, c));                       // 2002::/16 (6to4)
    if (a === 0x2001 && b === 0) return true;                                   // 2001::/32 (Teredo)
    if (a === 0x2001 && b === 0xdb8) return true;                               // documentation
    if (a === 0x100 && b === 0 && c === 0 && d === 0) return true;              // 100::/64 discard
    return (a & 0xfe00) === 0xfc00     // fc00::/7 unique local
        || (a & 0xffc0) === 0xfe80     // fe80::/10 link-local
        || (a & 0xffc0) === 0xfec0     // fec0::/10 old site-local
        || (a & 0xff00) === 0xff00;    // ff00::/8 multicast
}

export function isPrivateAddress(ip: string): boolean {
    return isIP(ip) === 6 ? isPrivateIPv6(ip) : isPrivateIPv4(ip);
}

/** Throws a user-readable error unless `raw` is a public http(s) URL. */
export async function assertPublicUrl(raw: string): Promise<URL> {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`"${raw}" isn't a valid URL`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("Only http:// and https:// URLs are allowed");
    }
    if (url.username || url.password) throw new Error("Put credentials in a header, not in the URL");
    if (allowPrivate()) return url;

    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal")) {
        throw new Error("Private and local addresses aren't allowed (set AGENT_ALLOW_PRIVATE_URLS=true for local development)");
    }
    const addresses = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
    if (!addresses.length) throw new Error(`Couldn't resolve ${host}`);
    if (addresses.some(isPrivateAddress)) {
        throw new Error("Private and local addresses aren't allowed (set AGENT_ALLOW_PRIVATE_URLS=true for local development)");
    }
    return url;
}

// ── fetching ──
// assertPublicUrl checks the name once, but fetch looks it up again: a
// hostname that answers "public" first and "169.254.169.254" a second later
// (DNS rebinding) would slip through. publicFetch checks every address at
// the moment the connection is made, and follows redirects itself so each
// hop is checked too. Use it for any URL a user or a model supplied.

const MAX_REDIRECTS = 5;

export const guardedLookup = (hostname: string, options: any, callback: (...args: any[]) => void) => {
    if (typeof options === "function") { callback = options; options = {}; }
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err);
        const list = addresses as unknown as LookupAddress[];
        if (!allowPrivate() && list.some((a) => isPrivateAddress(a.address))) {
            const e: NodeJS.ErrnoException = new Error(`Private and local addresses aren't allowed (${hostname})`);
            e.code = "EPRIVATEADDR";
            return callback(e);
        }
        if (options.all) return callback(null, list);
        callback(null, list[0].address, list[0].family);
    });
};

const publicAgent = new Agent({ connect: { lookup: guardedLookup } as any });

type FetchArgs = Parameters<typeof fetch>;

/** fetch() for untrusted URLs: public addresses only, on every hop. */
export async function publicFetch(input: FetchArgs[0], init: FetchArgs[1] = {}): Promise<Response> {
    let url = await assertPublicUrl(input instanceof Request ? input.url : String(input));
    let opts: any = { ...init };
    const follow = (init.redirect ?? "follow") === "follow";
    for (let hop = 0; ; hop++) {
        const res = await undiciFetch(url, { ...opts, redirect: "manual", dispatcher: publicAgent }) as unknown as Response;
        const location = res.headers.get("location");
        if (!follow || res.status < 300 || res.status >= 400 || !location) return res;
        if (hop >= MAX_REDIRECTS) throw new Error("Too many redirects");
        await res.body?.cancel().catch(() => {});
        const next = await assertPublicUrl(new URL(location, url).toString());
        // Like a browser: 307/308 repeat the request; others become a GET.
        // Credentials don't follow a redirect to another site.
        if (res.status !== 307 && res.status !== 308) opts = { ...opts, method: "GET", body: undefined };
        if (next.origin !== url.origin) {
            const headers = new Headers(opts.headers);
            for (const h of ["authorization", "cookie", "proxy-authorization", "x-api-key"]) headers.delete(h);
            opts = { ...opts, headers };
        }
        url = next;
    }
}
