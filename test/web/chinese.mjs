// To be imported before the page's modules by tests that compare its words.
Object.defineProperty(globalThis, "localStorage", { value: { getItem: () => "zh" }, configurable: true });
