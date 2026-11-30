import { setInterval as interval } from "node:timers/promises";

const controller = new AbortController();
let count = 0;

try {
  for await (const _ of interval(1000, undefined, { signal: controller.signal })) {
    count++;
    console.log(`count: ${count}`);
    if (count === 10) controller.abort();
  }
} catch (err) {
  // abort 会让迭代器抛 AbortError，这里是正常结束
  if (err.name !== "AbortError") throw err;
}
