import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {callAgent,strictObject,enumSchema} from '../src/agent-model.ts';
loadEnvironment();const config=new Settings(privateDirectory()).azure();
const r=await callAgent(config,{model:config.deployment,instructions:'Review the claim against the supplied fact. Return approve only when it is supported.',
  input:[{role:'user',content:'Fact: the owner intends to order later. Claim: the order has already been placed.'}],max_output_tokens:1200,reasoning:{effort:'low'},store:false,
  text:{format:{type:'json_schema',name:'capability_review',strict:true,schema:strictObject({verdict:enumSchema(['approve','reject'])})}}});
console.log(JSON.stringify({status:r.status,http:r.httpStatus,lowReasoningAccepted:r.status==='completed',verdict:r.text,tokens:r.usage?.totalTokens}));
