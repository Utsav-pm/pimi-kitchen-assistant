import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';

// Safe operational view only; original prompts/answers remain in the private database.
loadEnvironment();
const settings = new Settings(privateDirectory());
const client = databaseClient(settings.databaseUrl());
try {
  await client.connect();
  await client.query('BEGIN READ ONLY');
  const summary = await client.query(`SELECT count(*)::int AS runs,
    count(*) FILTER(WHERE purpose='owner_reply')::int AS owner_runs,
    count(*) FILTER(WHERE status='completed')::int AS completed,
    count(*) FILTER(WHERE total_tokens IS NULL)::int AS runs_without_usage,
    coalesce(sum(total_tokens),0)::text AS reported_total_tokens,
    count(*) FILTER(WHERE estimated_cost_usd IS NULL)::int AS runs_without_verified_cost FROM model_runs`);
  const recent = await client.query(`SELECT r.purpose,r.status,r.deployment,r.returned_model,r.started_at,r.duration_ms,
    r.input_tokens,r.output_tokens,r.total_tokens,jsonb_array_length(r.request_payload->'input') AS context_items,
    r.failure_reason,r.provider_code,
    EXISTS(SELECT 1 FROM outbound_operations o WHERE o.model_run_key=r.run_key AND o.status='accepted') AS whatsapp_accepted,
    EXISTS(SELECT 1 FROM outbound_operations o JOIN message_events e ON e.message_id=o.message_id
      WHERE o.model_run_key=r.run_key AND e.event_type='delivered') AS whatsapp_delivered,
    EXISTS(SELECT 1 FROM outbound_operations o JOIN message_events e ON e.message_id=o.message_id
      WHERE o.model_run_key=r.run_key AND e.event_type='read') AS whatsapp_read
    FROM model_runs r ORDER BY r.started_at DESC LIMIT 10`);
  await client.query('COMMIT');
  console.log(JSON.stringify({ enabled: settings.azure().enabled, summary: summary.rows[0], recent: recent.rows }, null, 2));
} catch { console.error('Could not verify Azure evidence. No prompts, answers, or credentials printed.'); process.exitCode = 1; }
finally { await client.end().catch(() => {}); }
