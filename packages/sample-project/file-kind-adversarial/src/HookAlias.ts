export function useFoo() {
  return 1;
}

const myAlias = useFoo;
export const aliasValue = myAlias();
