// To be imported before the page's modules by tests that compare its words.
Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => "zh" }, configurable: true, writable: true });

// Only the dialog tests need a document, one per simulated tab.
export class DialogDocument {
  elements = new Map();

  getElementById(id) {
    if (!this.elements.has(id)) this.elements.set(id, new FakeElement());
    return this.elements.get(id);
  }

  createElement() { return new FakeElement(); }
  createElementNS() { return new FakeElement(); }
}

class FakeElement extends EventTarget {
  value = "";
  textContent = "";
  checked = false;
  hidden = false;
  disabled = false;
  open = false;
  validity = { valid: true };
  children = [];
  classList = { add() {} };
  setAttribute() {}
  querySelectorAll() { return []; }
  append(...children) {
    this.children.push(...children);
  }

  cloneNode(deep) {
    const copy = new FakeElement();
    copy.textContent = this.textContent;
    copy.className = this.className;
    copy.innerHTML = this.innerHTML;
    if (deep) copy.children = this.children.map((child) => child.cloneNode(true));
    return copy;
  }

  replaceChildren(...children) {
    this.children = children;
    const selected = children.find((child) => child.isSelected);
    if (selected) this.value = String(selected.value);
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (this.open) {
      this.open = false;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    }
  }
}
