// In-memory stand-in for the lib-dynamodb client, covering the commands and the expression subset the sync code uses.
// Importing this file sets the table-name env vars, so import it before the modules under test.
import { vi } from 'vitest';

export const TABLES = {
  INGEST_TABLE: 'Ingest-t',
  API_KEYS_TABLE: 'ApiKeys-t',
  TRADES_TABLE: 'Trades-t',
  ACCOUNTS_TABLE: 'Accounts-t',
  RATE_LIMIT_TABLE: 'RateLimit-t',
  SUBSCRIPTIONS_TABLE: 'Subs-t',
  DAILY_STATS_TABLE: 'Stats-t',
  IMAGES_BUCKET: 'images-t',
} as const;
Object.assign(process.env, TABLES);

type Item = Record<string, any>;
interface Schema {
  pk: string;
  sk?: string;
  indexes?: Record<string, { pk: string; sk?: string }>;
}

const SCHEMAS: Record<string, Schema> = {
  [TABLES.INGEST_TABLE]: { pk: 'userId', sk: 'key', indexes: { 'pull-due-gsi': { pk: 'pullShard', sk: 'nextPollAt' } } },
  [TABLES.API_KEYS_TABLE]: { pk: 'keyHash', indexes: { 'user-keys-gsi': { pk: 'userId', sk: 'createdAt' } } },
  [TABLES.TRADES_TABLE]: {
    pk: 'userId',
    sk: 'tradeId',
    indexes: { 'trades-by-date-gsi': { pk: 'userId', sk: 'openDate' }, 'user-idempotency-gsi': { pk: 'userId', sk: 'idempotencyKey' } },
  },
  [TABLES.ACCOUNTS_TABLE]: { pk: 'userId', sk: 'accountId' },
  [TABLES.RATE_LIMIT_TABLE]: { pk: 'key' },
  [TABLES.SUBSCRIPTIONS_TABLE]: { pk: 'userId' },
};

const getPath = (item: Item | undefined, path: string): any => path.split('.').reduce((o, p) => (o == null ? undefined : o[p]), item);
const setPath = (item: Item, path: string, v: any) => {
  const parts = path.split('.');
  let o = item;
  for (const p of parts.slice(0, -1)) o = o[p] ??= {};
  o[parts[parts.length - 1]] = v;
};

function resolveName(path: string, names: Record<string, string> = {}): string {
  return path.split('.').map((p) => (p.startsWith('#') ? names[p] : p)).join('.');
}

/** `a AND b`, `a OR b` (no parentheses) over attribute_exists/_not_exists, =, <>, <, IN. */
function evalCondition(expr: string | undefined, item: Item | undefined, names?: Record<string, string>, values: Record<string, any> = {}): boolean {
  if (!expr) return true;
  const term = (t: string): boolean => {
    let m: RegExpExecArray | null;
    if ((m = /^attribute_not_exists\((.+)\)$/.exec(t))) return getPath(item, resolveName(m[1], names)) === undefined;
    if ((m = /^attribute_exists\((.+)\)$/.exec(t))) return getPath(item, resolveName(m[1], names)) !== undefined;
    if ((m = /^(\S+)\s+IN\s+\((.+)\)$/.exec(t))) {
      const v = getPath(item, resolveName(m[1], names));
      return v !== undefined && m[2].split(',').map((x) => values[x.trim()]).includes(v);
    }
    if ((m = /^(\S+)\s*(<>|=|<|>)\s*(:\w+)$/.exec(t))) {
      const v = getPath(item, resolveName(m[1], names));
      if (v === undefined) return false;
      const w = values[m[3]];
      return m[2] === '=' ? v === w : m[2] === '<>' ? v !== w : m[2] === '<' ? v < w : v > w;
    }
    throw new Error(`fakeDdb: unsupported condition term "${t}"`);
  };
  return expr.split(/\s+OR\s+/i).some((or) => or.split(/\s+AND\s+/i).every((a) => term(a.trim())));
}

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** SET a = :v, b = if_not_exists(b, :v), c = c + :n ... REMOVE x, y ... ADD p :n */
function applyUpdate(item: Item, expr: string, names: Record<string, string> = {}, values: Record<string, any> = {}): void {
  const sections = expr.split(/\b(SET|REMOVE|ADD)\b/).map((s) => s.trim());
  for (let i = 1; i < sections.length; i += 2) {
    const kind = sections[i];
    const body = sections[i + 1];
    for (const clause of splitTop(body)) {
      if (kind === 'REMOVE') {
        const path = resolveName(clause, names).split('.');
        let o: any = item;
        for (const p of path.slice(0, -1)) o = o?.[p];
        if (o) delete o[path[path.length - 1]];
      } else if (kind === 'ADD') {
        const [p, v] = clause.split(/\s+/);
        const path = resolveName(p, names);
        setPath(item, path, (getPath(item, path) ?? 0) + values[v]);
      } else {
        const eq = clause.indexOf('=');
        const path = resolveName(clause.slice(0, eq).trim(), names);
        const rhs = clause.slice(eq + 1).trim();
        let m: RegExpExecArray | null;
        if ((m = /^if_not_exists\(([^,]+),\s*(:\w+)\)$/.exec(rhs))) {
          const cur = getPath(item, resolveName(m[1].trim(), names));
          setPath(item, path, cur !== undefined ? cur : values[m[2]]);
        } else if ((m = /^(\S+)\s*\+\s*(:\w+)$/.exec(rhs))) {
          setPath(item, path, (getPath(item, resolveName(m[1], names)) ?? 0) + values[m[2]]);
        } else if (rhs.startsWith(':')) setPath(item, path, structuredClone(values[rhs]));
        else throw new Error(`fakeDdb: unsupported SET rhs "${rhs}"`);
      }
    }
  }
}

