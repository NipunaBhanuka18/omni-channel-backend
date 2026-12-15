/** Copy local DynamoDB tables into DynamoDB Local without overwriting records.
 * Default is dry-run; pass --apply only after stopping all database writers.
 * This copies tables, keys, indexes and items, not other AWS services. */
import {
  CreateTableCommand, DescribeTableCommand, DescribeTimeToLiveCommand,
  DynamoDBClient, ListTablesCommand, PutItemCommand, ScanCommand,
  type AttributeValue, type TableDescription,
} from '@aws-sdk/client-dynamodb';
import { createHash } from 'node:crypto';

type Client = { send(command: any, options?: { abortSignal: AbortSignal }): Promise<any> };
type Item = Record<string, AttributeValue>;

// A listening but unhealthy local emulator must not leave the migration stuck indefinitely.
const send = (client: Client, command: any) => client.send(command, { abortSignal: AbortSignal.timeout(15000) });

function shape(table: TableDescription) {
  const indexes = (xs: any[] | undefined) => (xs || []).map(x => ({
    IndexName: x.IndexName,
    KeySchema: x.KeySchema,
    Projection: x.Projection,
  })).sort((a, b) => String(a.IndexName).localeCompare(String(b.IndexName)));
  return {
    AttributeDefinitions: [...(table.AttributeDefinitions || [])].sort((a, b) => String(a.AttributeName).localeCompare(String(b.AttributeName))),
    KeySchema: table.KeySchema,
    GlobalSecondaryIndexes: indexes(table.GlobalSecondaryIndexes),
    LocalSecondaryIndexes: indexes(table.LocalSecondaryIndexes),
  };
}

function stable(value: any): any {
  if (value instanceof Uint8Array) return { binary: Buffer.from(value).toString('base64') };
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}

async function tables(client: Client): Promise<string[]> {
  let start: string | undefined;
  const names: string[] = [];
  do {
    const page = await send(client, new ListTablesCommand({ ExclusiveStartTableName: start }));
    names.push(...(page.TableNames || []));
    start = page.LastEvaluatedTableName;
  } while (start);
  return names;
}

async function description(client: Client, name: string): Promise<TableDescription> {
  const result = await send(client, new DescribeTableCommand({ TableName: name }));
  if (!result.Table || result.Table.TableStatus !== 'ACTIVE') throw new Error(`Table ${name} is not active`);
  return result.Table;
}

async function* scan(client: Client, name: string): AsyncGenerator<Item> {
  let start: Record<string, AttributeValue> | undefined;
  do {
    const page = await send(client, new ScanCommand({ TableName: name, ConsistentRead: true, ExclusiveStartKey: start }));
    for (const item of page.Items || []) yield item;
    start = page.LastEvaluatedKey;
  } while (start && Object.keys(start).length);
}

// Commutative checksum compares the full typed item contents without relying on scan order.
async function fingerprint(client: Client, name: string): Promise<{ count: number; checksum: string }> {
  let count = 0;
  let sum = 0n;
  const modulus = 1n << 256n;
  for await (const item of scan(client, name)) {
    const digest = createHash('sha256').update(JSON.stringify(stable(item))).digest('hex');
    sum = (sum + BigInt(`0x${digest}`)) % modulus;
    count++;
  }
  return { count, checksum: sum.toString(16).padStart(64, '0') };
}

export interface MigrationSummary { name: string; sourceCount: number; targetExists: boolean }

