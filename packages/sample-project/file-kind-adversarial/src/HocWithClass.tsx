function memo<P>(inner: (props: P) => unknown) {
  return inner;
}

function connect() {
  return (inner: unknown) => inner;
}

export const Wrapped = memo(
  connect()(() => <span className="wrapped">wrapped</span>),
);

export class Legacy {
  render() {
    return <div className="legacy" />;
  }
}
