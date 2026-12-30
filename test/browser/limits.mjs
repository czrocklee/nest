// Bounds every wait and undoes everything the tests have started.

// Fails instead of waiting forever for something a broken page never does.
export function within(milliseconds, what, promise) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`waited in vain for ${what}`)), milliseconds);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

// Waits until check holds.
export async function poll(milliseconds, what, check) {
  const end = Date.now() + milliseconds;

  while (!check()) {
    if (Date.now() > end) {
      throw new Error(`waited in vain for ${what}`);
    }

    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Undoes in reverse order, going on after a failure; returns what failed.
export async function undoAll(steps) {
  const errors = [];

  for (const step of steps.splice(0).reverse()) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }

  return errors;
}

const lastSteps = [];

// Registers what must happen however the process ends. Steps are synchronous,
// can run after an ordinary clean-up, and run latest first.
export const atExit = (step) => lastSteps.push(step);

process.on("exit", () => {
  for (const step of lastSteps.reverse()) {
    try {
      step();
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  }
});

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => process.exit(1));
}
