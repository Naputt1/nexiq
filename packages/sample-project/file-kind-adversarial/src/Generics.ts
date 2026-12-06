export type Box<T> = { value: T };

export function first<T>(items: Array<T>): T | undefined {
  return items[0];
}
