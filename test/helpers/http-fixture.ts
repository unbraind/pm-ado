/** Actual loopback HTTP binding shared by fixture servers. */
import assert from "node:assert/strict";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";

/** Bind an existing fixture server and certify its TCP address without changing its ownership. */
export async function listenOnLoopback(server: Server): Promise<AddressInfo> {
  await new Promise<void>((done, fail) => {
    const onError = (error: Error) => fail(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      done();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return address;
}

/** Wait for the HTTP fixture to close any open connections during teardown. */
export function closeServer(server: Server): Promise<void> {
  return new Promise<void>((done) => { server.close(() => done()); });
}

/** Read the actual byte body, leaving empty-body and JSON rules to each fixture. */
export async function readRequestBody(request: AsyncIterable<Buffer>): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length ? Buffer.concat(chunks).toString() : undefined;
}

/** Start the fixture and register teardown before any later setup can fail. */
export async function serveOnLoopback(t: Pick<TestContext, "after">, server: Server): Promise<AddressInfo> {
  const address = await listenOnLoopback(server);
  t.after(() => closeServer(server));
  return address;
}

/** Write the mock service response without changing its status or body. */
export function writeJsonResponse(response: ServerResponse, result: { status: number; body: string }): void {
  response.writeHead(result.status, { "Content-Type": "application/json" });
  response.end(result.body);
}
