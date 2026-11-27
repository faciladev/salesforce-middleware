/** A fetch that answers from a script and records what was asked. */
export interface Seen { url: string; method: string; headers: Record<string, string>; body: string | undefined }

export type Answer = Response | Error | "hang" | ((req: Seen) => Response);

export function fakeFetch(answers: Answer[] = []) {
  const seen: Seen[] = [];
  const fn = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const req: Seen = {
      url: String(input), method: init.method ?? "GET",
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body: init.body as string | undefined,
    };
    seen.push(req);
    const a = answers.shift() ?? new Response("{}", { status: 200 });
    if (a === "hang") {
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a(req) : a;
  }) as typeof fetch;
  return { fetch: fn, seen };
}

export const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
