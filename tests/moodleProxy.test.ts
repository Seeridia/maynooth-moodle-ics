import { expect, it } from "bun:test";

// Run with isolated startup configuration and a synthetic token.
async function fetchVia(proxy: string, host = "moodle.invalid", timeout = 2000) {
  const child = Bun.spawn([
    process.execPath, "-e",
    `import { fetchMoodleEvents } from "../tools/calendarGenerator";
     try {
       await fetchMoodleEvents("test-token");
       console.log("ok");
     } catch (error) {
       console.log(error.statusCode);
     }`,
  ], {
    cwd: import.meta.dir,
    stdout: "pipe",
    env: {
      ...process.env,
      MOODLE_URL: `http://${host}/api`,
      MOODLE_PROXY: proxy,
      MOODLE_TIMEOUT_MS: String(timeout),
    },
  });
  expect(await child.exited).toBe(0);
  return (await child.stdout.text()).trim();
}

it("通过指定的代理获取 Moodle 日程并发送代理认证信息", async () => {
  const requests: { url: URL; auth: string | null }[] = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push({
        url: new URL(request.url),
        auth: request.headers.get("proxy-authorization"),
      });
      return Response.json({ events: [], firstid: 0, lastid: 0 });
    },
  });

  try {
    expect(await fetchVia(`http://user:pass@127.0.0.1:${proxy.port}`)).toBe("ok");
    expect(requests).toHaveLength(1);
    const { url, auth } = requests[0]!;
    expect(url.hostname).toBe("moodle.invalid");
    expect(url.searchParams.get("wstoken")).toBe("test-token");
    expect(auth).toBe(`Basic ${btoa("user:pass")}`);
  } finally {
    proxy.stop(true);
  }
});

it.each(["socks5", "socks5h"])("通过 %s 代理完成握手并获取日程", async (scheme) => {
  const remoteDns = scheme === "socks5h";
  const host = remoteDns ? "moodle.invalid" : "127.0.0.1";
  const destination = remoteDns
    ? [3, host.length, ...Buffer.from(host)]
    : [1, 127, 0, 0, 1];
  // Each SOCKS5 handshake step must finish before the next one can start.
  const steps = [
    {
      request: Buffer.from(remoteDns ? [5, 2, 0, 2] : [5, 1, 0]),
      reply: [5, remoteDns ? 2 : 0],
    },
    ...(remoteDns
      ? [{ request: Buffer.from("\x01\x04user\x04p@ss"), reply: [1, 0] }]
      : []),
    {
      request: Buffer.from([5, 1, 0, ...destination, 0, 80]),
      reply: [5, 0, 0, 1, 127, 0, 0, 1, 0, 80],
    },
  ];
  const frames: Buffer[] = [];
  let pending = Buffer.alloc(0);
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, chunk) {
        pending = Buffer.concat([pending, chunk]);
        const step = steps[frames.length];
        if (step) {
          if (pending.length < step.request.length) return;
          frames.push(pending);
          pending = Buffer.alloc(0);
          socket.write(Buffer.from(step.reply));
        } else if (pending.includes("\r\n\r\n")) {
          socket.end('HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{"events":[],"firstid":0,"lastid":0}');
        }
      },
    },
  });

  try {
    const auth = remoteDns ? "user:p%40ss@" : "";
    const result = await fetchVia(`${scheme}://${auth}127.0.0.1:${proxy.port}`, host);
    expect(result).toBe("ok");
    expect(frames).toEqual(steps.map((step) => step.request));
    expect(pending.toString()).toContain("wstoken=test-token");
  } finally {
    proxy.stop(true);
  }
});

it("SOCKS5 握手无响应时返回 504", async () => {
  const proxy = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  try {
    const result = await fetchVia(`socks5h://127.0.0.1:${proxy.port}`, "moodle.invalid", 1000);
    expect(result).toBe("504");
  } finally {
    proxy.stop(true);
  }
});

it("启动时拒绝不支持的代理协议且不打印凭证", () => {
  const result = Bun.spawnSync([process.execPath, "-e", 'import "../config"'], {
    cwd: import.meta.dir,
    env: { ...process.env, MOODLE_PROXY: "ftp://user:secret@proxy.invalid" },
  });
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString()).toContain("MOODLE_PROXY");
  expect(result.stderr.toString()).not.toContain("secret");
});
