// The D1 fake runs statements on Node's built-in SQLite so the SQL the D1 layer sends is executed
// by a real SQLite engine. The package has no @types/node, so this declares the part the fake uses.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
  }

  export interface StatementSync {
    get(...parameters: Array<unknown>): Record<string, unknown> | undefined;
    all(...parameters: Array<unknown>): Array<Record<string, unknown>>;
    run(...parameters: Array<unknown>): { changes: number | bigint; lastInsertRowid: number | bigint };
  }
}
