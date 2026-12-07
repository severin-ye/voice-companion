import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MemoryRuleRejectionError, type SumoerMemory } from './memory.js';
import { serializeMemoryCardText, isChineseMemoryCard } from './memory/cards.js';
import type { MemoryRecord } from './memory/evidence.js';

const boundedId = z.string().min(1).max(200);
const OperationSchema = z.object({
  operationId: z.uuid(), target: z.enum(['memory', 'persona']), kind: z.enum(['update', 'delete']),
  memoryId: boundedId.optional(), baseVersion: z.number().int().positive().optional(),
  baseHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  card: z.object({title:z.string().trim().min(1).max(48),content:z.string().trim().min(4).max(2_000),
    kind:z.enum(['fact','preference','interaction','rule'])}).strict().optional(),
  content: z.string().trim().min(1).max(100_000).optional(), createdAt: z.iso.datetime({offset:true}),
}).strict().superRefine((op, ctx) => {
  const valid = op.target === 'memory'
    ? Boolean(op.memoryId && op.baseVersion && !op.content && !op.baseHash && (op.kind === 'delete' ? !op.card : op.card))
    : Boolean(op.kind === 'update' && op.baseHash && op.content && !op.memoryId && !op.baseVersion && !op.card);
  if (op.card && !isChineseMemoryCard(op.card)) ctx.addIssue({code:'custom',message:'Invalid memory card'});
  if (!valid) ctx.addIssue({code:'custom',message:'Invalid operation fields'});
});
export const MemorySyncRequestSchema = z.object({schemaVersion:z.literal(1),storeId:boundedId,dataIdentity:boundedId,operation:OperationSchema}).strict();
export type MemorySyncRequest = z.infer<typeof MemorySyncRequestSchema>;
export type MemorySyncOperation = MemorySyncRequest['operation'];
export type MemorySyncReceipt = {
  operationId: string; status: 'applied'|'conflict'|'rejected'; record?: MemoryRecord|{content:string;hash:string};
  conflict?: {local:MemorySyncOperation;remote:MemoryRecord|{content:string;hash:string};remoteVersion?:number}; errorCode?:string;
};
export class MemorySyncRequestError extends Error {
  readonly statusCode = 400;
  constructor(readonly code:string) { super(code); }
}
type StateStore = {getState(key:string):string|undefined;setState(key:string,value:string):void};
type Persona = {read():string;update(content:string):void};
type Journal = {bodyHash:string;request:MemorySyncRequest;status:'pending'|'completed';receipt?:MemorySyncReceipt;
  before?:MemoryRecord|{content:string;hash:string};after?:{content:string;hash:string}};
const hash = (content:string) => createHash('sha256').update(content).digest('hex');
/** Canonical key ordering makes a retry independent of JSON transport property order. */
function canonical(value:unknown):string {
  if (Array.isArray(value)) return '['+value.map(canonical).join(',')+']';
  if (value && typeof value === 'object') return '{'+Object.entries(value).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>JSON.stringify(k)+':'+canonical(v)).join(',')+'}';
  return JSON.stringify(value);
}

export class MemorySyncService {
  constructor(private readonly options:{store:StateStore;memory:SumoerMemory;persona:Persona;storeId:string;dataIdentity:string}) {}

  async apply(input:unknown):Promise<MemorySyncReceipt> {
    const parsed=MemorySyncRequestSchema.safeParse(input);
    if (!parsed.success) throw new MemorySyncRequestError('invalid_operation');
    const request=parsed.data;
    return this.options.memory.withSyncBarrier(async()=>this.applyLocked(request, hash(canonical(input))));
  }

  private async applyLocked(request:MemorySyncRequest, bodyHash:string):Promise<MemorySyncReceipt> {
    const {store,memory,persona}=this.options, op=request.operation;
    const key=`memory.sync.operation.${op.operationId}`;
    const raw=store.getState(key);
    if (raw) {
      const prior=JSON.parse(raw) as Journal;
      if (prior.bodyHash!==bodyHash) throw new MemorySyncRequestError('operation_id_reused');
      if (prior.status==='completed' && prior.receipt) return prior.receipt;
      // Only marker-backed memory recovery is conclusive. Persona equality alone is not proof of who wrote it.
      if (op.target==='memory') {
        const recovered=await memory.recoverSyncOperation(op.memoryId!,op.operationId,op.baseVersion!,op.card?serializeMemoryCardText(op.card):undefined);
        if (recovered) return this.complete(key,prior,{operationId:op.operationId,status:'applied',record:recovered});
      }
      return {operationId:op.operationId,status:'rejected',errorCode:'operation_state_uncertain'};
    }
    const journal:Journal={bodyHash,request,status:'pending'};
    if (request.storeId!==this.options.storeId || request.dataIdentity!==this.options.dataIdentity)
      return this.complete(key,journal,{operationId:op.operationId,status:'rejected',errorCode:'identity_mismatch'});
    if (op.target==='persona') {
      // Intentionally synchronous read/compare/journal/write/receipt: direct PUT has no async gap either.
      const content=persona.read(), remote={content,hash:hash(content)};
      journal.before=remote;
      if (remote.hash!==op.baseHash) return this.complete(key,journal,{operationId:op.operationId,status:'conflict',conflict:{local:op,remote}});
      journal.after={content:op.content!,hash:hash(op.content!)};
      store.setState(key,JSON.stringify(journal));
      persona.update(op.content!);
      if (persona.read()!==op.content) throw new Error('persona_sync_verification_failed');
      return this.complete(key,journal,{operationId:op.operationId,status:'applied',record:journal.after});
    }
    const remote=memory.readSyncRecord(op.memoryId!);
    journal.before=remote;
    if (!remote) return this.complete(key,journal,{operationId:op.operationId,status:'rejected',errorCode:'memory_not_found'});
    if (remote.version!==op.baseVersion || remote.status==='retracted' || remote.status==='superseded')
      return this.complete(key,journal,{operationId:op.operationId,status:'conflict',conflict:{local:op,remote,remoteVersion:remote.version}});
    store.setState(key,JSON.stringify(journal));
    try {
      if (op.kind==='delete') await memory.deleteLocked(op.memoryId!,op.operationId);
      else await memory.updateCardLocked(op.memoryId!,op.card!,op.operationId);
    } catch (error) {
      if (error instanceof MemoryRuleRejectionError) return this.complete(key,journal,{operationId:op.operationId,status:'rejected',errorCode:'memory_rule_rejected'});
      throw error;
    }
    const record=memory.readSyncRecord(op.memoryId!);
    if (!record || record.metadata.syncOperationId!==op.operationId || record.version!==op.baseVersion!+1) throw new Error('memory_sync_verification_failed');
    return this.complete(key,journal,{operationId:op.operationId,status:'applied',record});
  }

  private complete(key:string,journal:Journal,receipt:MemorySyncReceipt):MemorySyncReceipt {
    this.options.store.setState(key,JSON.stringify({...journal,status:'completed',receipt}));
    return receipt;
  }
}
