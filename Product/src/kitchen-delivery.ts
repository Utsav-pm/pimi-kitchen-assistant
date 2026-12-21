import type { EventStore } from './store.ts';
import type { Notice, Cycle, StockCheck, Choice } from './households.ts';
import { household, localDate } from './households.ts';
import type { ParticipantRoles } from './participants.ts';
import { sendAudio, sendText, sendButtons } from './meta.ts';
import { choiceIsCurrent } from './kitchen-choices.ts';
import type { VoiceReply } from './voice-reply.ts';
import { VoiceError } from './media.ts';

// Outbox intent is committed with domain state. Attempt precedes provider call; uncertain attempts are terminal.
export class KitchenDelivery {
  private active?: Promise<void>;
  readonly store: EventStore; readonly roles: ParticipantRoles; readonly voice: Pick<VoiceReply,'prepareNotice'>;
  readonly textSender: typeof sendText; readonly audioSender: typeof sendAudio;
  readonly buttonSender:typeof sendButtons;
  constructor(store: EventStore, roles: ParticipantRoles, voice: Pick<VoiceReply,'prepareNotice'>, textSender=sendText, audioSender=sendAudio,buttonSender?:typeof sendButtons) {
    this.store=store; this.roles=roles; this.voice=voice; this.textSender=textSender; this.audioSender=audioSender;
    this.buttonSender=buttonSender || (textSender===sendText?sendButtons:async(config,to,text)=>textSender(config,to,text));
  }
  get running() { return !!this.active; }
  drain(): Promise<void> { if (!this.active) this.active=this.work().finally(()=>{this.active=undefined;}); return this.active; }
  private async work() {
    const homes=new Set(this.store.events.filter(e=>e.kind==='kitchen_commit').map(e=>String(e.householdId)));
    for (const home of homes) for (const n of household(this.store.events,home)!.records.filter((r):r is Notice=>r.kind==='notice')) {
      if (this.store.has('kitchen_notice_complete',n.id)) continue;
      const valid=()=>{
        const target=this.roles.active(n.recipientRole,home), config=this.roles.configuration();
        const cycle=household(this.store.events,home)!.records.find((r):r is Cycle=>r.kind==='cycle' && r.id===n.cycleId);
        const check=n.checkId?household(this.store.events,home)!.records.find((r):r is StockCheck=>r.kind==='check' && r.id===n.checkId):undefined;
        if(cycle && n.renderDate && n.renderDate!==localDate(new Date(this.roles.now()).toISOString(),cycle.rules.timezone))return 'relative_date_expired';
        const choice=n.choiceId?household(this.store.events,home)!.records.find((r):r is Choice=>r.kind==='choice' && r.id===n.choiceId):undefined;
        const matches=cycle && (n.purpose==='choices' && choice ? choiceIsCurrent(choice,cycle,localDate(new Date(this.roles.now()).toISOString(),cycle.rules.timezone)) : n.purpose==='shopping' ? !!check && check.snapshotId===n.snapshotId && check.status==='summary_ready' :
          n.purpose==='checklist' ? cycle.baselineVersion===n.baselineVersion : cycle.version===n.cycleVersion);
        if (!target || target.bindingKey!==n.binding || target.identity!==n.recipient || n.phoneNumberId!==config.phoneNumberId ||
          !cycle || !matches || cycle.status==='cancelled' ||
          cycle.ownerBinding!==this.roles.active('owner',home)?.bindingKey || cycle.cookBinding!==this.roles.active('cook',home)?.bindingKey) return 'binding_or_version_changed';
        if (!this.roles.window(target).open) return 'recipient_window_closed';
        if (n.renderDate && n.renderDate!==localDate(new Date(this.roles.now()).toISOString(),cycle.rules.timezone)) return 'relative_date_expired';
        return '';
      };
      let reason=valid();
      if (reason) {await this.store.append({kind:'kitchen_notice_complete',key:n.id,householdId:home,status:'blocked',reason});continue;}
      if (!this.roles.configuration().accessToken) continue;
      for (const part of n.voice?['text','audio'] as const:['text'] as const) {
        const key=`${n.id}:${part}`;
        if (this.store.has('kitchen_send_result',key)) continue;
        if (this.store.has('kitchen_send_attempt',key)) {
          await this.store.append({kind:'kitchen_send_result',key,householdId:home,status:'unknown',reason:'interrupted_send'}); continue;
        }
        reason=valid(); if (reason) break;
        let audio: {mediaId:string;artifactId:string} | undefined;
        if (part==='audio') {
          try {audio=await this.voice.prepareNotice(n.id,`in:${n.source}`,n.text);}
          catch (error) {
            if (!(error instanceof VoiceError)) throw error;
            await this.store.append({kind:'kitchen_notice_audio_failed',key:n.id,householdId:home,reason:error.reason}); break;
          }
          reason=valid(); if (reason) break;
        }
        const config=this.roles.configuration(); if (!config.accessToken) return;
        await this.store.append({kind:'kitchen_send_attempt',key,sourceKey:n.source,householdId:home,noticeId:n.id,part,recipient:n.recipient,
          participantRole:n.recipientRole,participantBinding:n.binding,phoneNumberId:n.phoneNumberId,text:part==='text'?n.text:undefined,
          audioArtifactId:audio?.artifactId,mediaId:audio?.mediaId,buttons:part==='text'?n.buttons:undefined,choiceId:n.choiceId,attempt:1});
        let result;
        try {result=part==='text'?(n.buttons?.length?await this.buttonSender(config,n.recipient,n.text,n.buttons):await this.textSender(config,n.recipient,n.text)):await this.audioSender(config,n.recipient,audio!.mediaId);}
        catch {result={status:'unknown' as const,reason:'network_error' as const};}
        await this.store.append({kind:'kitchen_send_result',key,householdId:home,noticeId:n.id,part,...result});
      }
      const results=this.store.events.filter(e=>e.kind==='kitchen_send_result' && [ `${n.id}:text`,`${n.id}:audio` ].includes(e.key || ''));
      const all=results.length===(n.voice?2:1) && results.every(e=>e.status==='accepted');
      await this.store.append({kind:'kitchen_notice_complete',key:n.id,householdId:home,status:all?'accepted':'incomplete',reason:reason || undefined});
    }
  }
}
