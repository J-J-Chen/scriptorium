export async function drainSpool(queue) {
  for (const item of queue) await item();
}
