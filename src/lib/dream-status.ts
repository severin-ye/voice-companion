import type {MemoryWriteReceipt} from "../../shared/memory-write.js";
export type DreamStatusLike = {
  sessionId?: string;
  dreamStatus: "open" | "pending" | "processing" | "completed" | "failed";
  currentDetail?: string;
};

export function dreamMemoryResultLabel(dream:{memoryCount:number;memoryReceipt?:MemoryWriteReceipt}):string{
 const result=dream.memoryReceipt;
 if(!result)return `新增或更新 ${dream.memoryCount} 条（旧记录未记录细分原因）`;
 if(result.status==="empty")return "本次未提取到可保存的候选";
 return `新增或更新 ${result.written} 条，已有 ${result.existing} 条，审核拒绝 ${result.rejected} 条，保存失败 ${result.failed} 条`;
}

export function dreamStatusLabel(dream: DreamStatusLike): string {
  if (dream.dreamStatus === "processing") return "正在做梦中";
  if (dream.dreamStatus === "pending") return "等待做梦";
  if (dream.dreamStatus === "completed") return "做梦完成";
  if (dream.dreamStatus === "failed") return "做梦失败";
  return "通话尚未结束";
}

export function activeDream<T extends DreamStatusLike>(dreams: T[]): T | undefined {
  return dreams.find((dream) => dream.dreamStatus === "processing")
    || dreams.find((dream) => dream.dreamStatus === "pending");
}
