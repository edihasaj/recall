import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeLocalRequest,
  isAllowedBrowserOrigin,
  isLoopbackAddress,
  isLoopbackHostHeader,
} from "../src/daemon/http-security.js";

describe("daemon HTTP security", () => {
  it("accepts only loopback peer addresses", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("192.168.1.10")).toBe(false);
    expect(isLoopbackAddress(undefined)).toBe(false);
  });

  it("accepts HTTP browser origins only on loopback", () => {
    expect(isAllowedBrowserOrigin("http://127.0.0.1:7891")).toBe(true);
    expect(isAllowedBrowserOrigin("http://localhost:5173")).toBe(true);
    expect(isAllowedBrowserOrigin("http://[::1]:7891")).toBe(true);
    expect(isAllowedBrowserOrigin("https://example.com")).toBe(false);
    expect(isAllowedBrowserOrigin("null")).toBe(false);
    expect(isAllowedBrowserOrigin("not a URL")).toBe(false);
  });

  it("accepts only this machine as the requested host", () => {
    for (const host of ["127.0.0.1:7890", "localhost:7890", "LOCALHOST", "[::1]:7890", "127.0.0.1"]) {
      expect(isLoopbackHostHeader(host), host).toBe(true);
    }
    for (const host of [
      undefined, "", "rebind.example:7890", "127.0.0.1.example.com:7890", "localhost.example.com",
      "example.com@127.0.0.1:7890", "127.0.0.1:7890.example.com", "[::1].example.com",
    ]) expect(isLoopbackHostHeader(host), String(host)).toBe(false);
  });
});

describe("a page that points its own domain at this machine (DNS rebinding)", () => {
  let server: Server | undefined;
  afterEach(() => { server?.close(); server = undefined; });

  async function status(headers: Record<string, string>): Promise<number | undefined> {
    server ??= createServer((req, res) => {
      if (authorizeLocalRequest(req, res)) res.end("memories");
    });
    if (!server.listening) await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    const { port } = server.address() as AddressInfo;
    return new Promise((resolve, reject) => {
      request({ host: "127.0.0.1", port, path: "/memories", headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject).end();
    });
  }

  it("is refused although it sends no Origin and comes from loopback", async () => {
    expect(await status({ host: "rebind.example:7890" })).toBe(403);
    expect(await status({ host: "localhost:7890" })).toBe(200);
    expect(await status({ host: "localhost:7890", origin: "http://localhost:7891" })).toBe(200);
    expect(await status({ host: "localhost:7890", origin: "https://evil.example" })).toBe(403);
  });
});
