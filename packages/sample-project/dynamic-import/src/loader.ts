// Non-React file: the dynamic-import visitor must still run here.
export async function loadLazy() {
  const m = await import("./lazy-module");
  return m.lazyValue;
}
