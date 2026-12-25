#!/usr/bin/env node
/**
 * 原生 MCP server（iterminal --mcp）↔ 应用 HTTP API 的请求契约测试。
 *
 * MCP 这边的工具参数是驼峰，应用 API 是下划线，两边都在 Rust 里、但各自的类型互不相干，
 * 字段名对不上时 serde 只会静默忽略。2.3.3 的 Node 版就这样出过两个回归——
 *   1. iter_quick_connect 不带 acceptHostKey 时请求体为空，却声明了 Content-Type: application/json，
 *      被 axum 当作 JSON 解析失败拒掉（进不到处理函数）；
 *   2. 请求体里的 acceptHostKey / autoConnect 是驼峰，后端字段是 accept_host_key / auto_connect，静默失效。
 *
 * 做法：起一个假的「应用 API」，照 src-tauri/src/commands/api.rs 的行为响应（包括上面的拒绝规则），
 * 把构建出的 iTerminal 可执行文件当子进程跑起来（--mcp），走 stdio 用 MCP 协议调工具，
 * 再核对它实际发出的每个请求；最后再用 --mcp-sse 把 SSE 传输过一遍。
 *
 * 运行：cargo build --manifest-path src-tauri/Cargo.toml && node scripts/mcp-contract.mjs
 *      （可用 ITERMINAL_MCP_BIN 指定被测二进制）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest } from "node:http";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// 被测对象是 iTerminal 可执行文件本身（cargo build 的产物）
const serverBinary =
  process.env.ITERMINAL_MCP_BIN ||
  join(here, "..", "src-tauri", "target", "debug", process.platform === "win32" ? "iterminal.exe" : "iterminal");

const QUICK_CONNECT = "POST /api/saved-connections/{id}/connect";
const CONNECT_FIELDS = [
  "id", "host", "port", "username", "password", "accept_host_key", "key_file", "key_passphrase",
  "auth_method", "jump_host_id", "auth_answers",
];

/**
 * 各接口允许的请求体字段，照 api.rs 的结构体抄。多出来的键按「未知字段」拒绝——比 serde 默认的
 * 静默忽略严格，字段名写错时这里才会红。
 */
const BODY_FIELDS = {
  [QUICK_CONNECT]: ["accept_host_key"],
  "POST /api/connections": CONNECT_FIELDS,
  "POST /api/connections/test": CONNECT_FIELDS,
  "POST /api/saved-connections": [
    "name", "host", "port", "username", "password", "key_file", "auto_connect", "accept_host_key",
    "key_passphrase", "auth_method", "jump_host_id", "color",
  ],
  "POST /api/batch-exec": ["ids", "command", "accept_host_key"],
  "POST /api/known-hosts/trust": ["host", "port", "fingerprint"],
};

const SAVED_CONNECTION = {
  id: "conn-1",
  name: "web",
  host: "10.0.0.1",
  port: 22,
  username: "root",
  group_name: null,
  tags: [],
  key_file: null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
};

const sendJson = (res, status, payload) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
};

const sendText = (res, status, text) => {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
  res.end(text);
};

const errorBody = (error) => ({ success: false, data: null, error });

/** 路径归一成路由模板：/api/saved-connections/<id>/connect → {id} */
function routeKey(method, path) {
  const quickConnect = path.match(/^\/api\/saved-connections\/[^/]+\/connect$/);
  if (quickConnect) return QUICK_CONNECT;
  return `${method} ${path}`;
}

