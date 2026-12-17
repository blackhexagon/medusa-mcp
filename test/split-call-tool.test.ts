// MCP_SPLIT_CALL_TOOL: separate read and write tools.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { MedusaClient } from "../src/medusa/client.js";
import { Catalog, loadSpec } from "../src/spec/catalog.js";
import { buildTools, type ToolDefinition } from "../src/tools/index.js";

let medusa: Server;
let baseUrl: string;
const seen: string[] = [];

function toolsFor(env: Record<string, string> = {}) {
  const config = loadConfig({
    MEDUSA_BASE_URL: baseUrl,
    MEDUSA_API_KEY: "sk_test_123",
    MCP_AUTH_TOKENS: "test-token-0123456789abcdef",
    MEDUSA_ALLOW_RAW_REQUESTS: "false",
    MCP_SPLIT_CALL_TOOL: "true",
    ...env,
  });
  const catalog = new Catalog(loadSpec(config), config);
  const tools = buildTools({ config, catalog, client: new MedusaClient(config) });
  return new Map<string, ToolDefinition>(tools.map((t) => [t.tool.name, t]));
}

const text = (r: any) => r.content.map((c: any) => c.text).join("\n");
const signal = new AbortController().signal;

before(async () => {
  medusa = createServer((req, res) => {
    seen.push(`${req.method} ${req.url?.split("?")[0]}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => medusa.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(medusa.address() as AddressInfo).port}`;
});

after(() => medusa.close());

describe("MCP_SPLIT_CALL_TOOL", () => {
  it("replaces medusa_call_operation with a read and a write tool", () => {
    const tools = toolsFor();
    assert.equal(tools.has("medusa_call_operation"), false);
    assert.equal(tools.get("medusa_read_operation")?.tool.annotations?.readOnlyHint, true);
    assert.equal(tools.get("medusa_write_operation")?.tool.annotations?.destructiveHint, true);
    assert.equal(tools.get("medusa_read_operation")?.tool.inputSchema.properties?.body, undefined);
    for (const t of tools.values()) assert.doesNotMatch(t.tool.description ?? "", /medusa_call_operation/);
  });

  it("read tool runs GET and rejects write operations", async () => {
    const read = toolsFor().get("medusa_read_operation")!;
    seen.length = 0;
    const ok = await read.handler({ operation_id: "GetOrders", query: { limit: 1 } }, signal);
    assert.equal(ok.isError, undefined);
    assert.deepEqual(seen, ["GET /admin/orders"]);

    for (const operation_id of ["PostOrdersIdCancel", "DeleteProductsId", "PostReturns"]) {
      const res = await read.handler({ operation_id, path_params: { id: "x" }, body: {} }, signal);
      assert.equal(res.isError, true, operation_id);
      assert.match(text(res), /medusa_write_operation/);
    }
    assert.deepEqual(seen, ["GET /admin/orders"], "no write request reached Medusa");
  });

  it("write tool runs POST and rejects GET", async () => {
    const write = toolsFor().get("medusa_write_operation")!;
    seen.length = 0;
    const res = await write.handler({ operation_id: "GetOrders" }, signal);
    assert.equal(res.isError, true);
    assert.match(text(res), /medusa_read_operation/);
    assert.deepEqual(seen, []);

    const ok = await write.handler({ operation_id: "PostOrdersIdCancel", path_params: { id: "order_1" } }, signal);
    assert.equal(ok.isError, undefined, text(ok));
    assert.deepEqual(seen, ["POST /admin/orders/order_1/cancel"]);
  });

  it("unknown operation keeps the normal error", async () => {
    const res = await toolsFor().get("medusa_read_operation")!.handler({ operation_id: "Bestaatniet" }, signal);
    assert.equal(res.isError, true);
    assert.match(text(res), /Unknown or disabled operation/);
  });

  it("raw requests are checked by method too", async () => {
    const tools = toolsFor({ MEDUSA_ALLOW_RAW_REQUESTS: "true" });
    seen.length = 0;
    const res = await tools.get("medusa_read_operation")!.handler({ method: "post", path: "/admin/custom" }, signal);
    assert.equal(res.isError, true);
    assert.deepEqual((tools.get("medusa_read_operation")!.tool.inputSchema.properties as any).method.enum, ["GET"]);
    assert.deepEqual(seen, []);
  });

  it("MEDUSA_READ_ONLY=true exposes only the read tool", () => {
    const tools = toolsFor({ MEDUSA_READ_ONLY: "true" });
    assert.ok(tools.has("medusa_read_operation"));
    assert.equal(tools.has("medusa_write_operation"), false);
  });
});

describe("MCP_SPLIT_CALL_TOOL off (default)", () => {
  it("keeps medusa_call_operation", () => {
    const tools = toolsFor({ MCP_SPLIT_CALL_TOOL: "false" });
    assert.ok(tools.has("medusa_call_operation"));
    assert.equal(tools.has("medusa_read_operation"), false);
  });
});
