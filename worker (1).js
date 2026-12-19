/**
 * add on ni roman nanalsal — BitChord / ReChord add-on
 * Cloudflare Worker that wraps the Muzo Data API (https://kouzu.in).
 *
 * Routes (root or token-prefixed, e.g. /abc123/search):
 *   GET /manifest.json  static manifest            (cached 24 h)
 *   GET /search         proxied JSON               (cached 6 h)
 *   GET /stream         proxied JSON w/ stream URL (cached 30 min)
 *
 * Design notes for the Free tier (100,000 requests/day):
 *   - Only JSON passes through the Worker. Audio bytes are never proxied;
 *     the client streams straight from the CDN URL in the /stream response.
 *   - Responses are stored in caches.default, so repeat lookups never touch
 *     the upstream. The cache key ignores the token and sorts query params,
 *     so every user asking for the same thing shares one cache entry.
 *   - Only successful upstream JSON is cached. Errors are never cached.
 *
 * Optional environment variable:
 *   UPSTREAM_BASE_URL  override the upstream (default https://kouzu.in)
 */

const DEFAULT_UPSTREAM = "https://kouzu.in";
const UPSTREAM_TIMEOUT_MS = 10000;

const TTL = {
  manifest: 86400, // 24 hours
  search: 21600, // 6 hours
  stream: 1800, // 30 minutes
};

const MANIFEST = {
  id: "ph.roman.nanalsal.bitchord",
  name: "add on ni roman nanalsal",
  version: "1.0.0",
  description: "Lossless FLAC (up to 24-bit) and AAC from Muzo Data.",
  resources: ["search", "stream"],
  allowDownloads: 1,
  checkValidLossless: 1,
  settings: [
    {
      key: "quality",
      type: "select",
      label: "Audio quality",
      default: "lossless",
      options: [
        { value: "lossless", label: "Lossless (FLAC, up to 24-bit)" },
        { value: "high", label: "High (AAC 256 kbps)" },
      ],
    },
  ],
};
const MANIFEST_BODY = JSON.stringify(MANIFEST);

const ROUTES = new Set(["manifest.json", "search", "stream"]);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "X-Cache",
};

export default {
  async fetch(request, env, ctx) {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      return errorResponse(500, "internal_error", "Unexpected error in add-on.");
    }
  },
};

async function handle(request, env, ctx) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: preflightHeaders(request) });
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(405, "method_not_allowed", "Only GET and OPTIONS are supported.", {
      Allow: "GET, HEAD, OPTIONS",
    });
  }

  const url = new URL(request.url);
  const route = matchRoute(url.pathname);
  if (!route) {
    return errorResponse(404, "not_found", "Unknown route.", {
      "Cache-Control": "public, max-age=300",
    });
  }

  if (route === "manifest.json") {
    // Static, so there is nothing to look up in the cache; just let clients/CDN keep it.
    return new Response(MANIFEST_BODY, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, max-age=${TTL.manifest}`,
        ...CORS,
      },
    });
  }

  const params = new URLSearchParams(url.searchParams);
  if (route === "stream" && !params.get("quality")) {
    params.set("quality", "lossless");
  }
  const sorted = sortParams(params);

  return cachedUpstream({ request, env, ctx, route, params: sorted, ttl: TTL[route] });
}

/**
 * Accepts /<route> or /<token>/<route>. The token is not used upstream
 * (and is deliberately left out of the cache key).
 */
function matchRoute(pathname) {
  const parts = pathname.split("/").filter(Boolean);
  if (parts.length === 1 && ROUTES.has(parts[0])) return parts[0];
  if (parts.length === 2 && ROUTES.has(parts[1])) return parts[1];
  return null;
}

/** Alphabetical by key, then value, so equivalent queries share a cache key. */
function sortParams(params) {
  const entries = [...params.entries()].sort(([ak, av], [bk, bv]) => {
    if (ak !== bk) return ak < bk ? -1 : 1;
    if (av !== bv) return av < bv ? -1 : 1;
    return 0;
  });
  const out = new URLSearchParams();
  for (const [k, v] of entries) out.append(k, v);
  return out;
}

async function cachedUpstream({ request, env, ctx, route, params, ttl }) {
  const cache = caches.default;
  const qs = params.toString();
  const cacheKey = new Request(
    `${new URL(request.url).origin}/__cache/${route}${qs ? `?${qs}` : ""}`,
    { method: "GET" }
  );

  const hit = await cache.match(cacheKey);
  if (hit) {
    const res = new Response(hit.body, hit);
    res.headers.set("X-Cache", "HIT");
    for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
    return res;
  }

  const { response, cacheable } = await fetchUpstream(env, route, qs, ttl);
  if (cacheable) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}

async function fetchUpstream(env, route, qs, ttl) {
  const base = String(env.UPSTREAM_BASE_URL || DEFAULT_UPSTREAM).replace(/\/+$/, "");
  const target = `${base}/${route}${qs ? `?${qs}` : ""}`;

  let upstream;
  try {
    upstream = await fetch(target, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "follow",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      cacheable: false,
      response: errorResponse(
        timedOut ? 504 : 502,
        timedOut ? "upstream_timeout" : "upstream_unreachable",
        timedOut ? "The music API took too long to respond." : "Could not reach the music API."
      ),
    };
  }

  if (!upstream.ok) {
    let details;
    try {
      const text = await upstream.text();
      try {
        details = JSON.parse(text);
      } catch {
        details = text.slice(0, 300);
      }
    } catch {
      details = undefined;
    }
    const extra = {};
    const retryAfter = upstream.headers.get("Retry-After");
    if (retryAfter) extra["Retry-After"] = retryAfter;
    return {
      cacheable: false,
      response: errorResponse(
        upstream.status < 500 ? upstream.status : 502,
        "upstream_error",
        `The music API returned HTTP ${upstream.status}.`,
        extra,
        { upstream_status: upstream.status, details }
      ),
    };
  }

  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": `public, max-age=${ttl}`,
    "X-Cache": "MISS",
    ...CORS,
  };

  // Normal case: upstream says it's JSON, so stream it through without parsing
  // (keeps CPU time low on the Free plan).
  const contentType = upstream.headers.get("Content-Type") || "";
  if (/json/i.test(contentType)) {
    return { cacheable: true, response: new Response(upstream.body, { status: 200, headers }) };
  }

  // Mislabelled body: accept it only if it really is JSON, so HTML error pages never get cached.
  const text = await upstream.text();
  try {
    JSON.parse(text);
  } catch {
    return {
      cacheable: false,
      response: errorResponse(502, "upstream_invalid_response", "The music API returned a non-JSON response."),
    };
  }
  return { cacheable: true, response: new Response(text, { status: 200, headers }) };
}

function preflightHeaders(request) {
  return {
    ...CORS,
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers":
      request.headers.get("Access-Control-Request-Headers") || "Content-Type, Accept, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}

function errorResponse(status, code, message, extraHeaders = {}, extraBody = {}) {
  return new Response(JSON.stringify({ error: code, message, ...extraBody }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
      ...extraHeaders,
    },
  });
}
