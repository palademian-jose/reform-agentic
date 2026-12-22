import type { ConsoleMessage, Page, Request, Response } from "playwright";

export interface SeenRequest {
  method: string;
  url: string;
  /** The answer's status, `held` when Reform kept it from going out, or `failed` when nothing answered. */
  outcome: number | "held" | "failed";
}

/** GraphQL reads arrive as a POST too, and holding those would leave the app empty. */
function onlyReads(request: Request) {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method())) return true;
  try {
    const body = request.postDataJSON() as { query?: unknown } | null;
    return typeof body?.query === "string" && /^\s*(query\b|\{)/.test(body.query) && !/\bmutation\b/.test(body.query);
  } catch {
    return false;
  }
}

/** Records what a page does, so that a test or an exploration can say what went wrong. */
export function watchPage(page: Page) {
  const consoleErrors: string[] = [];
  const uncaughtErrors: string[] = [];
  const requests: SeenRequest[] = [];
  const held = new WeakSet<Request>();
  const open = new Set<Request>();
  let lastChange = Date.now();

  const done = (request: Request) => {
    open.delete(request);
    lastChange = Date.now();
  };

  page.on("console", (message: ConsoleMessage) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error: Error) => {
    uncaughtErrors.push(`Uncaught ${error.stack || `${error.name}: ${error.message}`}`);
  });
  page.on("request", (request: Request) => {
    // These stay open for as long as the page does.
    if (["eventsource", "websocket"].includes(request.resourceType())) return;
    open.add(request);
    lastChange = Date.now();
  });
  page.on("requestfinished", done);
  page.on("requestfailed", (request: Request) => {
    done(request);
    const reason = request.failure()?.errorText ?? "";
    // The browser drops open requests when it leaves a page. That isn't a fault.
    if (held.has(request) || /ERR_ABORTED/.test(reason)) return;
    requests.push({ method: request.method(), url: request.url(), outcome: "failed" });
  });
  page.on("response", (response: Response) => {
    const request = response.request();
    if (held.has(request) || response.url().endsWith("/favicon.ico")) return;
    requests.push({ method: request.method(), url: response.url(), outcome: response.status() });
  });

  return {
    consoleErrors,
    uncaughtErrors,
    requests,

    /** Keeps every request that could change data from leaving the browser, from this page and any tab it opens. */
    async holdChanges() {
      await page.context().route("**/*", async (route) => {
        const request = route.request();
        if (onlyReads(request)) {
          await route.fallback();
          return;
        }
        held.add(request);
        done(request);
        requests.push({ method: request.method(), url: request.url(), outcome: "held" });
        // An empty answer leaves the browser on the page it is on.
        if (request.isNavigationRequest()) await route.fulfill({ status: 204 });
        else await route.abort("blockedbyclient");
      });
    },

    /** Waits until nothing has loaded for a moment, or until `longest` has passed. A page that is on its way gets longer. */
    async quiet(longest = 3000) {
      const start = Date.now();
      lastChange = Math.max(lastChange, start);
      const isLeaving = () => [...open].some((request) => request.isNavigationRequest());
      while (Date.now() - start < (isLeaving() ? 20_000 : longest)) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        if (open.size === 0 && Date.now() - lastChange >= 200) return;
      }
    },
  };
}

export type PageWatch = ReturnType<typeof watchPage>;

export function describeRequest({ method, url, outcome }: SeenRequest) {
  return outcome === "failed" ? `${method} ${url} got no answer` : `${method} ${url} answered ${outcome}`;
}

/** The requests that failed, whatever the reason. */
export function failedRequests(requests: SeenRequest[]) {
  return requests.filter(({ outcome }) => outcome === "failed" || (typeof outcome === "number" && outcome >= 400));
}
