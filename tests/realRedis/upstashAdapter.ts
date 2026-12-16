// Test-only: a local stand-in for Upstash's REST endpoint in front of a REAL Redis server, so the
// app's own routes - through the real @upstash/redis SDK, with their real Lua scripts - can be run
// against real Redis (tests/redis-real.test.ts). Speaks the parts of the REST protocol the SDK
// uses, as documented (https://upstash.com/docs/redis/features/restapi):
//   POST /             body ["CMD", ...args]            -> {result} | {error}
//   POST /pipeline     body [["CMD", ...], ...]         -> [{result} | {error}, ...]
//   POST /multi-exec   body [["CMD", ...], ...]         -> same, run inside MULTI/EXEC
//   header "Upstash-Encoding: base64": every string in a result is base64, except an "OK" status.
// This is NOT Upstash: it shows the scripts and the SDK's encoding work on real Redis; whatever
// Upstash does differently on its side (see the report) is not covered by it.
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";

// A RESP2 reply; simple strings are kept apart from bulk strings for the base64 rule.
type Reply = { simple: string } | string | number | null | Reply[] | { error: string };

function encodeCommand(args: (string | number)[]): Buffer {
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) {
    const b = Buffer.from(String(a), "utf8");
    parts.push(Buffer.from(`$${b.length}\r\n`), b, Buffer.from("\r\n"));
  }
  return Buffer.concat(parts);
}

// Parses one reply from buf at pos; returns null if incomplete.
function parseReply(buf: Buffer, pos: number): [Reply, number] | null {
  const eol = buf.indexOf("\r\n", pos);
  if (eol < 0) return null;
  const type = String.fromCharCode(buf[pos]);
  const line = buf.toString("utf8", pos + 1, eol);
  const next = eol + 2;
  switch (type) {
    case "+":
      return [{ simple: line }, next];
    case "-":
      return [{ error: line }, next];
    case ":":
      return [Number(line), next];
    case "$": {
      const len = Number(line);
      if (len < 0) return [null, next];
      if (buf.length < next + len + 2) return null;
      return [buf.toString("utf8", next, next + len), next + len + 2];
    }
    case "*": {
      const n = Number(line);
      if (n < 0) return [null, next];
      const out: Reply[] = [];
      let p = next;
      for (let i = 0; i < n; i++) {
        const r = parseReply(buf, p);
        if (!r) return null;
        out.push(r[0]);
        p = r[1];
      }
      return [out, p];
    }
  }
  throw new Error(`bad RESP type ${type}`);
}

// A minimal RESP connection: commands are answered in order.
export class RespConn {
  private sock: Socket;
  private buf = Buffer.alloc(0);
  private waiting: ((r: Reply) => void)[] = [];
  private constructor(sock: Socket) {
    this.sock = sock;
    sock.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, Buffer.from(d)]);
      for (;;) {
        const r = parseReply(this.buf, 0);
        if (!r) break;
        this.buf = this.buf.subarray(r[1]);
        this.waiting.shift()?.(r[0]);
      }
    });
  }
  static open(port: number, host = "127.0.0.1"): Promise<RespConn> {
    return new Promise((resolve, reject) => {
      const s = connect(port, host, () => resolve(new RespConn(s)));
      s.once("error", reject);
    });
  }
  send(...args: (string | number)[]): Promise<Reply> {
    return new Promise((resolve) => {
      this.waiting.push(resolve);
      this.sock.write(encodeCommand(args));
    });
  }
  close() {
    this.sock.end();
  }
}

// Plain JS value of a reply, as a direct Redis client would see it (for test assertions).
export function plain(r: Reply): unknown {
  if (Array.isArray(r)) return r.map(plain);
  if (r && typeof r === "object") return "simple" in r ? r.simple : r;
  return r;
}

function toRest(r: Reply, b64: boolean): unknown {
  if (Array.isArray(r)) return r.map((x) => toRest(x, b64));
  if (r && typeof r === "object" && "simple" in r)
    return b64 && r.simple !== "OK" ? Buffer.from(r.simple).toString("base64") : r.simple;
  if (typeof r === "string") return b64 ? Buffer.from(r, "utf8").toString("base64") : r;
  return r;
}
const isError = (r: Reply): r is { error: string } =>
  !!r && typeof r === "object" && !Array.isArray(r) && "error" in r;

export type Adapter = {
  url: string;
  close: () => Promise<void>;
  // HTTP requests and Redis commands seen, for counting what a route costs.
  log: { path: string; commands: string[][] }[];
  // Runs once right before the next command whose text includes `match` is sent to Redis.
  before: { match: string; run: () => Promise<void> }[];
};

export async function startAdapter(redisPort: number): Promise<Adapter> {
  const log: Adapter["log"] = [];
  const before: Adapter["before"] = [];
  const runHooks = async (cmd: string[]) => {
    const text = cmd.join(" ");
    for (let i = 0; i < before.length; i++)
      if (text.includes(before[i].match)) {
        const [hook] = before.splice(i, 1);
        await hook.run();
        return;
      }
  };
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const path = (req.url ?? "/").split("?")[0];
      const b64 = String(req.headers["upstash-encoding"] ?? "").toLowerCase() === "base64";
      const conn = await RespConn.open(redisPort);
      try {
        const parsed = JSON.parse(body) as (string | number)[] | (string | number)[][];
        if (path === "/pipeline" || path === "/multi-exec") {
          const cmds = (parsed as (string | number)[][]).map((c) => c.map(String));
          log.push({ path, commands: cmds });
          const out: unknown[] = [];
          if (path === "/multi-exec") {
            for (const c of cmds) await runHooks(c);
            await conn.send("MULTI");
            for (const c of cmds) await conn.send(...c);
            const exec = await conn.send("EXEC");
            if (!Array.isArray(exec)) throw new Error(JSON.stringify(exec));
            for (const r of exec)
              out.push(isError(r) ? { error: r.error } : { result: toRest(r, b64) });
          } else
            for (const c of cmds) {
              await runHooks(c);
              const r = await conn.send(...c);
              out.push(isError(r) ? { error: r.error } : { result: toRest(r, b64) });
            }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out));
        } else {
          const cmd = (parsed as (string | number)[]).map(String);
          log.push({ path, commands: [cmd] });
          await runHooks(cmd);
          const r = await conn.send(...cmd);
          if (isError(r)) {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: r.error }));
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: toRest(r, b64) }));
          }
        }
      } catch (e) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(e) }));
      } finally {
        conn.close();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    log,
    before,
    close: () => new Promise((r) => server.close(() => r())),
  };
}
