/** A thing on the page that can be pressed, or a dropdown to choose from. */
export interface Control {
  role: string;
  name: string;
  css: string;
  /** Position in the page without counting siblings, so that the rows of a list look alike. */
  shape: string;
  href?: string;
  opensTab: boolean;
  downloads: boolean;
  disabled: boolean;
  needsFile: boolean;
  /** Dropdowns only. */
  options?: string[];
  /** Index into `forms`, when pressing it sends a form that has fields. */
  sendsForm?: number;
}

export interface FormField {
  css: string;
  label: string;
  type: string;
  options?: string[];
}

export interface ScreenReading {
  url: string;
  title: string;
  /** The visible text, line by line. */
  lines: string[];
  controls: Control[];
  forms: FormField[][];
  /** Fields that aren't in a form, such as a search box. */
  looseFields: FormField[];
  /** A form refuses to send until more is filled in. */
  asksForMore: boolean;
  frames: number;
  hiddenParts: number;
}

/** Runs before the app's own scripts. Remembers which elements listen for a click. */
export function markClickListeners() {
  const clickable = new WeakSet<object>();
  Object.defineProperty(window, "__reformClickable", { value: clickable });
  const original = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, ...rest) {
    if (/^(click|mousedown|mouseup|pointerdown|pointerup)$/.test(type)) clickable.add(this ?? window);
    return original.call(this ?? window, type, ...rest);
  };
}

