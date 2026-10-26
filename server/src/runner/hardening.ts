import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { HttpProxyAgent } from 'http-proxy-agent'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { ProxyAgent, setGlobalDispatcher } from 'undici'

export function enforceTlsVerification(): void {
  const originalConnect = tls.connect
  const patched = function (this: unknown, ...args: unknown[]) {
    const options = args.find((arg) => arg !== null && typeof arg === 'object') as tls.ConnectionOptions | undefined
    if (options && options.rejectUnauthorized === undefined) {
      options.rejectUnauthorized = true
    }
    if (!options) {
      args.push({ rejectUnauthorized: true })
    }
    return (originalConnect as (...a: unknown[]) => tls.TLSSocket).apply(this, args)
  }
  ;(tls as { connect: unknown }).connect = patched
}

export function routeEgressThroughProxy(proxyUrl: string | undefined): void {
  if (!proxyUrl) {
    return
  }
  setGlobalDispatcher(new ProxyAgent(proxyUrl))
  http.globalAgent = new HttpProxyAgent(proxyUrl) as unknown as http.Agent
  https.globalAgent = new HttpsProxyAgent(proxyUrl) as unknown as https.Agent
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
    delete process.env[name]
  }
}
