/**
 * Benchmark target server. One process; start several with `--reuse-port` so the kernel spreads
 * connections across them (Linux SO_REUSEPORT, Node >= 22.12).
 *
 *   node server.ts --port 8080 --impl raw|http [--host 127.0.0.1] [--reuse-port]
 *                  [--stall-every-ms N --stall-ms M]
 *
 * impl=raw  : minimal HTTP/1.1 responder on node:net. It answers every request head with a canned
 *             200 response and does no parsing beyond counting "\r\n\r\n". It is several times
 *             cheaper than node:http, so the load generator, not the target, is the bottleneck.
 *             Only valid for bodiless requests (the benchmark sends GET).
 * impl=http : plain node:http server, for realism.
 * stall     : blocks the event loop for M ms every N ms, to show coordinated omission.
 * host      : address to listen on. Loopback by default; `--host 0.0.0.0` serves a load generator
 *             on another machine (the P0-22 two-host benchmark).
 *
 * When started with an IPC channel (child_process.fork), it reports {type:'ready'} and answers
 * {cmd:'cpu'} with process.cpuUsage(), so the harness can tell whether the target saturated.
 */
import http from 'node:http';
import net from 'node:net';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8080' },
    host: { type: 'string', default: '127.0.0.1' },
    impl: { type: 'string', default: 'raw' },
    'reuse-port': { type: 'boolean', default: false },
    'stall-every-ms': { type: 'string', default: '0' },
    'stall-ms': { type: 'string', default: '0' },
  },
});

const port = Number(args.port);
const BODY = 'ok';
const RESPONSE = Buffer.from(
  `HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${BODY.length}\r\nConnection: keep-alive\r\n\r\n${BODY}`,
);
const CRLF2 = Buffer.from('\r\n\r\n');

function rawServer(): net.Server {
  return net.createServer({ noDelay: true }, (socket) => {
    let tail = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      const buf = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let n = 0;
      let from = 0;
      for (;;) {
        const i = buf.indexOf(CRLF2, from);
        if (i < 0) break;
        n++;
        from = i + 4;
      }
      // keep at most 3 trailing bytes so a terminator split across chunks is still found
      tail =
        from === buf.length
          ? Buffer.alloc(0)
          : Buffer.from(buf.subarray(Math.max(from, buf.length - 3)));
      if (n === 1) socket.write(RESPONSE);
      else if (n > 1) socket.write(Buffer.concat(Array<Buffer>(n).fill(RESPONSE)));
    });
    socket.on('error', () => socket.destroy());
  });
}

function httpServer(): http.Server {
  const server = http.createServer({ keepAliveTimeout: 120_000 }, (req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': BODY.length });
    res.end(BODY);
  });
  server.headersTimeout = 130_000;
  server.requestTimeout = 0;
  return server;
}

const server: net.Server = args.impl === 'http' ? httpServer() : rawServer();
server.listen({ port, host: args.host, backlog: 4096, reusePort: args['reuse-port'] }, () => {
  process.send?.({ type: 'ready', pid: process.pid });
  if (!process.send) console.log(`target ${args.impl} listening on ${args.host}:${port}`);
});

const stallEvery = Number(args['stall-every-ms']);
const stallMs = Number(args['stall-ms']);
if (stallEvery > 0 && stallMs > 0) {
  setInterval(() => {
    const end = Date.now() + stallMs;
    while (Date.now() < end) {
      /* busy wait: simulates a GC pause or a stuck dependency */
    }
  }, stallEvery).unref();
}

process.on('message', (msg: { cmd?: string }) => {
  if (msg.cmd === 'cpu') process.send?.({ type: 'cpu', usage: process.cpuUsage() });
  if (msg.cmd === 'exit') process.exit(0);
});
process.on('disconnect', () => process.exit(0));
