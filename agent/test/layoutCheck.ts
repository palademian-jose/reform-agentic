/** Runs inside the page. Finds what looks broken without needing eyes, and lists where the parts sit. */
export function checkLayout() {
  const faults: string[] = [];
  const nameOf = (element: Element) =>
    `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""} "${(element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40)}"`;
  const visible = Array.from(document.body.querySelectorAll<HTMLElement>("*")).filter((element) => {
    const { width, height } = element.getBoundingClientRect();
    return element.checkVisibility({ visibilityProperty: true }) && width > 0 && height > 0;
  });
  const ownText = (element: Element) =>
    Array.from(element.childNodes).some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim());
  const texts = visible.filter(ownText);

  const extra = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (extra > 0) faults.push(`the page is ${extra}px too wide`);

  // The box of the words themselves, which can stick out of the element's own box.
  const wordsOf = (element: Element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  const scrolls = (element: Element) => {
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(node).overflowX + getComputedStyle(node).overflowY)) return true;
    }
    return false;
  };
  const boxes = texts.filter((element) => !scrolls(element) && !element.closest("details:not([open]) > :not(summary)")).map((element) => ({ element, box: wordsOf(element) }));
  boxes.forEach(({ element, box }, index) => {
    if (box.left < -1 || box.right > innerWidth + 1) faults.push(`${nameOf(element)} runs off the side`);
    for (const other of boxes.slice(index + 1)) {
      if (element.contains(other.element) || other.element.contains(element)) continue;
      const across = Math.min(box.right, other.box.right) - Math.max(box.left, other.box.left);
      const down = Math.min(box.bottom, other.box.bottom) - Math.max(box.top, other.box.top);
      if (across > 2 && down > 4) faults.push(`${nameOf(element)} overlaps ${nameOf(other.element)}`);
    }
  });

  const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const paint = (colors: string[]) => {
    canvas.fillStyle = "#fff";
    canvas.fillRect(0, 0, 1, 1);
    for (const color of colors) {
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
    }
    const [red, green, blue] = Array.from(canvas.getImageData(0, 0, 1, 1).data, (value) => {
      const part = value / 255;
      return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const weak = new Set<string>();
  for (const element of texts) {
    if ((element as HTMLButtonElement).disabled || element.closest("button:disabled")) continue;
    const layers: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) layers.unshift(getComputedStyle(node).backgroundColor);
    const { color, fontSize, fontWeight } = getComputedStyle(element);
    const [light, dark] = [paint(layers), paint([...layers, color])].sort((a, b) => b - a);
    const ratio = (light + 0.05) / (dark + 0.05);
    const isLarge = parseFloat(fontSize) >= 24 || (parseFloat(fontSize) >= 18.66 && Number(fontWeight) >= 700);
    if (ratio < (isLarge ? 3 : 4.5)) weak.add(`${nameOf(element)} is hard to read, contrast ${ratio.toFixed(1)}`);
  }
  faults.push(...weak);

  for (const element of visible.filter((entry) => entry.matches("button, a[href], input, select, summary"))) {
    const { width, height } = element.getBoundingClientRect();
    if (Math.min(width, height) < 24 && !element.closest("label")) {
      faults.push(`${nameOf(element)} is only ${Math.round(width)} by ${Math.round(height)} to press`);
    }
  }
  for (const image of visible.filter((element) => element instanceof HTMLImageElement)) {
    if (!(image as HTMLImageElement).naturalWidth) faults.push(`${nameOf(image)} has no picture`);
  }

  const outline = visible
    .filter((element) => element.matches("h1, h2, h3, p, img, button, summary, textarea, select, input, .screens > li, .seam li, .press, .matter, .view, aside"))
    .slice(0, 70)
    .map((element) => {
      const { left, top, width, height } = element.getBoundingClientRect();
      const { fontSize } = getComputedStyle(element);
      return `  ${[left, top + scrollY, width, height].map(Math.round).join(" ")} ${parseFloat(fontSize)}px ${nameOf(element)}`;
    });
  return { faults: [...new Set(faults)].slice(0, 40), outline };
}
