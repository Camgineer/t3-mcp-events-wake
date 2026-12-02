export type SqlValue = string | number | bigint | null | ArrayBuffer | Uint8Array;

export interface CfSqlCursor {
  toArray(): Array<Record<string, unknown>>;
  readonly changes?: number;
  readonly rowsWritten?: number;
  readonly lastInsertRowid?: number | bigint;
}

export interface CfSqlStorage {
  exec(query: string, ...bindings: SqlValue[]): CfSqlCursor;
}

export interface CfDurableObjectId {
  toString(): string;
  name?: string;
}

export interface CfDurableObjectStorage {
  sql: CfSqlStorage;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  getAlarm?(): Promise<number | null>;
  deleteAlarm?(): Promise<void>;
}

export interface CfDurableObjectState {
  storage: CfDurableObjectStorage;
  id: CfDurableObjectId;
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile?<T>(callback: () => Promise<T>): Promise<T>;
}

export interface CfDurableObjectStub {
  fetch(request: Request): Promise<Response>;
}

export interface CfDurableObjectNamespace {
  idFromName(name: string): CfDurableObjectId;
  get(id: CfDurableObjectId): CfDurableObjectStub;
}

export interface CfScheduledController {
  scheduledTime: number;
  cron: string;
  noRetry?(): void;
}

export interface CfExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface CfEnv {
  WAKE_BRIDGE: CfDurableObjectNamespace;
  [key: string]: string | CfDurableObjectNamespace | undefined;
}
