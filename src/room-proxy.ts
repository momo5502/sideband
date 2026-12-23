import { HttpsProxyAgent } from "https-proxy-agent";
import { TLSSocket } from "node:tls";
import { RoomError } from "./room-protocol.js";

// Both proxy protocols use the TCP socket's AbortSignal option.
type ProxyUri = `http://${string}`;

class RoomProxyAgent extends HttpsProxyAgent<ProxyUri> {
  override async connect(...args: Parameters<HttpsProxyAgent<ProxyUri>["connect"]>) {
    const socket = await super.connect(...args);
    if (!args[1].secureEndpoint || !(socket instanceof TLSSocket)) return socket;
    // Node can mistake pending handshake records for HTTP data on a socket it
    // receives too early (nodejs/node#68144). Hand over only after TLS is ready.
    // The proxy socket already owns the request's AbortSignal. Keep listening
    // until the tunneled socket reports that abort as an error or close.
    await new Promise<void>((resolve, reject) => {
      const closed = () => failed(new Error("Proxy tunnel closed before the TLS handshake completed."));
      const ready = () => { cleanup(); resolve(); };
      const failed = (error: unknown) => { cleanup(); socket.destroy(); reject(error); };
      const cleanup = () => {
        socket.off("error", failed).off("close", closed).off("secureConnect", ready);
      };
      socket.once("error", failed).once("close", closed).once("secureConnect", ready);
    });
    return socket;
  }
}
const envValue = (env: NodeJS.ProcessEnv, name: string): string => (env[name.toLowerCase()] || env[name.toUpperCase()] || "").trim();

function bypassProxy(target: URL, entries: string): boolean {
  const hostname = target.hostname.toLowerCase();
  const port = Number(target.port || 443);
  return entries.toLowerCase().split(/[,\s]+/).some(entry => {
    if (!entry) return false;
    if (entry === "*") return true;
    const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry);
    if (match && Number(match[2]) !== port) return false;
    const host = match ? match[1]! : entry;
    if (host.startsWith("*")) return hostname.endsWith(host.slice(1));
    if (host.startsWith(".")) return hostname.endsWith(host);
    // Bracketed IPv6 is also accepted without brackets when no port is specified.
    return hostname === host || hostname.replace(/^\[|\]$/g, "") === host;
  });
}

/** WSS uses HTTPS_PROXY, then HTTP_PROXY / ALL_PROXY; NO_PROXY always wins. */
export function roomProxyUrl(endpoint: string, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const target = new URL(endpoint);
  if (bypassProxy(target, envValue(env, "no_proxy"))) return undefined;
  const configured = envValue(env, "https_proxy") || envValue(env, "http_proxy") || envValue(env, "all_proxy");
  if (!configured) return undefined;
  try {
    const proxy = new URL(configured.includes("://") ? configured : `http://${configured}`);
    if (!["http:", "https:"].includes(proxy.protocol) || !proxy.hostname || proxy.hash || proxy.search || !["", "/"].includes(proxy.pathname)) throw new Error();
    decodeURIComponent(proxy.username); decodeURIComponent(proxy.password);
    return proxy;
  } catch {
    // Never include the configured URL: it may contain a username/password.
    throw new RoomError("PROXY_CONFIG", "Invalid proxy configuration. Use an HTTP or HTTPS proxy URL in HTTPS_PROXY or HTTP_PROXY. SOCKS/PAC proxies are not supported.");
  }
}

export function roomProxyAgent(proxy: URL, signal: AbortSignal): HttpsProxyAgent<ProxyUri> {
  const address = new URL(proxy);
  const auth = address.username || address.password ? Buffer.from(`${decodeURIComponent(address.username)}:${decodeURIComponent(address.password)}`).toString("base64") : undefined;
  // Keep credentials out of the agent's debug URL. The header is for CONNECT only.
  address.username = ""; address.password = "";
  return new RoomProxyAgent(address, { signal, ...(auth ? { headers: { "Proxy-Authorization": `Basic ${auth}` } } : {}) });
}
