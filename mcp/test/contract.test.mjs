#!/usr/bin/env node
/**
 * MCP server ↔ 应用 HTTP API 的请求体契约测试。
 *
 * 两边是两种语言，各自的单测都拦不住「字段名对不上」：Rust 那边 serde 默认忽略不认识的字段，
 * TS 这边发什么都没人看。2.3.3 就这样出了两个回归——
 *   1. iter_quick_connect 不带 acceptHostKey 时请求体为空，却声明了 Content-Type: application/json，
 *      被 axum 当作 JSON 解析失败拒掉（进不到处理函数）；
 *   2. 请求体里的 acceptHostKey / autoConnect 是驼峰，后端字段是 accept_host_key / auto_connect，静默失效。
 *
 * 做法：起一个假的「应用 API」，照 src-tauri/src/commands/api.rs 的行为响应（包括上面的拒绝规则），
 * 把构建出的 MCP server 当子进程跑起来，走 stdio 用 MCP 协议调工具，再核对它实际发出的每个请求。
 *
 * 运行：npm run build && npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const serverEntry = join(here, "..", "dist", "index.js");
const sdkInstalled = join(here, "..", "node_modules", "@modelcontextprotocol", "sdk", "package.json");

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
    "key_passphrase", "auth_method", "jump_host_id",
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
async function startMcp(env) {
  const child = spawn(process.execPath, [serverEntry], {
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
    await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "contract-test", version: "0.0.0" },
    });
  } catch (error) {
    await stop();
    throw error;
  }
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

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

  return { callTool, stop };
}

const built = existsSync(serverEntry) && existsSync(sdkInstalled);

test(
  "MCP server → 应用 API 请求契约",
  { skip: built ? false : "MCP server 还没构建：先 npm install && npm run build" },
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
            auto_connect: true,
            accept_host_key: true,
          },
        ],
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
  },
);
