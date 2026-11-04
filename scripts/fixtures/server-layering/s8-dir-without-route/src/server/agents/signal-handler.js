export async function handleSignal(_req, res) {
  res.json(await Promise.resolve({ ok: true }));
}
