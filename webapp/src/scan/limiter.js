// Runs at most `max` tasks at once; the others wait in FIFO order.
export function createLimiter(max) {
  let running = 0;
  const waiting = [];

  function startNext() {
    if (running >= max || waiting.length === 0) {
      return;
    }
    running += 1;
    const { task, resolve, reject } = waiting.shift();
    Promise.resolve()
      .then(task)
      .then(resolve, reject)
      .finally(() => {
        running -= 1;
        startNext();
      });
  }

  return function run(task) {
    return new Promise((resolve, reject) => {
      waiting.push({ task, resolve, reject });
      startNext();
    });
  };
}