export class CancelError extends Error {
  CancellationReasons: { Code: string }[];
  constructor(reasons: { Code: string }[]) {
    super('Transaction cancelled');
    this.name = 'TransactionCanceledException';
    this.CancellationReasons = reasons;
  }
}

export function createFakeDdb() {
  const tables = new Map<string, Map<string, Item>>();
  const calls: { cmd: string; input: any }[] = [];
  const hooks: { beforeTransact?: (input: any) => void; failTransactWith?: { Code: string }[][] } = {};
  const tbl = (n: string) => {
    if (!SCHEMAS[n]) throw new Error(`fakeDdb: unknown table ${n}`);
    if (!tables.has(n)) tables.set(n, new Map());
    return tables.get(n)!;
  };
  const idOf = (n: string, key: Item) => {
    const s = SCHEMAS[n];
    return s.sk ? `${key[s.pk]}\u0000${key[s.sk]}` : String(key[s.pk]);
  };

  function put(n: string, item: Item) {
    tbl(n).set(idOf(n, item), structuredClone(item));
  }
  const get = (n: string, key: Item): Item | undefined => tbl(n).get(idOf(n, key));

  function query(n: string, input: any) {
    const schema = SCHEMAS[n];
    const idx = input.IndexName ? schema.indexes![input.IndexName] : { pk: schema.pk, sk: schema.sk };
    const names = input.ExpressionAttributeNames ?? {};
    const vals = input.ExpressionAttributeValues ?? {};
    const expr: string = input.KeyConditionExpression;
    const pkVal = vals[(new RegExp(`${idx.pk}\\s*=\\s*(:\\w+)`).exec(expr) ?? [])[1]];
    let rows = [...tbl(n).values()].filter((it) => it[idx.pk] === pkVal && (!input.IndexName || it[idx.sk!] !== undefined));
    let m: RegExpExecArray | null;
    if (idx.sk) {
      const skName = (name: string) => (name.startsWith('#') ? names[name] : name);
      if ((m = /AND\s+(\S+)\s*<=\s*(:\w+)/.exec(expr))) rows = rows.filter((it) => it[skName(m![1])] <= vals[m![2]]);
      else if ((m = /AND\s+begins_with\((\S+),\s*(:\w+)\)/.exec(expr))) rows = rows.filter((it) => String(it[skName(m![1])]).startsWith(vals[m![2]]));
      else if ((m = /AND\s+(\S+)\s+BETWEEN\s+(:\w+)\s+AND\s+(:\w+)/.exec(expr))) rows = rows.filter((it) => it[skName(m![1])] >= vals[m![2]] && it[skName(m![1])] <= vals[m![3]]);
      else if ((m = /AND\s+(\S+)\s*=\s*(:\w+)/.exec(expr))) rows = rows.filter((it) => it[skName(m![1])] === vals[m![2]]);
      rows.sort((a, b) => (a[idx.sk!] < b[idx.sk!] ? -1 : a[idx.sk!] > b[idx.sk!] ? 1 : 0));
      if (input.ScanIndexForward === false) rows.reverse();
    }
    const total = rows.length;
    const limited = input.Limit ? rows.slice(0, input.Limit) : rows;
    const proj = input.IndexName ? (it: Item) => ({ userId: it.userId, tradeId: it.tradeId, ...(n === TABLES.INGEST_TABLE ? { key: it.key } : {}), [idx.sk!]: it[idx.sk!], ...(n === TABLES.API_KEYS_TABLE ? it : {}) }) : (it: Item) => it;
    return {
      Items: input.Select === 'COUNT' ? undefined : limited.map((it) => structuredClone(proj(it))),
      Count: limited.length,
      ...(limited.length < total ? { LastEvaluatedKey: { x: 1 } } : {}),
    };
  }

  function transact(input: any) {
    hooks.beforeTransact?.(input);
    const injected = hooks.failTransactWith?.shift();
    if (injected) throw new CancelError(injected);
    const reasons = input.TransactItems.map((t: any) => {
      const op = t.Put ?? t.Update ?? t.Delete ?? t.ConditionCheck;
      const cur = get(op.TableName, t.Put ? t.Put.Item : op.Key);
      return { Code: evalCondition(op.ConditionExpression, cur, op.ExpressionAttributeNames, op.ExpressionAttributeValues) ? 'None' : 'ConditionalCheckFailed' };
    });
    if (reasons.some((r: any) => r.Code !== 'None')) throw new CancelError(reasons);
    for (const t of input.TransactItems) {
      if (t.Put) put(t.Put.TableName, t.Put.Item);
      else if (t.Delete) tbl(t.Delete.TableName).delete(idOf(t.Delete.TableName, t.Delete.Key));
      else if (t.Update) {
        const cur = get(t.Update.TableName, t.Update.Key) ?? { ...t.Update.Key };
        applyUpdate(cur, t.Update.UpdateExpression, t.Update.ExpressionAttributeNames, t.Update.ExpressionAttributeValues);
        put(t.Update.TableName, cur);
      }
    }
    return {};
  }

  const handlers: Record<string, (i: any) => any> = {
    GetCommand: (i) => ({ Item: structuredClone(get(i.TableName, i.Key)) }),
    PutCommand: (i) => {
      const cur = get(i.TableName, i.Item);
      if (!evalCondition(i.ConditionExpression, cur, i.ExpressionAttributeNames, i.ExpressionAttributeValues)) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      put(i.TableName, i.Item);
      return {};
    },
    UpdateCommand: (i) => {
      const cur = get(i.TableName, i.Key);
      if (!evalCondition(i.ConditionExpression, cur, i.ExpressionAttributeNames, i.ExpressionAttributeValues)) {
        throw Object.assign(new Error('The conditional request failed'), { name: 'ConditionalCheckFailedException' });
      }
      const next = cur ? structuredClone(cur) : { ...i.Key };
      applyUpdate(next, i.UpdateExpression, i.ExpressionAttributeNames, i.ExpressionAttributeValues);
      put(i.TableName, next);
      return { Attributes: structuredClone(next) };
    },
    DeleteCommand: (i) => {
      tbl(i.TableName).delete(idOf(i.TableName, i.Key));
      return {};
    },
    QueryCommand: (i) => query(i.TableName, i),
    BatchGetCommand: (i) => ({
      Responses: Object.fromEntries(
        Object.entries<any>(i.RequestItems).map(([n, r]) => [n, r.Keys.map((k: Item) => structuredClone(get(n, k))).filter(Boolean)]),
      ),
    }),
    BatchWriteCommand: (i) => {
      for (const [n, reqs] of Object.entries<any>(i.RequestItems)) {
        for (const r of reqs) {
          if (r.PutRequest) put(n, r.PutRequest.Item);
          else tbl(n).delete(idOf(n, r.DeleteRequest.Key));
        }
      }
      return {};
    },
    TransactWriteCommand: (i) => transact(i),
  };

  const ddb = {
    send: vi.fn(async (cmd: any) => {
      const name = cmd.constructor.name;
      calls.push({ cmd: name, input: cmd.input });
      const h = handlers[name];
      if (!h) throw new Error(`fakeDdb: unsupported command ${name}`);
      return h(cmd.input);
    }),
  };

  return {
    ddb,
    calls,
    hooks,
    put,
    get,
    all: (n: string) => [...tbl(n).values()].map((x) => structuredClone(x)),
    ledger: (userId: string, key: string) => get(TABLES.INGEST_TABLE, { userId, key }),
    reset: () => {
      tables.clear();
      calls.length = 0;
      hooks.beforeTransact = undefined;
      hooks.failTransactWith = undefined;
    },
  };
}
