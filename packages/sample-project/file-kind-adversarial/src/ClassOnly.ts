export class Store {
  private value = 0;

  increment() {
    this.value += 1;
    return this.value;
  }
}
