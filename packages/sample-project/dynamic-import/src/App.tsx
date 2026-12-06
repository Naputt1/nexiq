import { lazy, Suspense } from "react";

const LazyThing = lazy(() => import("./Lazy"));

export function App() {
  const loadNamed = () => import("./Lazy").then((m) => m.LazyThing);
  const loadExternal = () => import("some-pkg");

  return (
    <Suspense fallback={<div>Loading...</div>}>
      <LazyThing />
      <button onClick={loadNamed}>Load named export</button>
      <button onClick={loadExternal}>Load external</button>
    </Suspense>
  );
}

export async function loadModule() {
  const m = await import("./mod");
  return m.value;
}
