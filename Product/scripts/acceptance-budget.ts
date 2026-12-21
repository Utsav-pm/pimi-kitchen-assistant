import {readFileSync,writeFileSync,renameSync,openSync,closeSync,unlinkSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
export type PaidKind='model'|'voice'|'transcription';
export class AcceptanceBudget{
  readonly path:string;readonly lock:string;private data:any;private closed=false;
  constructor(root:string,approveFull=false){
    this.path=join(root,'budget.json');this.lock=join(root,'running.lock');const fd=openSync(this.lock,'wx',0o600);closeSync(fd);
    try{this.data=JSON.parse(readFileSync(this.path,'utf8'));
      if(approveFull&&!this.data.acceptanceRound){
        if(this.data.model!==64||this.data.voice!==3)throw Error('Approval baseline changed; inspect usage before changing a ceiling.');
        this.data.acceptanceRound={id:'held-build-acceptance-2026-10-11',baseline:{model:64,voice:3,transcription:0},limits:{model:244,voice:6,transcription:3}};
        this.data.acceptanceTranscriptions=0;this.data.modelLimit=244;this.save();
      }
      if(this.data.acceptanceRound?.id!=='held-build-acceptance-2026-10-11'||JSON.stringify(this.data.acceptanceRound.limits)!==JSON.stringify({model:244,voice:6,transcription:3}))throw Error('This acceptance round has no matching explicit approval.');
      for(const kind of ['model','voice','transcription'] as const){const value=this.data[kind==='transcription'?'acceptanceTranscriptions':kind];if(!Number.isSafeInteger(value)||value<this.data.acceptanceRound.baseline[kind]||value>this.data.acceptanceRound.limits[kind])throw Error('Invalid persisted usage counter.');}
    }catch(error){this.close();throw error;}
  }
  private save(){const temporary=`${this.path}.${randomUUID()}.tmp`;writeFileSync(temporary,JSON.stringify(this.data)+'\n',{mode:0o600,flag:'wx',flush:true});renameSync(temporary,this.path);}
  used(kind:PaidKind):number{return Number(this.data[kind==='transcription'?'acceptanceTranscriptions':kind]||0);}
  remaining(kind:PaidKind){return this.data.acceptanceRound.limits[kind]-this.used(kind);}
  reserve(kind:PaidKind){if(this.closed)throw Error('Budget closed.');if(this.remaining(kind)<=0)throw Error(`approved_${kind}_budget_exhausted`);const field=kind==='transcription'?'acceptanceTranscriptions':kind;this.data[field]=this.used(kind)+1;this.save();}
  summary(){return {model:this.used('model'),voice:this.used('voice'),roundTranscriptions:this.used('transcription'),limits:this.data.acceptanceRound.limits};}
  close(){if(!this.closed){this.closed=true;unlinkSync(this.lock);}}
}

// Separately approved six-request follow-up. The exhausted original ledger is immutable.
export class StockCorrectionBudget{
  readonly path:string;readonly lock:string;private data:{id:string;model:number;limit:number;historicalModelTotal:number;completionApproved?:boolean};private closed=false;
  constructor(root:string,approved=false,approveCompletion=false){
    this.path=join(root,'stock-correction-budget.json');this.lock=join(root,'running.lock');const fd=openSync(this.lock,'wx',0o600);closeSync(fd);
    try{
      const history=JSON.parse(readFileSync(join(root,'budget.json'),'utf8'));
      if(history.model!==244||history.modelLimit!==244)throw Error('Supplemental approval baseline differs.');
      if(!existsSync(this.path)){
        if(!approved)throw Error('Explicit six-request stock-correction approval required.');
        writeFileSync(this.path,JSON.stringify({id:'stock-recipe-2026-10-12',model:0,limit:6,historicalModelTotal:244})+'\n',{mode:0o600,flag:'wx',flush:true});
      }
      this.data=JSON.parse(readFileSync(this.path,'utf8'));
      if(this.data.id!=='stock-recipe-2026-10-12'||![6,9].includes(this.data.limit)||(this.data.limit===9)!==(this.data.completionApproved===true)||this.data.historicalModelTotal!==244||!Number.isSafeInteger(this.data.model)||this.data.model<0||this.data.model>this.data.limit)throw Error('Supplemental ledger differs from approved scope.');
      if(approveCompletion&&!this.data.completionApproved){
        if(this.data.model!==6||this.data.limit!==6)throw Error('Three-request completion approval baseline differs.');
        this.data.limit=9;this.data.completionApproved=true;this.save();
      }
    }catch(error){this.close();throw error;}
  }
  remaining(){return this.data.limit-this.data.model;}
  private save(){const temporary=`${this.path}.${randomUUID()}.tmp`;writeFileSync(temporary,JSON.stringify(this.data)+'\n',{mode:0o600,flag:'wx',flush:true});renameSync(temporary,this.path);}
  reserve(){
    if(this.closed||this.remaining()<=0)throw Error('approved_stock_correction_budget_exhausted');
    this.data.model++;this.save();
  }
  summary(){return {...this.data,cumulativeModelTotal:this.data.historicalModelTotal+this.data.model};}
  close(){if(!this.closed){this.closed=true;unlinkSync(this.lock);}}
}

// Owner-approved full-conversation check; never modifies either earlier ledger.
export class CrossDayBudget{
  readonly path:string;readonly lock:string;private data:{id:string;model:number;limit:number;priorModelTotal:number;completionApproved?:boolean};private closed=false;
  constructor(root:string,approved=false,approveCompletion=false){
    this.path=join(root,'cross-day-budget.json');this.lock=join(root,'running.lock');const fd=openSync(this.lock,'wx',0o600);closeSync(fd);
    try{
      const original=JSON.parse(readFileSync(join(root,'budget.json'),'utf8')),stock=JSON.parse(readFileSync(join(root,'stock-correction-budget.json'),'utf8'));
      if(original.model!==244||original.modelLimit!==244||stock.model!==9||stock.limit!==9||stock.historicalModelTotal!==244||stock.completionApproved!==true)throw Error('Cross-day approval baseline differs.');
      if(!existsSync(this.path)){
        if(!approved)throw Error('Explicit twenty-one-request conversation approval required.');
        writeFileSync(this.path,JSON.stringify({id:'cross-day-conversation-2026-10-14',model:0,limit:21,priorModelTotal:253})+'\n',{mode:0o600,flag:'wx',flush:true});
      }
      this.data=JSON.parse(readFileSync(this.path,'utf8'));
      if(this.data.id!=='cross-day-conversation-2026-10-14'||![21,29].includes(this.data.limit)||(this.data.limit===29)!==(this.data.completionApproved===true)||this.data.priorModelTotal!==253||!Number.isSafeInteger(this.data.model)||this.data.model<0||this.data.model>this.data.limit)throw Error('Cross-day ledger differs from approval.');
      if(approveCompletion&&!this.data.completionApproved){
        if(this.data.model!==20||this.data.limit!==21)throw Error('Eight-request completion approval baseline differs.');
        this.data.limit=29;this.data.completionApproved=true;this.save();
      }
    }catch(error){this.close();throw error;}
  }
  remaining(){return this.data.limit-this.data.model;}
  private save(){const temporary=`${this.path}.${randomUUID()}.tmp`;writeFileSync(temporary,JSON.stringify(this.data)+'\n',{mode:0o600,flag:'wx',flush:true});renameSync(temporary,this.path);}
  reserve(){
    if(this.closed||this.remaining()<=0)throw Error('approved_cross_day_budget_exhausted');this.data.model++;
    this.save();
  }
  summary(){return {...this.data,cumulativeModelTotal:this.data.priorModelTotal+this.data.model};}
  close(){if(!this.closed){this.closed=true;unlinkSync(this.lock);}}
}

// Separate fixed approval for the coordination foundation. Never reads or edits
// earlier allowance files, and repeated approval flags never replenish it.
export class CoordinationBudget{
  readonly path:string;readonly lock:string;private closed=false;
  private data:{id:string;used:number;limit:number;completionApproved?:boolean};
  constructor(root:string,approved=false,approveCompletion=false){
    this.path=join(root,'coordination-budget.json');this.lock=join(root,'coordination-running.lock');const fd=openSync(this.lock,'wx',0o600);closeSync(fd);
    try{
      if(!existsSync(this.path)){if(!approved)throw Error('Explicit 48-request coordination approval required.');writeFileSync(this.path,JSON.stringify({id:'coordination-foundation-2026-10-16',used:0,limit:48})+'\n',{mode:0o600,flag:'wx',flush:true});}
      this.data=JSON.parse(readFileSync(this.path,'utf8'));
      if(this.data.id!=='coordination-foundation-2026-10-16'||![48,54].includes(this.data.limit)||(this.data.limit===54)!==(this.data.completionApproved===true)||!Number.isSafeInteger(this.data.used)||this.data.used<0||this.data.used>this.data.limit)throw Error('Coordination budget differs from approval.');
      if(approveCompletion&&!this.data.completionApproved){if(this.data.used!==48||this.data.limit!==48)throw Error('Six-request completion baseline differs.');this.data.limit=54;this.data.completionApproved=true;const temporary=`${this.path}.${randomUUID()}.tmp`;writeFileSync(temporary,JSON.stringify(this.data)+'\n',{mode:0o600,flag:'wx',flush:true});renameSync(temporary,this.path);}
    }catch(error){this.close();throw error;}
  }
  remaining(){return this.data.limit-this.data.used;}
  reserve(){if(this.closed||this.remaining()<=0)throw Error('approved_coordination_budget_exhausted');this.data.used++;const temporary=`${this.path}.${randomUUID()}.tmp`;writeFileSync(temporary,JSON.stringify(this.data)+'\n',{mode:0o600,flag:'wx',flush:true});renameSync(temporary,this.path);}
  summary(){return {...this.data};}
  close(){if(!this.closed){this.closed=true;unlinkSync(this.lock);}}
}

// Owner-approved 17 October reliability round. Reservations survive uncertain
// requests and restarts; repeated --approved never replenishes the allowance.
export class ReliabilityBudget{
  readonly path:string;readonly lock:string;private closed=false;
  private data:{id:string;used:Record<PaidKind,number>;limits:Record<PaidKind,number>};
  constructor(root:string,approved=false){
    this.path=join(root,'reliability-budget.json');this.lock=join(root,'reliability-running.lock');closeSync(openSync(this.lock,'wx',0o600));
    try{
      if(!existsSync(this.path)){if(!approved)throw Error('Explicit reliability testing approval required.');writeFileSync(this.path,JSON.stringify({id:'coordination-reliability-2026-10-17',used:{model:0,voice:0,transcription:0},limits:{model:120,voice:6,transcription:6}}),{mode:0o600,flag:'wx',flush:true});}
      this.data=JSON.parse(readFileSync(this.path,'utf8'));
      if(this.data.id!=='coordination-reliability-2026-10-17'||JSON.stringify(this.data.limits)!==JSON.stringify({model:120,voice:6,transcription:6})||Object.entries(this.data.used).length!==3)throw Error('Reliability allowance differs from approval.');
      for(const kind of ['model','voice','transcription'] as const)if(!Number.isSafeInteger(this.data.used[kind])||this.data.used[kind]<0||this.data.used[kind]>this.data.limits[kind])throw Error('Invalid reliability usage.');
    }catch(e){this.close();throw e;}
  }
  remaining(kind:PaidKind='model'){return this.data.limits[kind]-this.data.used[kind];}
  reserve(kind:PaidKind='model'){if(this.closed||this.remaining(kind)<=0)throw Error(`approved_reliability_${kind}_budget_exhausted`);this.data.used[kind]++;const temp=`${this.path}.${randomUUID()}.tmp`;writeFileSync(temp,JSON.stringify(this.data),{mode:0o600,flag:'wx',flush:true});renameSync(temp,this.path);}
  summary(){return structuredClone(this.data);}
  close(){if(!this.closed){this.closed=true;unlinkSync(this.lock);}}
}
