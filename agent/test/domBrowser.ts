import { writeFile } from "node:fs/promises";
import inspector from "node:inspector";
import { JSDOM, VirtualConsole } from "jsdom";
import type { Browser } from "playwright";

/**
 * Stands in for Chromium where none is installed. It loads real pages over
 * HTTP and runs their scripts, but it lays nothing out, so it can't see
 * anything that depends on CSS. It covers only the calls that Reform makes.
 */
type Listener = (value: unknown) => void;
type Route = { request: () => DomRequest; fallback: () => Promise<void>; abort: () => Promise<void>; fulfill: (answer: { status: number }) => Promise<void> };
type RouteHandler = (route: Route) => Promise<void>;
type DomRequest = ReturnType<typeof describeFetch>;

interface DomContext {
  initScripts: Array<() => void>;
  routeHandler: RouteHandler | null;
}

function describeFetch(url: string, init: RequestInit | undefined, isNavigation: boolean) {
  return {
    method: () => init?.method ?? "GET",
    url: () => url,
    failure: () => ({ errorText: "failed" }),
    resourceType: () => (isNavigation ? "document" : "fetch"),
    isNavigationRequest: () => isNavigation,
    postDataJSON: () => JSON.parse(String(init?.body ?? "null")),
  };
}

// Every page shares this process, so coverage is only right while one page is open at a time.
const profiler = new inspector.Session();
profiler.connect();

function profile<Result>(method: string, params?: object) {
  return new Promise<Result>((resolve, reject) => {
    profiler.post(method, params, (error: Error | null, result?: object) => (error ? reject(error) : resolve(result as Result)));
  });
}

function isShown(element: Element) {
  const view = element.ownerDocument.defaultView!;
  for (let node: Element | null = element; node; node = node.parentElement) {
    const { display, visibility } = view.getComputedStyle(node);
    if (display === "none" || visibility === "hidden") return false;
  }
  return true;
}

/** The newest page that isn't closed. A promise that nobody handles belongs to it. */
let openPage: DomPage | null = null;
process.on("unhandledRejection", (error) => {
  if (!openPage?.reportRejection(error)) throw error;
});

class DomPage {
  #dom = new JSDOM("");
  #listeners = new Map<string, Listener[]>();
  #context: DomContext;
  #sources = new Map<string, string>();

  constructor(context: DomContext = { initScripts: [], routeHandler: null }) {
    this.#context = context;
    openPage = this;
  }