/** 假的应用 API：记录请求并按 api.rs 的行为响应 */
async function startMockApi() {
  /** @type {Array<{method: string, path: string, contentType: string, body: string, json?: any}>} */
  const requests = [];
  /** 按路由覆盖响应，每个用例自己设 */
  const overrides = {};

  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      const contentType = String(req.headers["content-type"] ?? "");
      const recorded = { method: req.method, path, contentType, body, json: undefined };
      if (body && contentType.includes("application/json")) {
        try {
          recorded.json = JSON.parse(body);
        } catch {
          recorded.json = "invalid";
        }
      }
      requests.push(recorded);
      respond(recorded, res);
    });
  });

  function respond(req, res) {
    const key = routeKey(req.method, req.path);
    const declaresJson = req.contentType.includes("application/json");
    const hasJson = req.json !== undefined && req.json !== "invalid";

    // axum 的 Json 提取器：声明了 JSON，请求体就必须是合法 JSON，否则纯文本 400，进不到处理函数
    if (declaresJson && !hasJson) {
      return sendText(res, 400, "Failed to parse the request body as JSON: EOF while parsing a value at line 1 column 0");
    }
    // 必须带请求体的接口：没有 JSON 就是被提取器拒绝
    if (key in BODY_FIELDS && key !== QUICK_CONNECT && !hasJson) {
      return sendText(res, 415, "Expected request with `Content-Type: application/json`");
    }
    if (hasJson) {
      const unknown = Object.keys(req.json).filter((field) => !BODY_FIELDS[key]?.includes(field));
      if (unknown.length > 0) {
        return sendJson(res, 400, errorBody(`未知字段: ${unknown.join(", ")}`));
      }
    }
    if (overrides[key]) return overrides[key](req, res);

    switch (key) {
      case "GET /api/status":
        return sendJson(res, 200, { success: true, data: { name: "iTerminal API", status: "running" } });
      case "GET /api/connections":
        return sendJson(res, 200, { success: true, data: [] });
      case "GET /api/saved-connections":
        return sendJson(res, 200, { success: true, data: [SAVED_CONNECTION] });
      case QUICK_CONNECT: {
        const id = req.path.split("/")[3];
        return sendJson(res, 200, { success: true, data: id });
      }
      case "POST /api/connections":
        return sendJson(res, 200, { success: true, data: req.json.id });
      case "POST /api/connections/test":
        return sendJson(res, 200, { success: true, data: true });
      case "POST /api/saved-connections":
        return sendJson(res, 200, { success: true, data: "conn-new" });
      case "POST /api/batch-exec":
        return sendJson(res, 200, { success: true, data: [] });
      case "POST /api/known-hosts/trust":
        return sendJson(res, 200, {
          success: true,
          data: { key_type: "ssh-ed25519", key: "AAAA", fingerprint: "SHA256:abc" },
        });
      default:
        return sendJson(res, 404, errorBody("not found"));
    }
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    baseUrl,
    requests,
    overrides,
    reset() {
      requests.length = 0;
      for (const key of Object.keys(overrides)) delete overrides[key];
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** 把构建出的 MCP server 当子进程跑起来，走 stdio 说 MCP 协议 */
async function startMcp(env, { sendInitialized = true, discoverProbe = false } = {}) {
  const child = spawn(serverBinary, ["--mcp"], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  // 进程没了之后还往 stdin 写会抛 EPIPE；这里不用处理，等着的请求会收到退出原因
  child.stdin.on("error", () => {});

  /** @type {Map<number, {resolve: Function, reject: Function, timer: NodeJS.Timeout}>} */
  const pending = new Map();
  let nextId = 1;
  let exitDetail = "";

  const failPending = (reason) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason}；server stderr:\n${stderr}`));
    }
    pending.clear();
  };

  // 被测进程启动即崩（比如构建产物有语法错误）：让等着的请求立刻失败，而不是干等到超时
  child.once("exit", (code, signal) => {
    exitDetail = `MCP server 已退出（code=${code} signal=${signal}）`;
    failPending(exitDetail);
  });
  child.once("error", (error) => {
    exitDetail = `MCP server 无法启动: ${error.message}`;
    failPending(exitDetail);
  });

  createInterface({ input: child.stdout }).on("line", (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
  });

  const request = (method, params) =>
    new Promise((resolve, reject) => {
      if (exitDetail) {
        return reject(new Error(`${exitDetail}；server stderr:\n${stderr}`));
      }
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method} 超时；server stderr:\n${stderr}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  const stop = async () => {
    if (exitDetail) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.stdin.end();
    const killer = setTimeout(() => child.kill(), 2000);
    await exited;
    clearTimeout(killer);
  };

  try {
    if (discoverProbe) {
      // 新版协议的客户端会先发 server/discover 探测，旧版服务端要立刻回 JSON-RPC 错误
      const probe = await request("server/discover", {});
      assert.equal(probe.error?.code, -32601, `server/discover 探测应答不对: ${JSON.stringify(probe)}`);
    }
    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "contract-test", version: "0.0.0" },
    });
  } catch (error) {
    await stop();
    throw error;
  }
  if (sendInitialized) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  const callTool = async (name, args) => {
    const response = await request("tools/call", { name, arguments: args });
    assert.equal(response.error, undefined, `${name} 返回协议错误: ${JSON.stringify(response.error)}`);
    const text = response.result.content[0].text;
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      // 部分工具直接返回文本
    }
    return { isError: response.result.isError === true, text, json };
  };

  return { callTool, request, writeRaw: (text) => child.stdin.write(`${text}\n`), stop };
}

/** 超时保护：SSE 那边没有响应时不能让整个测试进程挂死 */
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    }),
  ]);
}

/** 找一个当前空闲的 TCP 端口给 SSE 服务用 */
async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * 最小化的旧版 SSE 客户端：GET /sse 拿 endpoint 事件，之后把 JSON-RPC 消息 POST 到 endpoint，
 * 响应从 SSE 的 message 事件回来。
 */
async function startSseClient(port) {
  const events = [];
  const waiters = [];
  let buffer = "";

  const response = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/sse",
      headers: { Accept: "text/event-stream" },
    });
    req.on("response", resolve);
    req.on("error", reject);
    req.end();
  });
  assert.match(String(response.headers["content-type"]), /^text\/event-stream/);
  response.setEncoding("utf8");
  response.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const event = /event: (\S+)/.exec(frame)?.[1];
      const data = /data: (.*)/.exec(frame)?.[1];
      // keep-alive 注释帧（以 : 开头）没有 event，跳过
      if (!event || data === undefined) continue;
      const delivered = { event, data };
      const waiter = waiters.shift();
      if (waiter) waiter(delivered);
      else events.push(delivered);
    }
  });

  const next = () =>
    withTimeout(
      events.length ? Promise.resolve(events.shift()) : new Promise((resolve) => waiters.push(resolve)),
      15000,
      "等待 SSE 事件"
    );

  const endpoint = await next();
  assert.equal(endpoint.event, "endpoint");
  assert.match(endpoint.data, /^\/messages\?sessionId=[0-9a-f]{32}$/);

  const post = (message) =>
    new Promise((resolve, reject) => {
      const body = JSON.stringify(message);
      const req = httpRequest(
        {
          host: "127.0.0.1",
          port,
          path: endpoint.data,
          method: "POST",
          headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        }
      );
      req.on("error", reject);
      req.end(body);
    });

  let nextId = 1;
  return {
    notify: (method) => post({ jsonrpc: "2.0", method }),
    async request(method, params) {
      const id = nextId++;
      assert.equal(await post({ jsonrpc: "2.0", id, method, params }), 202);
      for (;;) {
        const message = JSON.parse((await next()).data);
        if (message.id === id) {
          assert.equal(message.error, undefined, `${method} 返回协议错误: ${JSON.stringify(message.error)}`);
          return message;
        }
      }
    },
    close: () => response.destroy(),
  };
}

const built = existsSync(serverBinary);

test(
  "MCP server → 应用 API 请求契约",
  { skip: built ? false : "iTerminal 还没构建：先 cargo build --manifest-path src-tauri/Cargo.toml" },
  async (t) => {
    const api = await startMockApi();
    // 清理钩子先于可能失败的步骤挂上，否则一步失败就留下监听中的端口，测试进程退不出去
    t.after(() => api.close());
    const mcp = await startMcp({
      ITERMINAL_API_BASE: api.baseUrl,
      ITERMINAL_MCP_TRANSPORT: "stdio",
    });
    t.after(() => mcp.stop());

    const postsTo = (path) => api.requests.filter((r) => r.method === "POST" && r.path === path);

    await t.test("tools/list：37 个工具，名称唯一且都带 iter_ 前缀", async () => {
      const { result } = await mcp.request("tools/list", {});
      assert.equal(result.tools.length, 37, "工具数量变了要同步这里和设置页的工具清单");
      assert.equal(new Set(result.tools.map((tool) => tool.name)).size, 37);
      for (const tool of result.tools) {
        assert.match(tool.name, /^iter_/);
        assert.equal(tool.inputSchema.type, "object", `${tool.name} 的入参 schema 必须是 object`);
        assert.ok(tool.description?.length > 0, `${tool.name} 缺少说明`);
      }
    });

    await t.test("prompts/list 与 resources/list", async () => {
      const prompts = await mcp.request("prompts/list", {});
      assert.deepEqual(prompts.result.prompts.map((p) => p.name), [
        "troubleshoot-high-cpu", "check-disk-space", "analyze-logs", "check-network", "security-audit",
      ]);
      api.reset();
      const resources = await mcp.request("resources/list", {});
      assert.deepEqual(resources.result.resources, []);
      assert.deepEqual(api.requests.map((r) => `${r.method} ${r.path}`), ["GET /api/connections"]);
    });

    await t.test("iter_quick_connect 不带 acceptHostKey：空请求体也能进到处理函数", async () => {
      api.reset();
      const id = "11111111-1111-4111-8111-111111111111";
      const result = await mcp.callTool("iter_quick_connect", { id });
      assert.equal(result.json?.success, true, result.text);
      assert.deepEqual(
        postsTo(`/api/saved-connections/${id}/connect`).map((r) => r.body),
        [""],
      );
    });

    await t.test("iter_quick_connect 按名称连接：acceptHostKey 用下划线字段名发出", async () => {
      api.reset();
      const result = await mcp.callTool("iter_quick_connect", { id: "web", acceptHostKey: true });
      assert.equal(result.json?.success, true, result.text);
      assert.deepEqual(
        postsTo("/api/saved-connections/conn-1/connect").map((r) => r.json),
        [{ accept_host_key: true }],
      );
    });

    await t.test("iter_connect：各连接参数按应用 API 的字段名发出", async () => {
      api.reset();
      const result = await mcp.callTool("iter_connect", {
        id: "c-1",
        host: "10.0.0.1",
        port: 2222,
        username: "root",
        password: "pw",
        acceptHostKey: true,
        keyFile: "/tmp/key",
        keyPassphrase: "pp",
        authMethod: "publickey",
        jumpHostId: "jump-1",
        authAnswers: ["123456"],
      });
      assert.equal(result.json?.success, true, result.text);
      assert.deepEqual(
        postsTo("/api/connections").map((r) => r.json),
        [
          {
            id: "c-1",
            host: "10.0.0.1",
            port: 2222,
            username: "root",
            password: "pw",
            accept_host_key: true,
            key_file: "/tmp/key",
            key_passphrase: "pp",
            auth_method: "publickey",
            jump_host_id: "jump-1",
            auth_answers: ["123456"],
          },
        ],
      );
    });

    await t.test("iter_test_connection：acceptHostKey 用下划线字段名发出", async () => {
      api.reset();
      const result = await mcp.callTool("iter_test_connection", {
        host: "10.0.0.1",
        username: "root",
        password: "pw",
        acceptHostKey: true,
      });
      assert.equal(result.json?.success, true, result.text);
      const [body] = postsTo("/api/connections/test").map((r) => r.json);
      assert.match(body.id, /^test-\d+$/);
      assert.deepEqual(body, {
        id: body.id,
        host: "10.0.0.1",
        port: 22,
        username: "root",
        password: "pw",
        accept_host_key: true,
        key_file: null,
        key_passphrase: null,
        auth_method: null,
        jump_host_id: null,
        auth_answers: null,
      });
    });

    await t.test("iter_save_connection：autoConnect / acceptHostKey 用下划线字段名发出", async () => {
      api.reset();
      const result = await mcp.callTool("iter_save_connection", {
        name: "app",
        host: "10.0.0.2",
        username: "root",
        autoConnect: true,
        acceptHostKey: true,
      });
      assert.equal(result.json?.success, true, result.text);
      assert.deepEqual(
        postsTo("/api/saved-connections").map((r) => r.json),
        [
          {
            name: "app",
            host: "10.0.0.2",
            username: "root",
            key_file: null,
            key_passphrase: null,
            auth_method: null,
            jump_host_id: null,
            color: null,
            auto_connect: true,
            accept_host_key: true,
          },
        ],
      );
    });

    await t.test("iter_save_connection：颜色标记原样带给应用", async () => {
      api.reset();
      const result = await mcp.callTool("iter_save_connection", {
        name: "app",
        host: "10.0.0.2",
        username: "root",
        color: "red",
      });
      assert.equal(result.json?.success, true, result.text);
      assert.deepEqual(
        postsTo("/api/saved-connections").map((r) => r.json.color),
        ["red"],
      );
    });

    await t.test("iter_batch_exec：acceptHostKey 用下划线字段名发出", async () => {
      api.reset();
      await mcp.callTool("iter_batch_exec", { ids: ["conn-1"], command: "uptime", acceptHostKey: true });
      assert.deepEqual(
        postsTo("/api/batch-exec").map((r) => r.json),
        [{ ids: ["conn-1"], command: "uptime", accept_host_key: true }],
      );
    });

    await t.test("主机密钥未信任：返回指纹和带 acceptHostKey 重试的指引", async () => {
      api.reset();
      api.overrides[QUICK_CONNECT] = (req, res) =>
        sendJson(
          res,
          400,
          errorBody(
            'HOST_KEY_CHALLENGE:{"kind":"unknown","host":"10.0.0.1","port":22,"presented":{"key_type":"ssh-ed25519","key":"AAAA","fingerprint":"SHA256:abc"}}',
          ),
        );
      const result = await mcp.callTool("iter_quick_connect", { id: "web" });
      assert.equal(result.json?.success, false);
      assert.equal(result.json?.host_key, "unknown");
      assert.match(result.json?.error ?? "", /尚未信任 10\.0\.0\.1:22/);
      assert.match(result.json?.error ?? "", /acceptHostKey: true/);
    });

    await t.test("主机密钥已变化：指引改为用 iter_trust_host_key 带新指纹信任", async () => {
      api.reset();
      api.overrides["POST /api/connections"] = (req, res) =>
        sendJson(
          res,
          400,
          errorBody(
            'HOST_KEY_CHALLENGE:{"kind":"changed","host":"10.0.0.1","port":22,"presented":{"key_type":"ssh-ed25519","key":"AAAANEW","fingerprint":"SHA256:new"},"trusted":{"key_type":"ssh-ed25519","key":"AAAAOLD","fingerprint":"SHA256:old"}}',
          ),
        );
      const result = await mcp.callTool("iter_connect", {
        id: "c-1",
        host: "10.0.0.1",
        username: "root",
        password: "pw",
        acceptHostKey: true,
      });
      assert.equal(result.json?.host_key, "changed");
      assert.match(result.json?.error ?? "", /原 ssh-ed25519 SHA256:old/);
      assert.match(result.json?.error ?? "", /iter_trust_host_key/);
    });

    await t.test("iter_trust_host_key 按已保存连接：用它的地址和端口发起信任", async () => {
      api.reset();
      const result = await mcp.callTool("iter_trust_host_key", { id: "web" });
      assert.match(result.text, /已信任 10\.0\.0\.1:22 的主机密钥（ssh-ed25519，指纹 SHA256:abc）/);
      assert.deepEqual(
        postsTo("/api/known-hosts/trust").map((r) => r.json),
        [{ host: "10.0.0.1", port: 22, fingerprint: null }],
      );
    });

    await t.test("iter_trust_host_key 直接给主机和指纹", async () => {
      api.reset();
      const result = await mcp.callTool("iter_trust_host_key", {
        host: "10.0.0.9",
        port: 2222,
        fingerprint: " SHA256:abc ",
      });
      assert.match(result.text, /已信任 10\.0\.0\.9:2222/);
      assert.deepEqual(
        postsTo("/api/known-hosts/trust").map((r) => r.json),
        [{ host: "10.0.0.9", port: 2222, fingerprint: "SHA256:abc" }],
      );
    });

    await t.test("iter_trust_host_key 被拒：原因原样带回（如指纹不一致）", async () => {
      api.reset();
      api.overrides["POST /api/known-hosts/trust"] = (req, res) =>
        sendJson(res, 400, errorBody("10.0.0.1:22 的主机密钥指纹不一致：服务器现在是 ssh-ed25519 SHA256:abc"));
      const result = await mcp.callTool("iter_trust_host_key", { id: "web", fingerprint: "SHA256:zzz" });
      assert.equal(result.json?.success, false);
      assert.match(result.json?.error ?? "", /指纹不一致/);
    });

    await t.test("请求被应用拒在处理函数之前：纯文本原因要带给调用方", async () => {
      api.reset();
      api.overrides["POST /api/batch-exec"] = (req, res) =>
        sendText(res, 400, "Failed to parse the request body as JSON: unexpected token");
      const result = await mcp.callTool("iter_batch_exec", { ids: ["conn-1"], command: "uptime" });
      assert.equal(result.json?.success, false);
      assert.match(result.json?.error ?? "", /^HTTP 400: .*unexpected token/);
    });

    await t.test("未知工具与缺少必填参数：isError 带回原因，不发请求", async () => {
      api.reset();
      const unknown = await mcp.callTool("iter_nope", {});
      assert.equal(unknown.isError, true);
      assert.equal(unknown.text, "未知工具: iter_nope");
      const missing = await mcp.callTool("iter_exec", { id: "c-1" });
      assert.equal(missing.isError, true);
      assert.equal(missing.text, "错误: 缺少必填参数: command");
      assert.deepEqual(api.requests, []);
    });

    await t.test("客户端省略 notifications/initialized、或发来坏行：连接不断，照常可用", async () => {
      // 协议库默认把「初始化后的第一条不是 initialized 通知」当成初始化失败并结束会话；
      // 原来的 Node 实现不强制这一步，精简客户端会省略它，这里必须同样宽容
      const lenient = await startMcp({ ITERMINAL_API_BASE: api.baseUrl, ITERMINAL_MCP_TRANSPORT: "stdio" }, { sendInitialized: false });
      t.after(() => lenient.stop());
      api.reset();
      const before = await lenient.callTool("iter_status", {});
      assert.equal(before.json?.success, true, before.text);

      // 坏行只应答 -32700（id 为 null，不属于任何挂起的请求），之后的 ping 和工具调用照常
      lenient.writeRaw("{this is not json");
      assert.deepEqual((await lenient.request("ping", {})).result, {});
      const after = await lenient.callTool("iter_status", {});
      assert.equal(after.json?.success, true, after.text);
      assert.deepEqual(
        api.requests.map((r) => `${r.method} ${r.path}`),
        ["GET /api/status", "GET /api/status"],
      );
    });

    await t.test("新版协议先发 server/discover 探测：立刻回 -32601，同一连接随后照常 initialize", async () => {
      const probed = await startMcp(
        { ITERMINAL_API_BASE: api.baseUrl, ITERMINAL_MCP_TRANSPORT: "stdio" },
        { discoverProbe: true },
      );
      t.after(() => probed.stop());
      api.reset();
      const status = await probed.callTool("iter_status", {});
      assert.equal(status.json?.success, true, status.text);
    });
  },
);

test(
  "原生 MCP：SSE 传输（--mcp-sse）",
  { skip: built ? false : "iTerminal 还没构建：先 cargo build --manifest-path src-tauri/Cargo.toml" },
  async (t) => {
    const api = await startMockApi();
    t.after(() => api.close());
    const port = await freePort();
    const child = spawn(serverBinary, ["--mcp-sse", "--port", String(port)], {
      env: { ...process.env, ITERMINAL_API_BASE: api.baseUrl },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    t.after(() => child.kill());

    const deadline = Date.now() + 15000;
    while (!stderr.includes("running") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.match(stderr, /running on http:\/\/127\.0\.0\.1:\d+\/sse/);

    const client = await startSseClient(port);
    t.after(() => client.close());

    const init = await client.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "contract-test-sse", version: "0.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "iterminal-mcp");
    await client.notify("notifications/initialized");

    const list = await client.request("tools/list", {});
    assert.equal(list.result.tools.length, 37);

    api.reset();
    const status = await client.request("tools/call", { name: "iter_status", arguments: {} });
    assert.notEqual(status.result.isError, true);
    assert.equal(JSON.parse(status.result.content[0].text).success, true);
    assert.deepEqual(api.requests.map((r) => `${r.method} ${r.path}`), ["GET /api/status"]);
  },
);

test(
  "原生 MCP：应用连不上时报可读的提示",
  { skip: built ? false : "iTerminal 还没构建：先 cargo build --manifest-path src-tauri/Cargo.toml" },
  async (t) => {
    // ITERMINAL_API_BASE 指向的是假应用：真实运行时连不上会在后台拉起 iTerminal（mcp/autostart.rs），
    // 指定了别的端点就不拉——测试里绝不能把真正的应用拉起来
    const api = await startMockApi();
    await api.close();
    const mcp = await startMcp({ ITERMINAL_API_BASE: api.baseUrl, ITERMINAL_MCP_TRANSPORT: "stdio" });
    t.after(() => mcp.stop());

    const result = await mcp.callTool("iter_status", {});
    assert.equal(result.json?.success, false);
    assert.match(result.json?.error ?? "", /连不上 iTerminal/);
    assert.doesNotMatch(result.json?.error ?? "", /os error|error sending request/, "原始的连接错误不该直接给调用方");

    // 资源列举同样连不上，但它是列举不是报错：照常返回空列表
    const resources = await mcp.request("resources/list", {});
    assert.deepEqual(resources.result.resources, []);
  },
);
