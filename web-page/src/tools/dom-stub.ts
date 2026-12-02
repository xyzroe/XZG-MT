// Test helper, import it first: lets modules that bind UI elements at load time run under node.
const element: unknown = new Proxy(function () {}, {
  get: (_target, key) => {
    if (key === Symbol.toPrimitive) return () => "";
    if (key === Symbol.iterator) return () => [][Symbol.iterator]();
    if (key === "then") return undefined;
    if (key === "length") return 0;
    return element;
  },
  set: () => true,
  apply: () => element,
  construct: () => element as object,
});

const define = (name: string, value: unknown) =>
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

define("document", element);
define("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
define("location", { protocol: "http:", host: "localhost", hostname: "localhost", href: "http://localhost/", search: "", hash: "" });
define("window", {
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  addEventListener: () => {},
  location: (globalThis as { location?: unknown }).location,
  matchMedia: () => element,
});