  reportRejection(error: unknown) {
    const isOurs = [...this.#sources.keys()].some((url) => (error as Error)?.stack?.includes(url));
    if (isOurs) this.#emit("pageerror", error);
    return isOurs;
  }

  context() {
    return {
      addInitScript: async (script: () => void) => void this.#context.initScripts.push(script),
      route: async (_pattern: string, handler: RouteHandler) => void (this.#context.routeHandler = handler),
    };
  }

  coverage = {
    startJSCoverage: async () => {
      await profile("Profiler.enable");
      await profile("Profiler.startPreciseCoverage", { callCount: true, detailed: false });
      await profile("Profiler.takePreciseCoverage");
    },
    stopJSCoverage: async () => {
      const { result } = await profile<{ result: Array<{ url: string }> }>("Profiler.takePreciseCoverage");
      return result
        .filter(({ url }) => this.#sources.has(url))
        .map((entry) => ({ ...entry, source: this.#sources.get(entry.url) }));
    },
  };

  on(name: string, listener: Listener) {
    this.#listeners.set(name, [...(this.#listeners.get(name) ?? []), listener]);
  }

  #emit(name: string, value: unknown) {
    for (const listener of this.#listeners.get(name) ?? []) listener(value);
  }

  async #request(target: string, init?: RequestInit, isNavigation = false) {
    const url = new URL(target, this.url()).toString();
    const request = describeFetch(url, init, isNavigation);
    this.#emit("request", request);
    let answer: { status: number } | "blocked" | null = null;
    await this.#context.routeHandler?.({
      request: () => request,
      fallback: async () => {},
      abort: async () => void (answer = "blocked"),
      fulfill: async (given) => void (answer = given),
    });
    try {
      if (answer === "blocked") throw new TypeError("Failed to fetch");
      if (answer) return new Response(null, answer);
      const response = await fetch(url, init);
      this.#emit("response", { status: () => response.status, url: () => url, request: () => request });
      return response;
    } catch (error) {
      this.#emit("requestfailed", request);
      throw error;
    } finally {
      this.#emit("requestfinished", request);
    }
  }

  async goto(target: string, init?: RequestInit) {
    const url = new URL(target, this.url()).toString();
    const answer = await this.#request(url, init, true);
    if (answer.status === 204) return;
    const html = await answer.text();
    // A page keeps its site's storage. A new browser starts without any.
    const before = this.#dom.window;
    const stored = before.location.origin === new URL(url).origin ? Object.entries({ ...before.localStorage }) : [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("error", (...args) => this.#emit("console", { type: () => "error", text: () => args.join(" ") }));
    virtualConsole.on("jsdomError", (error) => this.#emit("pageerror", (error as { cause?: unknown }).cause ?? error));
    this.#dom = new JSDOM(html, { url, runScripts: "outside-only", virtualConsole, pretendToBeVisual: true });
    const { window } = this.#dom;
    window.fetch = ((target: string, init?: RequestInit) => this.#request(target, init)) as typeof fetch;
    window.addEventListener("unhandledrejection", (event) => this.#emit("pageerror", event.reason));
    for (const [key, value] of stored) window.localStorage.setItem(key, value);
    this.#addMissingFeatures(window);
    for (const script of this.#context.initScripts) window.eval(`(${script})()`);

    // Scripts run once the page is parsed, which is only what a browser does for deferred ones.
    for (const script of Array.from(window.document.querySelectorAll("script[src][defer], script[src][type=module]"))) {
      const src = new URL(script.getAttribute("src")!, url).toString();
      // A block scope keeps one page's `const` names apart from the window's.
      const code = `{${await (await this.#request(src)).text()}\n}\n//# sourceURL=${src}`;
      this.#sources.set(src, code);
      try {
        window.eval(code);
      } catch (error) {
        this.#emit("pageerror", error);
      }
    }
    this.#emit("domcontentloaded", this);
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  /** What jsdom leaves out: following links, sending forms, questions, and a CSS helper. */
  #addMissingFeatures(window: JSDOM["window"]) {
    const leave = (url: string, init?: RequestInit) => void this.goto(url, init).catch(() => {});
    window.addEventListener("click", (event) => {
      const link = (event.target as Element).closest?.<HTMLAnchorElement>("a[href]");
      if (!link || event.defaultPrevented || link.getAttribute("href")!.startsWith("#")) return;
      event.preventDefault();
      if (link.target === "_blank") {
        const tab = new DomPage(this.#context);
        const loaded = tab.goto(link.href);
        tab.waitForLoadState = () => loaded;
        this.#emit("popup", tab);
      } else leave(link.href);
    });
    window.addEventListener("submit", (event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      const form = event.target as HTMLFormElement;
      const values = new URLSearchParams([...new window.FormData(form)].map(([name, value]) => [name, String(value)]));
      if (form.method === "post") leave(form.action, { method: "POST", body: values });
      else leave(`${form.action.split("?")[0]}?${values}`);
    });
    const ask = (message = "") => {
      let answer = false;
      this.#emit("dialog", {
        type: () => "confirm",
        message: () => String(message),
        accept: async () => void (answer = true),
        dismiss: async () => {},
      });
      return answer;
    };
    Object.assign(window, {
      confirm: ask,
      alert: ask,
      CSS: { escape: (text: string) => text.replace(/^\d/, "\\3$& ").replace(/[^\w\s\\-]/g, "\\$&") },
    });
  }

  url() {
    return this.#dom.window.location.href;
  }

  waitForLoadState = async () => {};

  async waitForURL(pattern: RegExp) {
    if (!pattern.test(this.#dom.window.location.href)) throw new Error("Timeout waiting for the address");
  }

  async evaluate(callback: () => unknown) {
    return this.#dom.window.eval(`(${callback})()`);
  }

  async screenshot({ path }: { path: string }) {
    await writeFile(path, "");
  }

  async close() {
    this.#dom.window.close();
  }

  locator(selector: string) {
    return new DomLocator(() => Array.from(this.#dom.window.document.querySelectorAll(selector)));
  }

  getByLabel(name: string) {
    return new DomLocator(() =>
      Array.from(this.#dom.window.document.querySelectorAll<HTMLInputElement>("input, textarea, select")).filter(
        (field) => field.labels?.[0]?.textContent?.trim() === name || field.getAttribute("aria-label") === name,
      ),
    );
  }

  getByRole(role: string, { name }: { name: string }) {
    const tags: Record<string, string> = {
      button: "button, input[type=submit], input[type=button]",
      link: "a[href]",
      heading: "h1, h2, h3",
      textbox: "input",
      combobox: "select",
      checkbox: "input[type=checkbox]",
      radio: "input[type=radio]",
    };
    const nameOf = (element: Element) => {
      const field = element as HTMLInputElement;
      const own = element.tagName === "SELECT" ? "" : element.textContent;
      return (element.getAttribute("aria-label") || field.labels?.[0]?.textContent || own || field.value || "").replace(/\s+/g, " ").trim();
    };
    return new DomLocator(() =>
      Array.from(this.#dom.window.document.querySelectorAll(`${tags[role] ?? "nothing"}, [role=${role}]`)).filter(
        (element) => nameOf(element) === name,
      ),
    );
  }

  getByText(text: string) {
    const wanted = text.toLowerCase();
    return new DomLocator(() =>
      Array.from(this.#dom.window.document.body.querySelectorAll("*")).filter(
        (element) => element.children.length === 0 && element.textContent?.toLowerCase().includes(wanted),
      ),
    );
  }
}

class DomLocator {
  #find: () => Element[];

  constructor(find: () => Element[]) {
    this.#find = find;
  }

  filter() {
    return new DomLocator(() => this.#find().filter(isShown));
  }

  async count() {
    return this.#find().length;
  }

  first() {
    return this;
  }

  async #wait(timeout = 300) {
    const end = Date.now() + Math.min(timeout, 300);
    for (;;) {
      const element = this.#find()[0];
      if (element) return element;
      if (Date.now() > end) throw new Error("Timeout: nothing on the page matches.");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  async waitFor() {
    await this.#wait();
  }

  async click() {
    (await this.#wait() as HTMLElement).click();
  }

  async hover() {
    await this.#wait();
  }

  async fill(value: string) {
    const field = await this.#wait() as HTMLInputElement;
    const { Event } = field.ownerDocument.defaultView!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }

  async selectOption(value: string) {
    const field = await this.#wait() as HTMLSelectElement;
    const { Event } = field.ownerDocument.defaultView!;
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  }

  async innerText() {
    return (await this.#wait()).textContent ?? "";
  }
}

export async function launchDomBrowser() {
  return {
    newPage: async () => new DomPage(),
    close: async () => {},
  } as unknown as Browser;
}
