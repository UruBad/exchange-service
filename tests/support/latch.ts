/** A promise the test opens by itself: proves an order without sleeping. */
export function latch<T = void>() {
  let open: (value: T) => void = () => {};
  const opened = new Promise<T>((ok) => {
    open = ok;
  });
  return { opened, open };
}
