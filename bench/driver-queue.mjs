// Called from the existing driver proofs on their runners. Only the two supplied
// read methods are exercised. No change to scheduling or to the native protocol.
import { now, stats } from "./lib.mjs";

export async function measureDriverQueue(label, list, probe) {
  const alone = [], listing = [], behind = [];
  for (let i = 0; i < 6; i++) {
    let start = now();
    await probe();
    alone.push(now() - start);
    start = now();
    const first = list().then(() => now() - start);
    const second = probe().then(() => now() - start);
    const [a, b] = await Promise.all([first, second]);
    listing.push(a);
    behind.push(b);
  }
  const summary = (values) => ({ first: Number(values[0].toFixed(3)), warmMedian: stats(values.slice(1)).median });
  console.log("driver queue ms", label, JSON.stringify({
    probe: summary(alone), list: summary(listing), probeBehindList: summary(behind),
  }));
}
