import type { AzureConfig } from './config.ts';
import { normalizeAzureEndpoint } from './config.ts';

export type AgentTool={type:'function';name:string;description:string;parameters:object;strict:true};
export type AgentInput=Record<string,unknown>;
export type AgentRequest={model:string;instructions:string;input:AgentInput[];tools?:AgentTool[];parallel_tool_calls?:boolean;
  max_output_tokens:number;reasoning:{effort:'none'|'low'};store:false;text?:{format:Record<string,unknown>};maxHttpAttempts?:1|2};
export type AgentResult={status:'completed'|'failed'|'unknown';output:AgentInput[];text:string;response?:Record<string,unknown>;
  responseId?:string;model?:string;reason?:string;httpStatus?:number;durationMs:number;httpAttempts?:number;attemptDurationsMs?:number[];usage?:{inputTokens:number;outputTokens:number;totalTokens:number}};
export async function callAgent(config:AzureConfig,request:AgentRequest,fetcher:typeof fetch=fetch,signal?:AbortSignal):Promise<AgentResult>{
  const start=performance.now(),attemptDurationsMs:number[]=[];let httpAttempts=0;
  const done=(r:Omit<AgentResult,'durationMs'>):AgentResult=>({...r,durationMs:Math.round(performance.now()-start),httpAttempts,attemptDurationsMs:[...attemptDurationsMs]});
  let endpoint:string;
  try{endpoint=normalizeAzureEndpoint(config.endpoint);if(!config.apiKey||request.model!==config.deployment)throw new Error();}
  catch{return done({status:'failed',output:[],text:'',reason:'invalid_agent_configuration'});}
  // One immediate retry when the outcome is unverifiable (timeout, network error, 5xx). Deterministic provider failures are not retried.
  const {maxHttpAttempts=2,...payload}=request;
  for(let attempt=0;attempt<maxHttpAttempts;attempt++){
    if(signal?.aborted)break;
    const attemptStart=performance.now();httpAttempts++;
    try{
      const response=await fetcher(`${endpoint}responses`,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json','api-key':config.apiKey},
        body:JSON.stringify(payload),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(45000)]):AbortSignal.timeout(45000)});
      const body=await response.json() as Record<string,any>;
      attemptDurationsMs.push(Math.round(performance.now()-attemptStart));
      const output=Array.isArray(body.output)?body.output.filter((i:any)=>i&&typeof i==='object'):[];
      const text=output.filter((i:any)=>i.type==='message').flatMap((i:any)=>i.content || []).filter((p:any)=>p.type==='output_text').map((p:any)=>p.text).join('\n');
      const usage=body.usage && ['input_tokens','output_tokens','total_tokens'].every(k=>Number.isFinite(body.usage[k]))?
        {inputTokens:body.usage.input_tokens,outputTokens:body.usage.output_tokens,totalTokens:body.usage.total_tokens}:undefined;
      const result=done({status:response.ok&&body.status==='completed'?'completed':response.status>=500?'unknown':'failed',output,text,
        response:body,responseId:body.id,model:body.model,httpStatus:response.status,usage,
        ...(!response.ok||body.status!=='completed'?{reason:'agent_provider_failure'}:{})});
      if(result.status==='unknown'&&attempt===0)continue;
      return result;
    }catch{if(attemptDurationsMs.length<httpAttempts)attemptDurationsMs.push(Math.round(performance.now()-attemptStart));if(attempt===0&&!signal?.aborted)continue;}
  }
  return done({status:'unknown',output:[],text:'',reason:'agent_request_uncertain'});
}

export const strictObject=(properties:Record<string,unknown>)=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false});
export const stringSchema={type:'string'};
export const nullableString={type:['string','null']};
export const enumSchema=(values:string[])=>({type:'string',enum:values});
export const arraySchema=(items:object)=>({type:'array',items});
