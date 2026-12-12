import { SocksClient } from "socks";
import { Agent, buildConnector, fetch as proxyFetch, FormData as ProxyFormData } from "undici";

function parseProxy(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "socks5:" || !url.hostname || !Number(url.port)) throw new Error();
    return {
      type: 5, host: url.hostname, port: Number(url.port),
      userId: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    };
  } catch {
    throw new Error("Invalid Telegram SOCKS5 configuration");
  }
}

const startTLS = buildConnector({ timeout: 3500, allowH2: false });

async function openTunnel(proxy, options) {
  const { socket } = await SocksClient.createConnection({
    command: "connect", proxy, timeout: 3500,
    destination: { host: "api.telegram.org", port: 443 },
  });
  try {
    return await new Promise((resolve, reject) => {
      startTLS({ ...options, httpSocket: socket, servername: "api.telegram.org" },
        (error, tls) => error ? reject(error) : resolve(tls));
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

// Switch only while establishing a tunnel. Never replay a Telegram POST.
export function telegramConnector(urls, open = openTunnel) {
  const proxies = urls.map(parseProxy);
  return async (options, callback) => {
    if (options.hostname !== "api.telegram.org" || options.protocol !== "https:" ||
        Number(options.port || 443) !== 443) {
      return callback(new Error("Unexpected Telegram destination"), null);
    }
    for (const [index, proxy] of proxies.entries()) {
      let socket;
      try {
        socket = await open(proxy, options);
      } catch {
        console.warn(`Telegram proxy ${index + 1} connection failed`);
        continue;
      }
      return callback(null, socket);
    }
    callback(new Error("Telegram proxy connection failed"), null);
  };
}

const urls = [process.env.TELEGRAM_PROXY_URL, process.env.TELEGRAM_FALLBACK_PROXY_URL].filter(Boolean);
const dispatcher = urls.length ? new Agent({ connect: telegramConnector(urls), connections: 8 }) : null;
// Keep fetch, multipart encoding and dispatcher on the same Undici version.
export const TelegramFormData = dispatcher ? ProxyFormData : globalThis.FormData;

export function telegramFetch(url, options) {
  if (!dispatcher) return fetch(url, { ...options, redirect: "error" });
  return proxyFetch(url, { ...options, redirect: "error", dispatcher });
}
