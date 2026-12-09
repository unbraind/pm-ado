/** Bound preview requests to one timeout and refuse all HTTP redirects. */
export async function previewTransport(method: string, url: string, body: string | undefined, headers: Readonly<Record<string, string>>) {
  const response = await fetch(url, { method, body, headers, redirect: "error", signal: AbortSignal.timeout(30_000) });
  return { status: response.status, body: await response.text() };
}
