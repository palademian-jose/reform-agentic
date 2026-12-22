import { writeFile } from "node:fs/promises";
import { JSDOM, VirtualConsole } from "jsdom";
import type { Browser } from "playwright";

/**
 * Stands in for Chromium where none is installed. It loads real pages over
 * HTTP and runs their scripts, but it lays nothing out, so it can't see
 * anything that depends on CSS. It covers only the calls that Reform makes.
 */
type Listener = (value: unknown) => void;

class DomPage {
  #dom = new JSDOM("");
  #url = "about:blank";
  #listeners = new Map<string, Listener[]>();

  on(name: string, listener: Listener) {
    this.#listeners.set(name, [...(this.#listeners.get(name) ?? []), listener]);
  }

  #emit(name: string, value: unknown) {
    for (const listener of this.#listeners.get(name) ?? []) listener(value);
  }

  async #request(target: string, init?: RequestInit) {
    const url = new URL(target, this.#url).toString();
    const request = { method: () => init?.method ?? "GET", url: () => url, failure: () => ({ errorText: "failed" }) };
    try {
      const response = await fetch(url, init);
      this.#emit("response", { status: () => response.status, url: () => url, request: () => request });
      return response;
    } catch (error) {
      this.#emit("requestfailed", request);
      throw error;
    }
  }

  async goto(url: string) {
    this.#url = url;
    const html = await (await this.#request(url)).text();
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("error", (...args) => this.#emit("console", { type: () => "error", text: () => args.join(" ") }));
    virtualConsole.on("jsdomError", (error) => this.#emit("pageerror", (error as { cause?: unknown }).cause ?? error));
    this.#dom = new JSDOM(html, { url, runScripts: "outside-only", virtualConsole, pretendToBeVisual: true });
    const { window } = this.#dom;
    window.fetch = ((target: string, init?: RequestInit) => this.#request(target, init)) as typeof fetch;
    window.addEventListener("unhandledrejection", (event) => this.#emit("pageerror", event.reason));

    for (const script of Array.from(window.document.querySelectorAll("script[src]"))) {
      const src = new URL(script.getAttribute("src")!, url).toString();
      // A block scope keeps one page's `const` names apart from the window's.
      const code = `{${await (await this.#request(src)).text()}\n}\n//# sourceURL=${src}`;
      try {
        window.eval(code);
      } catch (error) {
        this.#emit("pageerror", error);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  url() {
    return this.#url;
  }

  async waitForLoadState() {}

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
    const tags: Record<string, string> = { button: "button", link: "a[href]", heading: "h1, h2, h3", textbox: "input" };
    return new DomLocator(() =>
      Array.from(this.#dom.window.document.querySelectorAll(`${tags[role]}, [role=${role}]`)).filter(
        (element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim() === name,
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
    return this;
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
    (await this.#wait() as HTMLInputElement).value = value;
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