/** Runs inside the page. Lists everything a person could press, whether or not it is a real button. */
export function readScreen(): ScreenReading {
  const clean = (value: string | null | undefined) => (value ?? "").replace(/\s+/g, " ").trim();
  const standard =
    "a[href], area[href], button, summary, select, input:not([type=hidden]), textarea, [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=switch], [role=checkbox], [role=radio], [role=treeitem]";
  const pressTypes = ["submit", "button", "reset", "image", "checkbox", "radio", "file"];
  const clickable = (window as unknown as { __reformClickable?: WeakSet<object> }).__reformClickable;

  const isVisible = (element: Element) => {
    if (typeof element.checkVisibility === "function") {
      const box = element.getBoundingClientRect();
      return element.checkVisibility({ visibilityProperty: true }) && box.width > 0 && box.height > 0;
    }
    for (let node: Element | null = element; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden") return false;
    }
    return true;
  };

  const cssPath = (element: Element) => {
    const parts: string[] = [];
    for (let node: Element | null = element; node && node !== document.documentElement; node = node.parentElement) {
      if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const tag = node.tagName.toLowerCase();
      const twins = Array.from(node.parentElement?.children ?? []).filter((child) => child.tagName === node!.tagName);
      parts.unshift(twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(node) + 1})` : tag);
    }
    return parts.join(" > ");
  };

  const shapeOf = (element: Element) => {
    const parts: string[] = [];
    for (let node: Element | null = element; node && node !== document.body; node = node.parentElement) {
      parts.unshift(`${node.tagName}.${Array.from(node.classList).sort().join(".")}`);
    }
    return parts.join(">");
  };

  const nameOf = (element: Element) => {
    const labelledBy = (element.getAttribute("aria-labelledby") ?? "")
      .split(/\s+/)
      .map((id) => (id ? document.getElementById(id)?.textContent : ""))
      .join(" ");
    const field = element as HTMLInputElement;
    const isPressInput = element.tagName === "INPUT" && ["submit", "button", "reset"].includes(field.type);
    return (
      clean(labelledBy) ||
      clean(element.getAttribute("aria-label")) ||
      clean(field.labels?.[0]?.textContent) ||
      (isPressInput ? clean(field.value) || (field.type === "submit" ? "Submit" : "") : "") ||
      (["INPUT", "SELECT", "TEXTAREA"].includes(element.tagName) ? "" : clean((element as HTMLElement).innerText ?? element.textContent)) ||
      clean(element.querySelector("img[alt]")?.getAttribute("alt")) ||
      clean(element.querySelector("svg title")?.textContent) ||
      clean(element.getAttribute("title")) ||
      clean(element.getAttribute("placeholder"))
    ).slice(0, 120);
  };

  const roleOf = (element: Element) => {
    const role = element.getAttribute("role");
    if (role) return role;
    const tag = element.tagName.toLowerCase();
    if (tag === "a" || tag === "area") return "link";
    if (tag === "button") return "button";
    if (tag === "select") return "combobox";
    if (tag === "input") {
      const type = (element as HTMLInputElement).type;
      return type === "checkbox" || type === "radio" ? type : "button";
    }
    return "";
  };

  const isField = (element: Element) =>
    element.tagName === "TEXTAREA" ||
    (element.tagName === "INPUT" && !pressTypes.includes((element as HTMLInputElement).type));

  // A box that must be ticked before the form can be sent, such as "I agree".
  const isRequiredBox = (element: Element) => {
    const box = element as HTMLInputElement;
    if (!element.matches("input[type=checkbox], input[type=radio]") || !box.required || !box.form) return false;
    const group = Array.from(box.form.elements).filter((other) => (other as HTMLInputElement).name === box.name);
    return box.type === "checkbox" ? !box.checked : group[0] === box && !group.some((other) => (other as HTMLInputElement).checked);
  };

  const isSender = (element: Element) =>
    (element.tagName === "BUTTON" && (element as HTMLButtonElement).type === "submit") ||
    (element.tagName === "INPUT" && ["submit", "image"].includes((element as HTMLInputElement).type));

  const describeField = (element: Element): FormField => {
    const field = element as HTMLInputElement;
    return {
      css: cssPath(element),
      label: nameOf(element) || field.name || field.type,
      type: element.tagName === "SELECT" ? "select" : field.type,
      ...(element.tagName === "SELECT"
        ? { options: Array.from((element as HTMLSelectElement).options, (option) => option.value).filter(Boolean) }
        : {}),
    };
  };

  // React listens on the app's outermost element for everything inside it.
  const isReactRoot = (element: Element) => Object.keys(element).some((key) => key.startsWith("__reactContainer$"));

  const hasClickProp = (element: Element) =>
    Object.keys(element).some(
      (key) =>
        (key.startsWith("__reactProps$") &&
          typeof (element as unknown as Record<string, Record<string, unknown>>)[key]?.onClick === "function") ||
        (key === "_vei" && "onClick" in (element as unknown as Record<string, object>)._vei),
    );

  // Plain elements that act as buttons: they listen for a click, or show the hand cursor.
  const isHomemade = (element: Element) => {
    if (element.matches("html, body, label, option") || element.closest(standard) || element.querySelector(standard) || isReactRoot(element)) {
      return false;
    }
    if (element.hasAttribute("onclick") || clickable?.has(element) || hasClickProp(element)) return true;
    return (
      getComputedStyle(element).cursor === "pointer" &&
      (!element.parentElement || getComputedStyle(element.parentElement).cursor !== "pointer")
    );
  };

  const everything = Array.from(document.body?.querySelectorAll("*") ?? []);
  const formElements = Array.from(document.forms);
  const fieldsOf = (form: HTMLFormElement) =>
    Array.from(form.elements).filter((element) => (isField(element) || isRequiredBox(element) || element.tagName === "SELECT") && isVisible(element) && !(element as HTMLInputElement).disabled);
  const controls: Control[] = [];

  for (const element of everything) {
    const isStandard = element.matches(standard) && !isField(element);
    if (!isStandard && !isHomemade(element)) continue;
    if (!isVisible(element)) continue;

    const input = element as HTMLInputElement;
    const link = element.closest("a[href], area[href]") === element ? (element as HTMLAnchorElement) : null;
    const form = (element as HTMLButtonElement).form ?? null;
    const sends = form !== null && isSender(element) && fieldsOf(form).length > 0;

    controls.push({
      role: roleOf(element),
      name: nameOf(element),
      css: cssPath(element),
      shape: shapeOf(element),
      ...(link ? { href: link.href } : {}),
      opensTab: link?.target === "_blank",
      downloads: link?.hasAttribute("download") ?? false,
      disabled: input.disabled === true || element.getAttribute("aria-disabled") === "true",
      needsFile: input.type === "file",
      ...(element.tagName === "SELECT"
        ? {
            options: Array.from((element as HTMLSelectElement).options)
              .filter((option) => !option.selected && !option.disabled)
              .map((option) => option.value),
          }
        : {}),
      ...(sends ? { sendsForm: formElements.indexOf(form!) } : {}),
    });
  }

  return {
    url: location.href,
    title: document.title,
    lines: (
      document.body?.innerText?.split("\n") ??
      everything.filter((element) => !element.childElementCount && isVisible(element)).map((element) => element.textContent)
    )
      .map(clean)
      .filter(Boolean),
    controls,
    forms: formElements.map((form) => fieldsOf(form).map(describeField)),
    looseFields: everything
      .filter((element) => {
        const { form } = element as HTMLInputElement;
        return isField(element) && !(form && Array.from(form.elements).some(isSender)) && isVisible(element);
      })
      .map(describeField),
    asksForMore: document.querySelector("form:invalid") !== null,
    frames: document.querySelectorAll("iframe").length,
    hiddenParts: everything.filter((element) => element.shadowRoot).length,
  };
}
