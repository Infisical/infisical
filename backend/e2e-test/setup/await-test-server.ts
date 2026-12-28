// The environment only starts the server's boot (see vitest-environment-knex.ts), so every spec waits for it here,
// before its own imports and hooks run. This must stay the first setup file: the others read what the boot sets.
export {};

await (globalThis as unknown as { testServerReady: Promise<unknown> }).testServerReady;
