import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { EventEmitter } from "node:events";
import https from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { test } from "node:test";
import { importWebsite, WebsiteImportError } from "../services/agent-preview/website-import";

test("website snapshots use a pinned public address, bounded reads and no active content", async t => {
  const page = "https://docs.example.test/help";
  let addresses = ["93.184.216.34"];
  let content = "<head><title>Title</title></head><h1>Contact &amp; support</h1>" +
    "<script>alert('test')</script><style>hidden</style><!-- ignore -->" +
    "<p data-x='>'>Call <b>123</b> &#x26; ask for &#65;.</p>";
  let statusCode = 200;
  const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
  const requests: https.RequestOptions[] = [];
  let slow = false;
  t.mock.method(dns, "lookup", async () => {
    if (slow) return new Promise(() => {});
    return addresses.map(address => ({ address, family: isIP(address) }));
  });
  t.mock.method(https, "get", (_url: URL, options: https.RequestOptions, receive: (response: Readable) => void) => {
    requests.push(options);
    const stream = Readable.from([Buffer.from(content)]);
    receive(Object.assign(stream, { statusCode, headers }));
    return new EventEmitter();
  });
  const reject = async (url: string, status: number) => {
    await assert.rejects(importWebsite(url), error => error instanceof WebsiteImportError && error.status === status);
  };

  for (const url of [
    "file:///etc/hosts", "http://docs.example.test", "https://admin:password@example.test",
    "https://example.test:8080", "https://localhost", "https://127.1", "https://0x7f000001",
    "https://[::1]", "https://[::ffff:127.0.0.1]", "https://169.254.169.254", "https://168.63.129.16",
  ]) await reject(url, 400);
  for (const invalid of ["0.0.0.0", "10.1.1.1", "172.16.3.1", "192.168.0.1", "100.64.0.1",
    "::1", "fe80::123", "fd00::abc", "::ffff:127.0.0.1", "2001:db8::1", "2002:7f00:1::"]) {
    addresses = ["93.184.216.34", invalid];
    await reject(page, 400);
  }
  assert.equal(requests.length, 0);

  addresses = ["93.184.216.34"];
  assert.deepEqual(await importWebsite(page + "#help"), {
    url: page, content: "Contact & support\nCall 123 & ask for A.",
  });
  addresses = ["127.0.0.1"];
  assert.equal(requests.length, 1);
  assert.equal(requests[0].agent, false);
  assert.ok(requests[0].lookup);
  requests[0].lookup("docs.example.test", {}, (error, address) => {
    assert.ifError(error);
    assert.equal(address, "93.184.216.34");
  });
  addresses = ["2606:4700:4700::1111"];
  statusCode = 302;
  headers.location = "https://127.0.0.1";
  await reject(page, 400);
  assert.equal(requests.length, 2);
  statusCode = 200;
  headers["content-type"] = "application/octet-stream";
  await reject(page, 400);
  headers["content-type"] = "text/plain";
  content = "a".repeat(31_000);
  assert.equal((await importWebsite(page)).content.length, 30_000);
  headers["content-length"] = "1048577";
  await reject(page, 413);
  delete headers["content-length"];
  content = "x".repeat(1_048_577);
  await reject(page, 413);
  slow = true;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timedOut = reject(page, 504);
  t.mock.timers.tick(11_000);
  await timedOut;
});
