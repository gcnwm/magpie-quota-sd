import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import { describe, it } from "node:test";
import { parseGatewayBase, readQuotas } from "../src/quota";

function findNonLoopbackIPv4(): string | undefined {
	for (const addrs of Object.values(os.networkInterfaces())) {
		for (const addr of addrs ?? []) {
			if (addr.family === "IPv4" && !addr.internal) return addr.address;
		}
	}
	return undefined;
}

describe("parseGatewayBase", () => {
	it("allows loopback http:// URLs and normalizes trailing slash and /v1", () => {
		assert.deepEqual(parseGatewayBase(""), { base: "http://127.0.0.1:3425" });
		assert.deepEqual(parseGatewayBase("   "), { base: "http://127.0.0.1:3425" });
		assert.deepEqual(parseGatewayBase("http://127.0.0.1:3425/"), { base: "http://127.0.0.1:3425" });
		assert.deepEqual(parseGatewayBase("http://127.0.0.1:3425/v1/"), { base: "http://127.0.0.1:3425" });
		assert.deepEqual(parseGatewayBase("http://localhost:3425"), { base: "http://localhost:3425" });
		assert.deepEqual(parseGatewayBase("http://LOCALHOST:3425/v1"), { base: "http://localhost:3425" });
		assert.deepEqual(parseGatewayBase("http://localhost.:3425/"), { base: "http://localhost.:3425" });
		assert.deepEqual(parseGatewayBase("http://[::1]:3425/v1/"), { base: "http://[::1]:3425" });
	});

	it("allows remote https:// URLs and strips trailing slash and /v1", () => {
		assert.deepEqual(parseGatewayBase("https://magpie.example.com"), { base: "https://magpie.example.com" });
		assert.deepEqual(parseGatewayBase("https://magpie.example.com:8443/prefix/v1/"), {
			base: "https://magpie.example.com:8443/prefix",
		});
	});

	it("rejects remote http:// URLs", () => {
		for (const url of [
			"http://192.168.0.2:3425",
			"http://magpie.example.com:3425",
			"http://127.0.0.1.evil.com:3425",
			"http://localhost.evil.com:3425",
			"http://0.0.0.0:3425",
		]) {
			const res = parseGatewayBase(url);
			assert.ok("error" in res, `expected error for ${url}`);
			assert.equal(res.error, "HTTPS required for remote gateway");
		}
	});

	it("rejects non-HTTP(S) schemes", () => {
		for (const url of ["file:///etc/passwd", "ftp://127.0.0.1:3425", "javascript:alert(1)"]) {
			const res = parseGatewayBase(url);
			assert.ok("error" in res, `expected error for ${url}`);
			assert.equal(res.error, "Unsupported gateway scheme");
		}
	});

	it("rejects embedded credentials", () => {
		for (const url of ["https://user:pass@magpie.example.com", "http://user@127.0.0.1:3425"]) {
			const res = parseGatewayBase(url);
			assert.ok("error" in res, `expected error for ${url}`);
			assert.equal(res.error, "Gateway URL must not contain credentials");
		}
	});

	it("returns a clean error for malformed URLs", () => {
		for (const url of ["not a url", "://bad"]) {
			const res = parseGatewayBase(url);
			assert.ok("error" in res, `expected error for ${url}`);
			assert.equal(res.error, "Invalid gateway URL");
		}
	});
});

