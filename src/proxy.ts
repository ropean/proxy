#!/usr/bin/env node
/**
 * @ropean/proxy — a tiny local reverse-proxy for forwarding several ports to
 * one backend port, rewriting the Host header per port.
 *
 *   :3323 ┐
 *   :3324 ├─→ [proxy] → :3320   (Host header rewritten to the inbound port)
 *   :3325 ┘
 *
 * This lets a single backend process tell requests for different "sites"
 * apart purely by the Host header it receives, while every site is reachable
 * on its own local port.
 *
 * Usage:
 *   proxy <targetPort> <listenPort> [listenPort...]
 *   proxy 3320 3323 3324 3325       forwards :3323, :3324, :3325 to :3320
 *
 * With no arguments in an interactive terminal, prompts for the ports instead.
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { createInterface } from "node:readline/promises";

function printUsage(): void {
  console.log(`Usage: proxy <targetPort> <listenPort> [listenPort...]

  Forwards each <listenPort> to <targetPort>, rewriting the Host header
  to "localhost:<listenPort>" on every request.

Example:
  proxy 3320 3323 3324 3325
    → forwards :3323, :3324, :3325 to :3320
`);
}

function parsePortList(s: string): number[] {
  return s
    .split(/[\s,]+/)
    .map((p) => parseInt(p.trim(), 10))
    .filter((p) => !isNaN(p));
}

async function promptForPorts(): Promise<number[]> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const targetAnswer = await rl.question("proxy: target port (backend to forward to)? ");
    const target = parseInt(targetAnswer.trim(), 10);
    if (isNaN(target)) return [];

    const listenAnswer = await rl.question("proxy: listen ports (space/comma-separated)? ");
    const listenPorts = parsePortList(listenAnswer);
    return [target, ...listenPorts];
  } finally {
    rl.close();
  }
}

async function resolvePorts(): Promise<number[]> {
  const cliArgs = process.argv.slice(2);
  if (cliArgs.includes("--help") || cliArgs.includes("-h")) {
    printUsage();
    process.exit(0);
  }

  const cliPorts = parsePortList(cliArgs.join(" "));
  if (cliPorts.length) return cliPorts;

  if (process.stdin.isTTY) return promptForPorts();

  return [];
}

function copyHeaders(req: IncomingMessage, listenPort: number): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (v !== undefined) headers[k] = v as string | string[];
  }
  // Rewrite Host to the inbound port so the backend identifies the correct site.
  headers["host"] = `localhost:${listenPort}`;
  return headers;
}

function startProxy(listenPort: number, targetPort: number): void {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const opts = {
      hostname: "localhost",
      port: targetPort,
      path: req.url ?? "/",
      method: req.method ?? "GET",
      headers: copyHeaders(req, listenPort),
    };

    const proxy = httpRequest(opts, (proxyRes) => {
      res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
      proxyRes.pipe(res, { end: true });
    });

    proxy.on("error", (err) => {
      const msg = `proxy: upstream :${targetPort} unreachable — ${err.message}`;
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(msg);
      }
    });

    req.pipe(proxy, { end: true });
  });

  // Forward WebSocket upgrades (e.g. Vite HMR) to the backend, with the same Host rewrite.
  server.on("upgrade", (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    const proxyReq = httpRequest({
      hostname: "localhost",
      port: targetPort,
      path: req.url ?? "/",
      method: req.method ?? "GET",
      headers: copyHeaders(req, listenPort),
    });
    proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
      const lines = [`HTTP/1.1 ${proxyRes.statusCode} ${proxyRes.statusMessage}`];
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        for (const one of Array.isArray(v) ? v : [v]) if (one != null) lines.push(`${k}: ${one}`);
      }
      clientSocket.write(lines.join("\r\n") + "\r\n\r\n");
      if (proxyHead?.length) proxySocket.unshift(proxyHead);
      proxySocket.pipe(clientSocket);
      clientSocket.pipe(proxySocket);
      const cleanup = () => {
        proxySocket.destroy();
        clientSocket.destroy();
      };
      proxySocket.on("error", cleanup);
      clientSocket.on("error", cleanup);
    });
    proxyReq.on("error", () => clientSocket.destroy());
    if (head?.length) proxyReq.write(head);
    proxyReq.end();
  });

  server.listen(listenPort, () => {
    console.log(`proxy :${listenPort} → :${targetPort} (http://localhost:${listenPort})`);
  });
}

const ports = await resolvePorts();

if (ports.length < 2) {
  printUsage();
  process.exit(1);
}

const [targetPort, ...listenPorts] = ports;
for (const port of listenPorts) {
  startProxy(port, targetPort);
}