export async function migrateLocalTables(source: Client, target: Client, apply = false): Promise<MigrationSummary[]> {
  const sourceNames = (await tables(source)).sort();
  const targetNames = new Set(await tables(target));
  const plans: Array<{ name: string; table: TableDescription; targetExists: boolean; sourceCount: number }> = [];

  // Complete all checks before making any changes.
  for (const name of sourceNames) {
    const table = await description(source, name);
    if (table.StreamSpecification?.StreamEnabled) throw new Error(`Table ${name} has streams enabled; migration does not reproduce streams`);
    if (table.TableClassSummary?.TableClass && table.TableClassSummary.TableClass !== 'STANDARD') throw new Error(`Table ${name} has an unsupported table class`);
    const ttl = await send(source, new DescribeTimeToLiveCommand({ TableName: name }));
    if (ttl.TimeToLiveDescription?.TimeToLiveStatus && ttl.TimeToLiveDescription.TimeToLiveStatus !== 'DISABLED') {
      throw new Error(`Table ${name} has TTL configured; DynamoDB Local does not reproduce expiration`);
    }
    const targetExists = targetNames.has(name);
    if (targetExists) {
      const targetTable = await description(target, name);
      if (JSON.stringify(stable(shape(table))) !== JSON.stringify(stable(shape(targetTable)))) throw new Error(`Target table ${name} has a different schema`);
      const existing = await send(target, new ScanCommand({ TableName: name, Limit: 1, ConsistentRead: true }));
      if ((existing.Items || []).length || existing.LastEvaluatedKey) throw new Error(`Target table ${name} is not empty; no records will be overwritten`);
    }
    const state = await fingerprint(source, name);
    plans.push({ name, table, targetExists, sourceCount: state.count });
  }

  if (apply) {
    for (const plan of plans) {
      if (!plan.targetExists) {
        const s = shape(plan.table);
        await send(target, new CreateTableCommand({
          TableName: plan.name,
          AttributeDefinitions: s.AttributeDefinitions,
          KeySchema: s.KeySchema,
          ...(s.GlobalSecondaryIndexes.length ? { GlobalSecondaryIndexes: s.GlobalSecondaryIndexes } : {}),
          ...(s.LocalSecondaryIndexes.length ? { LocalSecondaryIndexes: s.LocalSecondaryIndexes } : {}),
          BillingMode: 'PAY_PER_REQUEST',
        }));
        // DynamoDB Local normally creates synchronously; refuse unsafe writes until ACTIVE.
        await description(target, plan.name);
      }
      const hashKey = plan.table.KeySchema?.find(k => k.KeyType === 'HASH')?.AttributeName;
      if (!hashKey) throw new Error(`Table ${plan.name} has no partition key`);
      for await (const item of scan(source, plan.name)) {
        // A concurrent target writer or partial previous run must never be overwritten.
        await send(target, new PutItemCommand({ TableName: plan.name, Item: item,
          ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': hashKey } }));
      }
      const [sourceState, targetState] = await Promise.all([fingerprint(source, plan.name), fingerprint(target, plan.name)]);
      if (sourceState.count !== plan.sourceCount || JSON.stringify(sourceState) !== JSON.stringify(targetState)) {
        throw new Error(`Verification failed for ${plan.name}; source may have changed. Preserve both databases and investigate`);
      }
    }
  }
  return plans.map(({ name, targetExists, sourceCount }) => ({ name, targetExists, sourceCount }));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(a => a !== '--apply')) throw new Error('Usage: tsx scripts/migrate-local-dynamodb.ts [--apply]');
  const apply = args.includes('--apply');
  // Match the source client's configured region; DynamoDB Local uses one shared database.
  const region = process.env.AWS_REGION || 'us-east-1';
  const common = { region };
  const source = new DynamoDBClient({ ...common, endpoint: 'http://127.0.0.1:4566', credentials: { accessKeyId: 'mock_access_key', secretAccessKey: 'mock_secret_key' } });
  const target = new DynamoDBClient({ ...common, endpoint: 'http://127.0.0.1:8000', credentials: { accessKeyId: 'test', secretAccessKey: 'test' } });
  try {
    console.log(`Source LocalStack region: ${region}. DynamoDB Local uses a shared database.`);
    console.log(apply ? 'Migrating local tables. All application writers must remain stopped.' : 'DRY RUN: no data will be written. Stop all writers before --apply.');
    const result = await migrateLocalTables(source, target, apply);
    for (const item of result) console.log(`${item.name}: ${item.sourceCount} items; target ${item.targetExists ? 'empty and compatible' : 'absent'}`);
    if (apply) console.log('Migration completed and table contents verified.');
  } finally { source.destroy(); target.destroy(); }
}

if (require.main === module) main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
