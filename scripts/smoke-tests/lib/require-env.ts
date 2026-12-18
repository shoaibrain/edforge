/// <reference types="node" />
export function requireEnv(name: string, env: NodeJS.ProcessEnv = process.env, exit: (code: number) => never = process.exit): string {
  const value = env[name]?.trim();
  if (!value) {
    console.error(`${name} is not set. Export the value for the environment under test (never commit it).`);
    return exit(2);
  }
  return value;
}

export function requireEnvList(name: string, purpose: string, env: NodeJS.ProcessEnv = process.env, exit: (code: number) => never = process.exit): string[] {
  const ids = (env[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) {
    console.error(`${name} is not set. It must list ${purpose} (comma-separated).`);
    return exit(2);
  }
  return ids;
}
