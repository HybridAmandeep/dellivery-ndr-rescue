import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

const MIGRATION_PATH = resolve(process.cwd(), "migrations/0001_init.sql");

function toSqlValue(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "string" || typeof value === "bigint") {
    return value;
  }
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return JSON.stringify(value);
}

class FakeD1PreparedStatement {
  private bound: SQLInputValue[] = [];

  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly query: string
  ) {}

  bind(...values: unknown[]): FakeD1PreparedStatement {
    const next = new FakeD1PreparedStatement(this.sqlite, this.query);
    next.bound = values.map(toSqlValue);
    return next;
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const stmt = this.sqlite.prepare(this.query);
    const row = stmt.get(...this.bound) as Record<string, unknown> | undefined;
    if (!row) return null;
    if (colName !== undefined) {
      return (row[colName] as T) ?? null;
    }
    return { ...row } as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.query);
    const rows = stmt.all(...this.bound) as Array<Record<string, unknown>>;
    return {
      results: rows.map((r) => ({ ...r }) as T),
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: rows.length,
        rows_written: 0,
        last_row_id: 0,
        changed_db: false,
        changes: 0,
      },
    };
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    const stmt = this.sqlite.prepare(this.query);
    const info = stmt.run(...this.bound);
    const changes = Number(info.changes ?? 0);
    return {
      results: [] as T[],
      success: true,
      meta: {
        duration: 0,
        size_after: 0,
        rows_read: 0,
        rows_written: changes,
        last_row_id: Number(info.lastInsertRowid ?? 0),
        changed_db: changes > 0,
        changes,
      },
    };
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const stmt = this.sqlite.prepare(this.query);
    const rows = stmt.all(...this.bound) as Array<Record<string, unknown>>;
    if (rows.length === 0) return [];
    const result: unknown[][] = [];
    if (options?.columnNames) {
      result.push(Object.keys(rows[0]));
    }
    for (const row of rows) {
      result.push(Object.values(row));
    }
    return result as T[];
  }
}

export class FakeD1Database {
  public readonly sqlite: DatabaseSync;

  constructor(applyMigrations = true) {
    this.sqlite = new DatabaseSync(":memory:");
    if (applyMigrations) {
      const sql = readFileSync(MIGRATION_PATH, "utf8");
      this.sqlite.exec(sql);
      const mig2 = resolve(process.cwd(), "migrations/0002_spec_extensions.sql");
      try {
        this.sqlite.exec(readFileSync(mig2, "utf8"));
      } catch {
        // Optional migration
      }
    }
  }

  prepare(query: string): D1PreparedStatement {
    return new FakeD1PreparedStatement(this.sqlite, query) as unknown as D1PreparedStatement;
  }

  async batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results: D1Result<T>[] = [];
    this.sqlite.exec("BEGIN");
    try {
      for (const stmt of statements) {
        const res = await stmt.all<T>();
        results.push(res);
      }
      this.sqlite.exec("COMMIT");
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
    return results;
  }

  async exec(query: string): Promise<D1ExecResult> {
    this.sqlite.exec(query);
    return { count: 1, duration: 0 };
  }

  async dump(): Promise<ArrayBuffer> {
    return new ArrayBuffer(0);
  }

  close(): void {
    this.sqlite.close();
  }
}

export function createFakeD1(applyMigrations = true): D1Database & { close: () => void; sqlite: DatabaseSync } {
  return new FakeD1Database(applyMigrations) as unknown as D1Database & {
    close: () => void;
    sqlite: DatabaseSync;
  };
}
