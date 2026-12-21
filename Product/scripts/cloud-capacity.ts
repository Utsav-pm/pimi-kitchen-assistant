// Content-free, read-only sizing of the existing configured local database.
// No conversation, request/response body, credential or identity is selected.
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {databaseClient} from '../src/postgres.ts';
import {postgresEnvironment} from '../src/local-database.ts';

loadEnvironment();const settings=new Settings(privateDirectory());
if(settings.storageBackend()!=='postgres')throw Error('Configured PostgreSQL storage is required.');
const connection=settings.databaseUrl();postgresEnvironment(connection);
const client=databaseClient(connection);
try {
  await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const size=await client.query('SELECT pg_database_size(current_database())::text AS bytes');
  const groups=await client.query(`SELECT kind,count(*)::int AS events,
    sum(octet_length(payload::text))::text AS json_bytes,
    sum(pg_column_size(payload))::text AS stored_payload_bytes,
    max(octet_length(payload::text)) AS largest_json_bytes
    FROM capture_events GROUP BY kind ORDER BY sum(octet_length(payload::text)) DESC`);
  await client.query('COMMIT');
  console.log(JSON.stringify({at:new Date().toISOString(),databaseBytes:Number(size.rows[0].bytes),
    eventJsonBytes:groups.rows.reduce((sum,row)=>sum+Number(row.json_bytes),0),
    groups:groups.rows.map(row=>({kind:row.kind,events:row.events,jsonBytes:Number(row.json_bytes),storedPayloadBytes:Number(row.stored_payload_bytes),largestJsonBytes:row.largest_json_bytes})),
    scope:'Aggregate byte sizing only; not process RSS, future traffic or cloud capacity acceptance.'},null,2));
} catch {console.error('Read-only sizing did not complete; no data changes were requested.');process.exitCode=1;}
finally {await client.end().catch(()=>{});}
