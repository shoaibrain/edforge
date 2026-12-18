/// <reference types="node" />
/**
 * #536 — the API address of the environment under test, read from the
 * environment and never defaulted. A committed default sent runs to a host
 * that may be production or no longer resolve, and committed hostnames break
 * the deploy-evidence rule.
 */
export function requireApiBase(name: string, env: NodeJS.ProcessEnv = process.env, exit: (code: number) => never = process.exit): string {
  const value = env[name]?.trim();
  if (!value) {
    console.error(`${name} is not set. Export the API Gateway invoke URL of the environment under test (never commit it).`);
    return exit(2);
  }
  return value.replace(/\/+$/, '');
}
