// Explicit synthetic tool-calling capability check. Two model calls; no household writes or sends.
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {callAgent,strictObject} from '../src/agent-model.ts';
loadEnvironment();const config=new Settings(privateDirectory()).azure();
const tools=[{type:'function' as const,name:'read_fixture',description:'Read the fixture flag. Must call this before answering.',parameters:strictObject({}),strict:true as const}];
const input:Record<string,unknown>[]=[{role:'user',content:'Call read_fixture and report its flag.'}];
const base={model:config.deployment,instructions:'Use the fixture tool. Do not guess its result.',tools,parallel_tool_calls:false as const,max_output_tokens:400,reasoning:{effort:'none' as const},store:false as const};
const first=await callAgent(config,{...base,input});const call=first.output.find(i=>i.type==='function_call'&&i.name==='read_fixture');
if(!call){console.log(JSON.stringify({toolCallSupported:false,status:first.status,reason:first.reason}));process.exitCode=1;}
else{
  input.push({type:'function_call',name:call.name,call_id:call.call_id,arguments:call.arguments},{type:'function_call_output',call_id:call.call_id,output:JSON.stringify({flag:'fixture-success'})});
  const second=await callAgent(config,{...base,input});const passed=second.status==='completed'&&second.text.includes('fixture-success');
  console.log(JSON.stringify({toolCallSupported:true,toolResultContinuation:passed,totalTokens:(first.usage?.totalTokens || 0)+(second.usage?.totalTokens || 0),whatsappSends:0}));if(!passed)process.exitCode=1;
}
