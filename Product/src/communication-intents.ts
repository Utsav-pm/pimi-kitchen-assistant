import {createHash} from 'node:crypto';
import type {AgentRecord,MessageDraft} from './agent-state.ts';
import type {ThreadLink} from './coordination-threads.ts';
export const intentPolicy='obligation-intent-v1';
export function communicationIntent(message:MessageDraft,records:AgentRecord[],home:string,sourceKey:string,focusThread?:string){
  const task=records.find(r=>r.kind==='task'&&r.id===message.taskId);
  const links=message.threadLinks as ThreadLink[]||[];
  // Stable semantic versions, not prose/model-run IDs. Text and audio share this reservation.
  const obligations=links.filter(l=>l.kind!=='notice').map(l=>{
    const thread=records.find(r=>r.kind==='thread'&&r.id===l.threadId);
    return {id:l.threadId,kind:l.kind,version:l.kind==='answer'?l.answerVersion:{answer:(thread?.answers as {version:number}[]||[]).at(-1)?.version||0,
      clarification:(thread?.assessments as {relation:string;sourceKeys:string[]}[]||[]).filter(a=>a.relation==='ambiguous').at(-1)?.sourceKeys||[]}};
  });
  const taskVersion=task?{date:task.date,meals:task.mealIds,items:task.items,shopping:task.shopping,stock:task.stock,ownerPlanning:task.ownerPlanning,ownerStockDecision:task.ownerStockDecision}:null;
  const identity={home,binding:message.binding,purpose:message.purpose,menus:message.menuCategories||[],
    obligation:obligations.length?obligations:message.purpose==='reply'?{sourceKey}:focusThread?{thread:focusThread}:message.taskId?{taskId:message.taskId}:{sourceKey},
    version:message.purpose==='reply'?null:taskVersion};
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}