describe("readQuotas transport security", () => {
	it("fetches loopback http://127.0.0.1, http://localhost, and remote https:// with redirect: error", async () => {
		const origFetch = globalThis.fetch;
		const calls: { url: string; init?: RequestInit }[] = [];
		globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			calls.push({ url: String(input), init });
			return new Response(JSON.stringify({ data: [] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;

		try {
			const r1 = await readQuotas({ url: "http://127.0.0.1:4901" });
			assert.equal(r1.error, undefined);
			assert.deepEqual(r1.data, []);

			const r2 = await readQuotas({ url: "http://localhost:4902" });
			assert.equal(r2.error, undefined);

			const r3 = await readQuotas({ url: "https://magpie.example.com/v1/", key: "secret-key" });
			assert.equal(r3.error, undefined);

			assert.equal(calls.length, 3);
			assert.equal(calls[0].url, "http://127.0.0.1:4901/v1/magpie/quotas?kept=1");
			assert.equal(calls[0].init?.redirect, "error");
			assert.equal(calls[1].url, "http://localhost:4902/v1/magpie/quotas?kept=1");
			assert.equal(calls[1].init?.redirect, "error");
			assert.equal(calls[2].url, "https://magpie.example.com/v1/magpie/quotas?kept=1");
			assert.equal(calls[2].init?.redirect, "error");
			assert.equal((calls[2].init?.headers as Record<string, string>).authorization, "Bearer secret-key");
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("returns a clean error without calling fetch for remote http://, non-HTTP schemes, or malformed URLs", async () => {
		const origFetch = globalThis.fetch;
		let fetchCalls = 0;
		globalThis.fetch = (async () => {
			fetchCalls++;
			return new Response(JSON.stringify({ data: [] }), { status: 200 });
		}) as typeof fetch;

		try {
			const remoteHttp = await readQuotas({ url: "http://192.168.0.2:3425", key: "INERT_BEARER_MARKER_0000" });
			assert.equal(remoteHttp.error, "HTTPS required for remote gateway");
			assert.equal(remoteHttp.data, undefined);

			const fileScheme = await readQuotas({ url: "file:///etc/passwd", key: "k" });
			assert.equal(fileScheme.error, "Unsupported gateway scheme");

			const ftpScheme = await readQuotas({ url: "ftp://example.com" });
			assert.equal(ftpScheme.error, "Unsupported gateway scheme");

			const invalid = await readQuotas({ url: "not a valid url" });
			assert.equal(invalid.error, "Invalid gateway URL");

			assert.equal(fetchCalls, 0, "fetch must never be invoked for rejected gateway URLs");
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it("blocks 302 redirects and never contacts the redirect target", async () => {
		let targetHits = 0;
		const targetServer = http.createServer((_req, res) => {
			targetHits++;
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [] }));
		});
		await new Promise<void>((resolve) => targetServer.listen(0, "127.0.0.1", resolve));
		const targetPort = (targetServer.address() as { port: number }).port;

		const redirectServer = http.createServer((_req, res) => {
			res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/stolen` });
			res.end();
		});
		await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
		const redirectPort = (redirectServer.address() as { port: number }).port;

		try {
			const result = await readQuotas({
				url: `http://127.0.0.1:${redirectPort}`,
				key: "INERT_BEARER_MARKER_0000",
			});
			assert.equal(result.error, "Redirect blocked");
			assert.equal(result.data, undefined);
			assert.equal(targetHits, 0, "redirect target must never be contacted");
		} finally {
			await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
			await new Promise<void>((resolve) => targetServer.close(() => resolve()));
		}
	});

	it("never transmits Authorization: Bearer to a non-loopback HTTP listener", async () => {
		const nonLoopbackIp = findNonLoopbackIPv4();
		assert.ok(nonLoopbackIp, "expected a non-loopback IPv4 interface in the test environment");

		const receivedAuthHeaders: (string | undefined)[] = [];
		const server = http.createServer((req, res) => {
			receivedAuthHeaders.push(req.headers.authorization);
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ data: [] }));
		});
		await new Promise<void>((resolve) => server.listen(0, nonLoopbackIp, resolve));
		const port = (server.address() as { port: number }).port;

		try {
			const result = await readQuotas({
				url: `http://${nonLoopbackIp}:${port}`,
				key: "INERT_BEARER_MARKER_0000",
			});
			assert.equal(result.error, "HTTPS required for remote gateway");
			assert.equal(result.data, undefined);
			assert.equal(receivedAuthHeaders.length, 0, "listener must receive zero requests over plaintext HTTP");
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
