import { databaseClient } from './postgres.ts';

// Internal read model only. Raw rows never go directly to HTTP/export; review.ts explicitly projects them.
export type ReviewRow = Record<string, any>;
export type ReviewData = { householdId:string; loadedAt:string; truncated:string[]; ownedMessageIds:string[];
  messages:ReviewRow[]; memberships:ReviewRow[]; operations:ReviewRow[]; deliveries:ReviewRow[]; models:ReviewRow[];
  stages:ReviewRow[]; artifacts:ReviewRow[]; records:ReviewRow[]; changes:ReviewRow[]; rules:ReviewRow[]; service:ReviewRow[] };

export async function loadReviewData(connection:string,householdId:string):Promise<ReviewData> {
  const client=databaseClient(connection);
  const data:ReviewData={householdId,loadedAt:new Date().toISOString(),truncated:[],ownedMessageIds:[],messages:[],memberships:[],operations:[],deliveries:[],models:[],stages:[],artifacts:[],records:[],changes:[],rules:[],service:[]};
  const limit=10000;
  const read=async(name:Exclude<keyof ReviewData,'householdId'|'loadedAt'|'truncated'|'ownedMessageIds'>,sql:string,params:unknown[]=[householdId])=>{
    const result=await client.query(`${sql} LIMIT ${limit+1}`,params);
    if(result.rows.length>limit)data.truncated.push(name);
    data[name]=result.rows.slice(0,limit);
  };
  try {
    await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const owned=await client.query('SELECT id FROM messages WHERE household_id=$1',[householdId]);
    data.ownedMessageIds=owned.rows.map(r=>r.id);
    await read('messages',`SELECT id,household_id,direction,participant_role,participant_binding,participant_is_test,message_type,
      original_text,template->>'name' AS template_name,provider_timestamp,recorded_at,artifact_id
      FROM messages WHERE household_id=$1 ORDER BY recorded_at DESC,id DESC`);
    await read('memberships','SELECT household_id,binding_key,role,active,is_test,activated_at,deactivated_at FROM household_memberships WHERE household_id=$1 ORDER BY activated_at DESC');
    await read('operations',`SELECT o.operation_key,o.message_id,o.source_message_id,o.status,o.attempt_count,o.started_at,o.completed_at,
      o.http_status,o.error_code,o.error_subcode,o.reason,o.duration_ms,o.model_run_key
      ,m.household_id FROM outbound_operations o JOIN messages m ON m.id=o.message_id WHERE m.household_id=$1 ORDER BY o.started_at DESC`);
    await read('deliveries',`SELECT e.message_id,e.event_type,e.provider_timestamp,e.recorded_at,e.original_payload->'errors'->0->>'code' AS error_code
      ,m.household_id FROM message_events e JOIN messages m ON m.id=e.message_id WHERE m.household_id=$1 ORDER BY e.recorded_at DESC,e.capture_event_id DESC`);
    await read('models',`SELECT r.run_key,r.source_message_id,r.purpose,r.deployment,r.prompt_version,r.status,r.attempt_count,r.started_at,r.completed_at,
      r.returned_model,r.output_text,r.speech_text,r.input_tokens,r.output_tokens,r.total_tokens,r.cached_input_tokens,r.reasoning_tokens,
      r.http_status,r.provider_code,r.failure_reason,r.duration_ms,r.estimated_cost_usd,r.pricing_basis
      ,m.household_id FROM model_runs r JOIN messages m ON m.id=r.source_message_id WHERE m.household_id=$1 ORDER BY r.started_at DESC`);
    await read('stages',`SELECT v.stage_key,v.source_message_id,v.source_key,v.stage,v.status,v.attempts,v.started_at,v.completed_at,v.duration_ms,
      v.http_status,v.provider_code,v.failure_reason,
      CASE WHEN v.stage='stt' THEN v.request_payload->'file'->>'durationSeconds' END AS submitted_audio_seconds,
      CASE WHEN v.stage='tts' THEN char_length(v.request_payload->>'text') END AS requested_characters
      ,m.household_id FROM voice_stages v JOIN messages m ON m.id=v.source_message_id WHERE m.household_id=$1 ORDER BY v.started_at DESC`);
    await read('artifacts',`SELECT a.id,a.source_message_id,a.source_key,a.kind,a.version,a.storage_key,a.sha256,a.size_bytes,a.mime_type,a.duration_seconds,a.text_content,a.created_at
      ,m.household_id FROM message_artifacts a JOIN messages m ON m.id=a.source_message_id WHERE m.household_id=$1 ORDER BY a.created_at DESC`);
    await read('records','SELECT household_id,id,kind,version,status,source_message_id,payload,capture_event_id FROM kitchen_records WHERE household_id=$1 ORDER BY capture_event_id DESC,id');
    await read('changes',`SELECT e.id,e.kind,e.event_key,e.recorded_at,e.payload FROM capture_events e WHERE e.kind IN
      ('kitchen_commit','kitchen_validation_failed','kitchen_admission','kitchen_notice_complete','kitchen_notice_audio_failed','reply_ready','reply_fallback','reply_skipped','reply_routing','checkin_notification_blocked','checkin_notification_cancelled') AND
      (e.payload->>'householdId'=$1 OR (NOT(e.payload ? 'householdId') AND EXISTS (SELECT 1 FROM messages m WHERE m.household_id=$1 AND
        (m.id='in:'||e.event_key OR m.id='in:'||(e.payload->>'sourceKey'))))) ORDER BY e.id DESC`);
    await read('rules','SELECT household_id,version,rules,capture_event_id FROM household_rule_versions WHERE household_id=$1 ORDER BY version DESC');
    await read('service',`SELECT kind,recorded_at FROM capture_events WHERE kind IN ('service_started','service_stopping','service_stopped','backup_created','backup_failed') ORDER BY id DESC`,[]);
    await client.query('COMMIT');return data;
  } catch {
    await client.query('ROLLBACK').catch(()=>{});throw new Error('Private review data is unavailable.');
  } finally {await client.end().catch(()=>{});}
}
