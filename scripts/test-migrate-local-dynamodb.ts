/** Isolated tests; no real database is contacted. */
import assert from 'node:assert/strict';
import { CreateTableCommand, DescribeTableCommand, DescribeTimeToLiveCommand, ListTablesCommand, PutItemCommand, ScanCommand } from '@aws-sdk/client-dynamodb';
import { migrateLocalTables } from './migrate-local-dynamodb';

type RecordTable = { schema: any; items: any[]; ttl?: string };
class FakeDynamo {
  records: Record<string, RecordTable>;
  writes = 0;
  constructor(records: Record<string, RecordTable> = {}) { this.records = records; }
  async send(command: any): Promise<any> {
    const input = command.input;
    if (command instanceof ListTablesCommand) {
      const names = Object.keys(this.records).sort();
      const offset = input.ExclusiveStartTableName ? names.indexOf(input.ExclusiveStartTableName) + 1 : 0;
      return { TableNames: names.slice(offset, offset + 1), LastEvaluatedTableName: offset + 1 < names.length ? names[offset] : undefined };
    }
    if (command instanceof DescribeTableCommand) return { Table: this.records[input.TableName].schema };
    if (command instanceof DescribeTimeToLiveCommand) return { TimeToLiveDescription: { TimeToLiveStatus: this.records[input.TableName].ttl || 'DISABLED' } };
    if (command instanceof ScanCommand) {
      const items = this.records[input.TableName].items;
      const offset = input.ExclusiveStartKey ? Number(input.ExclusiveStartKey.offset.N) : 0;
      const page = items.slice(offset, offset + 1);
      return { Items: page, LastEvaluatedKey: offset + 1 < items.length ? { offset: { N: String(offset + 1) } } : undefined };
    }
    if (command instanceof CreateTableCommand) {
      this.writes++;
      if (this.records[input.TableName]) throw new Error('already exists');
      this.records[input.TableName] = { schema: { ...input, TableStatus: 'ACTIVE' }, items: [] };
      return {};
    }
    if (command instanceof PutItemCommand) {
      this.writes++;
      assert.equal(input.ConditionExpression, 'attribute_not_exists(#pk)');
      const table = this.records[input.TableName];
      const keys = table.schema.KeySchema.map((key: any) => key.AttributeName);
      if (table.items.some(item => keys.every((key: string) => JSON.stringify(item[key]) === JSON.stringify(input.Item[key])))) throw new Error('conditional failure');
      table.items.push(input.Item);
      return {};
    }
    throw new Error(`Unexpected command ${command.constructor.name}`);
  }
}

const schema = {
  TableStatus: 'ACTIVE',
  AttributeDefinitions: [{ AttributeName: 'tenantId', AttributeType: 'S' }, { AttributeName: 'agentId', AttributeType: 'S' }, { AttributeName: 'state', AttributeType: 'S' }],
  KeySchema: [{ AttributeName: 'tenantId', KeyType: 'HASH' }, { AttributeName: 'agentId', KeyType: 'RANGE' }],
  GlobalSecondaryIndexes: [{ IndexName: 'StateIndex', KeySchema: [{ AttributeName: 'state', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' }, IndexStatus: 'ACTIVE' }],
};
const records = [
  { tenantId: { S: 'a' }, agentId: { S: 'one' }, state: { S: 'draft' }, large: { S: 'x'.repeat(300_000) }, binary: { B: new Uint8Array([1, 2, 3]) } },
  { tenantId: { S: 'b' }, agentId: { S: 'two' }, state: { S: 'active' }, number: { N: '123456789012345678901234' } },
];

async function main() {
  const source = new FakeDynamo({ agents: { schema, items: records }, second: { schema, items: [] } });
  const target = new FakeDynamo();
  const preview = await migrateLocalTables(source, target);
  assert.deepEqual(preview.map(p => [p.name, p.sourceCount]), [['agents', 2], ['second', 0]]);
  assert.equal(target.writes, 0, 'dry run must not write');
  await migrateLocalTables(source, target, true);
  assert.equal(target.records.agents.items.length, 2);
  assert.deepEqual(target.records.agents.items[0], records[0]);
  assert.equal(target.records.agents.schema.GlobalSecondaryIndexes[0].IndexName, 'StateIndex');

  const emptyTarget = new FakeDynamo({ agents: { schema, items: [] } });
  await migrateLocalTables(new FakeDynamo({ agents: { schema, items: records } }), emptyTarget, true);
  assert.equal(emptyTarget.records.agents.items.length, 2, 'compatible empty target can be used');

  const occupied = new FakeDynamo({ agents: { schema, items: [records[0]] } });
  await assert.rejects(() => migrateLocalTables(source, occupied, true), /not empty/);
  assert.equal(occupied.writes, 0, 'conflicts are detected before creating other tables');
  const incompatible = new FakeDynamo({ agents: { schema: { ...schema, KeySchema: [{ AttributeName: 'agentId', KeyType: 'HASH' }] }, items: [] } });
  await assert.rejects(() => migrateLocalTables(source, incompatible, true), /different schema/);
  assert.equal(incompatible.writes, 0);
  const ttlSource = new FakeDynamo({ agents: { schema, items: [], ttl: 'ENABLED' } });
  await assert.rejects(() => migrateLocalTables(ttlSource, new FakeDynamo(), true), /TTL/);
  console.log('PASS: dry run, pagination, typed large items, indexes, empty targets, conflicts and TTL');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
