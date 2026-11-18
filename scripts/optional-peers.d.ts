/**
 * The SDK's bundled types name two optional peers that this plugin never
 * installs: better-sqlite3 (`bb.database`) and hono (HTTP routes). See the
 * runtime shim in smoke.ts for why. These declarations give tsc only the
 * names the SDK types reference, typed as `unknown`, so any accidental use
 * of those features fails typecheck instead of passing as `any`.
 */
declare module "better-sqlite3" {
  // biome-ignore lint/style/noNamespace: the real package types are a namespace merged with its default export, and the SDK references Database.Database.
  namespace Database {
    export type Database = unknown;
  }
  const Database: unknown;
  export default Database;
}

declare module "hono" {
  export type Context = unknown;
}
