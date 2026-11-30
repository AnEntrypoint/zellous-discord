import { lookup as dnsLookup } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isPrivateAddress, checkStreamUrl, type Resolver, systemResolver } from "./net.js";

export interface GuardedOptions {
  allowPrivate: boolean;
  connectTimeoutMs: number;
  maxRedirects: number;
  resolver?: Resolver;
  lookupImpl?: typeof dnsLookup;
}

export interface GuardedResponse {
  response: IncomingMessage;
  finalUrl: string;
  abort(): void;
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void;

export function guardedLookup(allowPrivate: boolean, lookupImpl: typeof dnsLookup = dnsLookup) {
  return (hostname: string, options: { all?: boolean; family?: number }, callback: LookupCallback): void => {
    lookupImpl(hostname, { all: true, family: options.family ?? 0 }, (error, addresses) => {
      if (error) { callback(error, ""); return; }
      const list = addresses as Array<{ address: string; family: number }>;
      if (list.length === 0 || (!allowPrivate && list.some((entry) => isPrivateAddress(entry.address)))) {
        const refusal: NodeJS.ErrnoException = new Error("RADIO_PRIVATE_ADDRESS");
        refusal.code = "RADIO_PRIVATE_ADDRESS";
        callback(refusal, "");
        return;
      }
      if (options.all) callback(null, list);
      else callback(null, list[0].address, list[0].family);
    });
  };
}

function open(url: string, options: GuardedOptions): Promise<{ response: IncomingMessage; abort: () => void }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const send = target.protocol === "https:" ? httpsRequest : httpRequest;
    const request = send(target, { method: "GET", headers: { "user-agent": "zdbridge-radio/1", accept: "audio/*,*/*;q=0.8", "icy-metadata": "0" }, lookup: guardedLookup(options.allowPrivate, options.lookupImpl) as never, timeout: options.connectTimeoutMs }, (response) => resolve({ response, abort: () => request.destroy() }));
    request.on("timeout", () => { request.destroy(new Error("RADIO_CONNECT_TIMEOUT")); });
    request.on("error", (error: NodeJS.ErrnoException) => reject(new Error(error.code === "RADIO_PRIVATE_ADDRESS" ? "URL_PRIVATE_ADDRESS" : "FETCH_" + (error.code ?? error.message).replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40))));
    request.end();
  });
}

export async function guardedGet(url: string, options: GuardedOptions): Promise<GuardedResponse> {
  let current = url;
  for (let hop = 0; hop <= options.maxRedirects; hop += 1) {
    const refused = await checkStreamUrl(current, options.allowPrivate, options.resolver ?? systemResolver);
    if (refused) throw new Error(refused);
    const { response, abort } = await open(current, options);
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      abort();
      current = new URL(response.headers.location, current).toString();
      continue;
    }
    if (status !== 200) { response.resume(); abort(); throw new Error("HTTP_" + String(status)); }
    return { response, finalUrl: current, abort };
  }
  throw new Error("TOO_MANY_REDIRECTS");
}
